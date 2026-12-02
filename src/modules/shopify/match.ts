/**
 * Suggests which Shopify variant an ERP product is. Suggestions only — nothing is
 * synced until the admin confirms the link on the Shopify Sync page.
 */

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

interface Prepared { v: VariantLite; sku: string; brand: string; skuTok: Set<string>; nameTok: Set<string>; nums: Set<string>; barcodes: Set<string> }
const prepCache = new WeakMap<VariantLite[], Prepared[]>();
/** Normalises every variant once; the result is reused for every ERP product. */
function prepare(variants: VariantLite[]): Prepared[] {
  const hit = prepCache.get(variants);
  if (hit) return hit;
  const out = variants.map(v => ({
    v, sku: tight(v.sku), brand: tight(v.vendor), skuTok: tokens(v.sku ?? ''), nameTok: tokens(v.displayName),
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
  for (const x of prepare(variants)) {
    if (skip?.has(x.v.variantId)) continue;
    if (ean.length >= 8 && x.barcodes.has(ean)) { out.push({ variantId: x.v.variantId, score: 100, why: 'same barcode (EAN)' }); continue; }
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
