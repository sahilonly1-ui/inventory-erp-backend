/**
 * Suggests which Shopify variant an ERP product is. Suggestions only — nothing is
 * synced until the admin confirms the link on the Shopify Sync page.
 */

import { memOf } from './listing.rules';
import { baseColours } from './listing.meta';

export interface ErpLite { id: string; model: string; sku: string; brand: string; ean?: string | null }
export interface VariantLite {
  variantId: string; sku: string | null; displayName: string; productTitle: string;
  vendor: string | null; barcodes?: string[];
}
export interface Suggestion { variantId: string; score: number; why: string }

/** Lower-case, letters and digits only, single spaces. "Motif 2 A.N.C" → "motif 2 anc". */
export const norm = (s: string | null | undefined) =>
  String(s ?? '').toLowerCase().replace(/[ ​-‍﻿]/g, ' ').replace(/[.]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
const tight = (s: string | null | undefined) => norm(s).replace(/ /g, '');
const tokens = (s: string) => new Set(norm(s).split(' ').filter(t => t.length > 0));

/** Numbers that tell models apart (128, 5g, 20w, 320 …) must all agree. */
const numberTokens = (s: string) => new Set([...tokens(s)].filter(t => /\d/.test(t)));

function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n / (a.size + b.size - n);
}

interface Prepared { v: VariantLite; sku: string; brand: string; skuTok: Set<string>; nameTok: Set<string>; allTok: Set<string>; nums: Set<string>; barcodes: Set<string> }

/** Words inside the last brackets of an ERP name: "iPhone 15 (128GB, Black)" → 128gb, black. */
export function bracketTokens(model: string): Set<string> {
  const m = String(model ?? '').match(/\(([^()]*)\)\s*$/);
  return m ? tokens(m[1]) : new Set();
}
const bracketOk = (want: Set<string>, have: Set<string>) => { for (const t of want) if (!have.has(t)) return false; return true; };
const prepCache = new WeakMap<VariantLite[], Prepared[]>();
/** Normalises every variant once; the result is reused for every ERP product. */
function prepare(variants: VariantLite[]): Prepared[] {
  const hit = prepCache.get(variants);
  if (hit) return hit;
  const out = variants.map(v => ({
    v, sku: tight(v.sku), brand: tight(v.vendor), skuTok: tokens(v.sku ?? ''), nameTok: tokens(v.displayName), allTok: tokens(`${v.sku ?? ''} ${v.displayName}`),
    nums: numberTokens(`${v.sku ?? ''} ${v.displayName}`), barcodes: new Set((v.barcodes ?? []).map(b => String(b).trim())),
  }));
  prepCache.set(variants, out);
  return out;
}

export function suggest(p: ErpLite, variants: VariantLite[], max = 3, skip?: Set<string>): Suggestion[] {
  const out: Suggestion[] = [];
  const pBrand = tight(p.brand);
  const ean = String(p.ean ?? '').trim();
  const pModel = tight(p.model), pSku = tight(p.sku);
  const pTok = tokens(p.model), pNums = numberTokens(p.model);
  const pBracket = bracketTokens(p.model);
  for (const x of prepare(variants)) {
    if (skip?.has(x.v.variantId)) continue;
    if (ean.length >= 8 && x.barcodes.has(ean)) {
      // A barcode copied onto the wrong colour on Shopify must not link Black to Blue:
      // the colour/variant in brackets in the ERP name has to appear in the website name too.
      if (bracketOk(pBracket, x.allTok)) out.push({ variantId: x.v.variantId, score: 100, why: 'same barcode (EAN)' });
      else out.push({ variantId: x.v.variantId, score: 80, why: 'same barcode but colour/variant differs — check' });
      continue;
    }
    if (x.sku && (x.sku === pModel || x.sku === pSku)) { out.push({ variantId: x.v.variantId, score: 99, why: 'same name as website SKU' }); continue; }
    if (pBrand && x.brand && pBrand !== x.brand) continue; // different brand: never suggested
    let numsOk = true;
    for (const t of pNums) if (!x.nums.has(t)) { numsOk = false; break; }
    const sim = Math.max(jaccard(pTok, x.skuTok), jaccard(pTok, x.nameTok));
    const score = Math.round(sim * (numsOk ? 90 : 45));
    if (score >= 35) out.push({ variantId: x.v.variantId, score, why: numsOk ? 'similar name' : 'similar name, numbers differ' });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, max);
}

/** Only these are offered for one-click "confirm all": same barcode or same name as the website SKU. */
export const isExact = (s: Suggestion) => s.score >= 99;

/** The colour as written in the ERP name: "(Space Grey)" → "Space Grey", "(Blue, 128 GB) (8 GB RAM)" → "Blue". */
function colourPhrase(model: string): string {
  const parts: string[] = [];
  for (const m of String(model ?? '').matchAll(/\(([^()]*)\)/g))
    for (const p of m[1].split(',')) if (p.trim() && !/\d|\b(ram|rom|gb|tb)\b/i.test(p)) parts.push(p.trim());
  return parts.join(', ');
}

/** Colour words of an ERP name: every bracket, minus RAM/storage ("(Blue, 128 GB) (8 GB RAM)" → blue). */
function colourTokens(model: string): Set<string> {
  const out = new Set<string>();
  for (const m of String(model ?? '').matchAll(/\(([^()]*)\)/g))
    for (const t of tokens(m[1].replace(/grey/gi, 'gray'))) if (!/\d/.test(t) && !['gb', 'tb', 'ram', 'rom', 'storage', 'and', 'with', 'nil'].includes(t)) out.add(t);
  return out;
}

/**
 * For an existing link: why the website item looks like a different variant of the ERP
 * product (RAM, storage or colour differ), or null when it looks right.
 */
export function linkProblem(model: string, websiteName: string, websiteSku: string | null): string | null {
  const web = `${websiteSku ?? ''} ${websiteName}`;
  const a = memOf(model), b = memOf(websiteName);
  if (a.storage && b.storage && a.storage !== b.storage) return `storage differs (${a.storage} GB in ERP, ${b.storage} GB on website)`;
  if (a.ram && b.ram && a.ram !== b.ram) return `RAM differs (${a.ram} GB in ERP, ${b.ram} GB on website)`;
  const want = colourTokens(model);
  const have = tokens(web.replace(/grey/gi, 'gray'));
  if (![...want].some(t => !have.has(t))) return null;   // every colour word is there
  // Marketing names differ ("Space Grey" ↔ "Grey", "Silver Frost" ↔ "Silver"): the same base colour is enough.
  const phrase = colourPhrase(model);
  const mine = baseColours(phrase);
  const theirs = new Set(baseColours(web));
  if (mine.length && mine.some(c => theirs.has(c))) return null;
  return mine.length && theirs.size
    ? `colour "${phrase}" (${mine.join('/')}) but the website item is ${[...theirs].join('/')}`
    : `colour "${phrase}" not in the website name`;
}
export const linkLooksWrong = (model: string, websiteName: string, websiteSku: string | null) => linkProblem(model, websiteName, websiteSku) !== null;
