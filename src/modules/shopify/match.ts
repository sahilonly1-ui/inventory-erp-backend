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

export function suggest(p: ErpLite, variants: VariantLite[], max = 3): Suggestion[] {
  const out: Suggestion[] = [];
  const pBrand = tight(p.brand);
  const ean = String(p.ean ?? '').trim();
  for (const v of variants) {
    if (ean.length >= 8 && (v.barcodes ?? []).some(b => String(b).trim() === ean)) { out.push({ variantId: v.variantId, score: 100, why: 'same barcode (EAN)' }); continue; }
    const vSku = tight(v.sku);
    if (vSku && (vSku === tight(p.model) || vSku === tight(p.sku))) { out.push({ variantId: v.variantId, score: 99, why: 'same name as website SKU' }); continue; }
    const vBrand = tight(v.vendor);
    if (pBrand && vBrand && pBrand !== vBrand) continue; // different brand: never suggested
    const text = `${v.sku ?? ''} ${v.displayName}`;
    const pn = numberTokens(p.model), vn = numberTokens(text);
    let numsOk = true;
    for (const t of pn) if (!vn.has(t)) { numsOk = false; break; }
    const sim = Math.max(jaccard(tokens(p.model), tokens(v.sku ?? '')), jaccard(tokens(p.model), tokens(v.displayName)));
    const score = Math.round(sim * (numsOk ? 90 : 45));
    if (score >= 35) out.push({ variantId: v.variantId, score, why: numsOk ? 'similar name' : 'similar name, numbers differ' });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, max);
}

/** Only these are offered for one-click "confirm all": same barcode or same name as the website SKU. */
export const isExact = (s: Suggestion) => s.score >= 99;
