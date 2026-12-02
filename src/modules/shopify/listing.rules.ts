/**
 * Pure helpers for building a new website listing (tested in src/__tests__/shopifyRules.test.ts).
 */

const clean = (s: string) => String(s ?? '').replace(/[ ​-‍﻿]/g, ' ').replace(/\s+/g, ' ').trim();

/** The colour part of an ERP name: bracket text without digits. "(128GB, Black)" → "Black", "(Without Buds) (Blue)" → "Without Buds · Blue". */
export function colourOf(model: string): string {
  const parts: string[] = [];
  for (const m of clean(model).matchAll(/\(([^()]*)\)/g)) {
    for (const x of m[1].split(/[,|]/).map(y => clean(y))) if (x && !/\d/.test(x)) parts.push(x);
  }
  return parts.join(' · ');
}

/**
 * One option value per ERP product. Shopify refuses two variants with the same value,
 * so when colours are missing or repeat, the full ERP name is used for those.
 */
export function optionValues(models: string[]): string[] {
  const first = models.map(m => colourOf(m) || 'Standard');
  const count = new Map<string, number>();
  for (const v of first) count.set(v.toLowerCase(), (count.get(v.toLowerCase()) ?? 0) + 1);
  const out = first.map((v, i) => (count.get(v.toLowerCase())! > 1 ? clean(models[i]) : v));
  // Still clashing (identical ERP names): number them so the listing can be built.
  const seen = new Map<string, number>();
  return out.map(v => { const k = v.toLowerCase(); const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); return n > 1 ? `${v} (${n})` : v; });
}

/** EAN-13 / UPC-A / EAN-8 with a correct check digit — Shopify validates barcodes, a wrong one fails the whole listing. */
export function validBarcode(code: string | null | undefined): boolean {
  const s = String(code ?? '').trim();
  if (!/^\d{8}$|^\d{12}$|^\d{13}$/.test(s)) return false;
  const d = s.split('').map(Number);
  const check = d.pop()!;
  const sum = d.reverse().reduce((t, n, i) => t + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

const esc = (s: string) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** Product description: the page's highlights, then the ERP Specifications table. */
export function descriptionHtml(highlights: string[], specs: Record<string, unknown> | null, fallback: string): string {
  const hl = highlights.map(h => clean(h)).filter(h => h.length > 2 && h.length < 300).slice(0, 12);
  const rows = Object.entries(specs ?? {}).filter(([k, v]) => clean(k) && clean(String(v ?? '')) && !/^(price|mrp|our price)$/i.test(k)).slice(0, 40);
  let html = '';
  if (hl.length) html += `<h3>Highlights</h3><ul>${hl.map(h => `<li>${esc(h)}</li>`).join('')}</ul>`;
  if (rows.length) html += `<h3>Specifications</h3><table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`).join('')}</table>`;
  if (!html && clean(fallback)) html = `<p>${esc(clean(fallback).slice(0, 1500))}</p>`;
  return html;
}

/** Image URLs worth sending to Shopify: https, de-duplicated, no tracking pixels or icons. */
export function cleanImages(urls: unknown[], max = 8): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const u of urls) {
    const s = String(u ?? '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(s)) continue;
    if (/sprite|icon|logo|placeholder|pixel|spacer|\.svg(\?|$)|\.gif(\?|$)/i.test(s)) continue;
    const key = s.replace(/\?.*$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Price for a brand-new listing: only a clean, recent store price that sits between cost and MRP. */
export function newListingPrice(i: { price: number | null; status: string | null; ageHours: number | null; maxAgeHours: number; mrp: number | null; cost: number | null }):
  { ok: true; price: number } | { ok: false; reason: string } {
  if (i.status !== 'ok') return { ok: false, reason: `store price not clean (${i.status ?? 'none'}) — refresh it on Market Prices` };
  if (!(typeof i.price === 'number' && i.price >= 1)) return { ok: false, reason: 'no price on the store page' };
  if (i.ageHours === null || !(i.ageHours <= i.maxAgeHours)) return { ok: false, reason: `store price older than ${i.maxAgeHours}h — refresh it on Market Prices` };
  const price = Math.round(i.price);
  if (i.mrp && i.mrp > 0 && price > Math.round(i.mrp)) return { ok: false, reason: `store price ₹${price} is above MRP ₹${Math.round(i.mrp)}` };
  if (i.cost && i.cost > 0 && price < i.cost) return { ok: false, reason: `store price ₹${price} is below cost ₹${Math.round(i.cost)}` };
  return { ok: true, price };
}
