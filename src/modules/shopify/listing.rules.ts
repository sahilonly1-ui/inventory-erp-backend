/**
 * Pure helpers for building a new website listing (tested in src/__tests__/shopifyRules.test.ts).
 */
import { skuFor } from './listing.meta';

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
/** Specification field names as people read them: "ramStorage" → "RAM & Storage", "os" → "OS". */
export function specLabel(k: string): string {
  const known: Record<string, string> = { os: 'OS', ramstorage: 'RAM & Storage', ram: 'RAM', cpu: 'Processor', gpu: 'GPU', sim: 'SIM', nfc: 'NFC', anc: 'ANC', ip: 'IP Rating', ipRating: 'IP Rating', usb: 'USB' };
  const hit = known[k] ?? known[k.toLowerCase()];
  if (hit) return hit;
  const words = clean(k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' '));
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function descriptionHtml(highlights: string[], specs: Record<string, unknown> | null, fallback: string, opts: { manyVariants?: boolean; labels?: Record<string, string> } = {}): string {
  const hl = highlights.map(h => clean(h)).filter(h => h.length > 2 && h.length < 300).slice(0, 12);
  // With several RAM/storage variants on one page, one variant's "4GB RAM, 64GB" row would mislead.
  const rows = Object.entries(specs ?? {}).filter(([k, v]) => clean(k) && clean(String(v ?? '')) && !/^(price|mrp|our price)$/i.test(k)
    && !(opts.manyVariants && /^(ram|storage|ramstorage|ram_storage|memory|internal ?storage|rom)$/i.test(k))).slice(0, 40);
  let html = '';
  if (hl.length) html += `<h3>Highlights</h3><ul>${hl.map(h => `<li>${esc(h)}</li>`).join('')}</ul>`;
  if (rows.length) html += `<h3>Specifications</h3><table>${rows.map(([k, v]) => `<tr><th>${esc(opts.labels?.[k] ?? specLabel(k))}</th><td>${esc(String(v))}</td></tr>`).join('')}</table>`;
  if (!html && clean(fallback)) html = `<p>${esc(clean(fallback).slice(0, 1500))}</p>`;
  return html;
}

export interface SpecGroup { group: string; rows: [string, string][] }

/** Store specifications as sent by the scraper, cleaned: short text only, no prices, sensible sizes. */
export function cleanSpecs(raw: unknown): SpecGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: SpecGroup[] = [];
  for (const g of raw.slice(0, 25)) {
    const group = clean(String((g as any)?.group ?? '')).slice(0, 60) || 'General';
    const rows = (Array.isArray((g as any)?.rows) ? (g as any).rows : [])
      .map((r: any) => [clean(String(r?.[0] ?? '')).slice(0, 80), clean(String(r?.[1] ?? '')).slice(0, 300)] as [string, string])
      .filter(([k, v]: [string, string]) => k && v && k !== v && !/₹|price|offer|emi\b/i.test(`${k} ${v}`))
      .slice(0, 40);
    if (rows.length) out.push({ group, rows });
  }
  return out;
}

/** Rows that belong to one variant only (colour, RAM, storage) — wrong on a page listing several. */
const MEM_ROW = /^(ram|rom|internal storage|storage|memory|expandable storage capacity)$/i;
const COLOUR_ROW = /^(colou?r|browse type|model (number|name)|model id)$/i;

/**
 * Description from the store page: Key Features, then the store's own Specifications
 * by section. The ERP Specifications sheet is used only when the store gave none.
 */
// Inline styles only, so the theme can't flatten them — but every colour is the
// theme's own CSS variable (--navy, --gold, --cream, --border, --muted from
// layout/theme.liquid), with today's values as fallback. Change the theme colours
// and every listing follows; no rebuild needed.
const C = {
  navy: 'var(--navy,#0A1628)', gold: 'var(--gold,#C9A84C)', goldLt: 'var(--gold-lt,#e8c96b)', goldDk: 'var(--gold-dk,#b8892a)',
  cream: 'var(--cream,#f8f6f2)', border: 'var(--border,#f0ede8)', muted: 'var(--muted,#6b7280)',
};
const ST = {
  h: `margin:28px 0 14px;padding-left:12px;border-left:4px solid ${C.gold};font-size:20px;font-weight:800;line-height:1.2;letter-spacing:-.02em;color:${C.navy}`,
  chips: 'display:flex;flex-wrap:wrap;gap:10px;margin:0 0 8px;padding:0;list-style:none',
  chip: `flex:1 1 220px;display:flex;align-items:center;gap:10px;margin:0;padding:12px 14px;border:1px solid ${C.border};border-radius:14px;background:${C.cream};font-size:14px;font-weight:500;line-height:1.35;color:${C.navy}`,
  tick: `flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:linear-gradient(135deg,${C.goldDk},${C.goldLt});color:${C.navy};font-size:12px;font-weight:800`,
  grid: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;align-items:start',
  card: `border:1px solid ${C.border};border-radius:14px;overflow:hidden;background:#fff;box-shadow:0 2px 10px rgba(10,22,40,.04)`,
  cardHead: `margin:0;padding:11px 14px;background:${C.cream};border-bottom:2px solid ${C.gold};color:${C.navy};font-size:14px;font-weight:800;letter-spacing:.2px`,
  table: 'width:100%;border-collapse:collapse;margin:0;font-size:13.5px;table-layout:fixed',
  th: `width:42%;padding:9px 14px;text-align:left;vertical-align:top;font-weight:600;color:${C.muted};border-top:1px solid ${C.border};word-wrap:break-word`,
  td: `padding:9px 14px;text-align:left;vertical-align:top;font-weight:500;color:${C.navy};border-top:1px solid ${C.border};word-wrap:break-word`,
  zebra: 'background:#fcfbf8',
};

/** Key Features as boxes with a tick. */
export function featuresHtml(lines: string[]): string {
  if (!lines.length) return '';
  return `<h3 style="${ST.h}">Key Features</h3><ul style="${ST.chips}">${lines.map(h => `<li style="${ST.chip}"><span style="${ST.tick}">✓</span><span>${esc(h)}</span></li>`).join('')}</ul>`;
}

/** Specifications as a grid of cards: dark section title, then label | value rows. */
export function specsHtml(groups: SpecGroup[]): string {
  if (!groups.length) return '';
  const card = (g: SpecGroup) => `<div style="${ST.card}"><p style="${ST.cardHead}">${esc(g.group)}</p><table style="${ST.table}"><tbody>${
    g.rows.map(([k, v], n) => `<tr${n % 2 ? ` style="${ST.zebra}"` : ''}><th scope="row" style="${ST.th}">${esc(k)}</th><td style="${ST.td}">${esc(v)}</td></tr>`).join('')}</tbody></table></div>`;
  return `<h3 style="${ST.h}">Specifications</h3><div style="${ST.grid}">${groups.map(card).join('')}</div>`;
}

export function showcaseHtml(urls: string[], title: string): string {
  if (!urls.length) return '';
  const alt = title.replace(/[<>"&]/g, '');
  return `<h3 style="${ST.h}">Showcase</h3><div style="display:flex;flex-direction:column;gap:10px">${urls.map(u => `<img src="${u.replace(/"/g, '%22')}" alt="${alt}" style="display:block;width:100%;height:auto;border-radius:12px" loading="lazy">`).join('')}</div>`;
}

export function listingDescription(i: { highlights: string[]; storeSpecs: SpecGroup[]; erpSpecs: Record<string, unknown> | null; labels?: Record<string, string>; fallback: string; manyVariants: boolean; manyColours?: boolean }): string {
  // "4 GB RAM | 64 GB ROM" describes one variant only — left out when there are several.
  const hl = i.highlights.map(h => clean(h)).filter(h => h.length > 2 && h.length < 300 && !(i.manyVariants && /\b(RAM|ROM)\b/i.test(h))).slice(0, 12);
  let groups = i.storeSpecs.map(g => ({ group: g.group, rows: g.rows.filter(([k]) => !(i.manyVariants && MEM_ROW.test(k)) && !(i.manyColours && COLOUR_ROW.test(k))) })).filter(g => g.rows.length);
  if (!groups.length) {
    // The ERP Specifications sheet, as one card, when the store gave none.
    const rows = Object.entries(i.erpSpecs ?? {}).filter(([k, v]) => clean(k) && clean(String(v ?? '')) && !/^(price|mrp|our price)$/i.test(k)
      && !(i.manyVariants && /^(ram|storage|ramstorage|ram_storage|memory|internal ?storage|rom)$/i.test(k)))
      .slice(0, 40).map(([k, v]) => [i.labels?.[k] ?? specLabel(k), clean(String(v))] as [string, string]);
    groups = rows.length ? [{ group: 'Specifications', rows }] : [];
  }
  const html = featuresHtml(hl) + specsHtml(groups);
  return html || (clean(i.fallback) ? `<p>${esc(clean(i.fallback).slice(0, 1500))}</p>` : '');
}

/** Image URLs worth sending to Shopify: https, de-duplicated, no tracking pixels or icons. */
export function cleanImages(urls: unknown[], max = 8): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const u of urls) {
    const s = String(u ?? '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(s)) continue;
    if (/sprite|icon|logo|placeholder|pixel|spacer|\.svg(\?|$)|\.gif(\?|$)/i.test(s)) continue;
    const key = s.replace(/\?.*$/, '').replace(/^https:\/\/rukminim\d*\./, 'https://rukminim.').replace(/\/image\/\d+\/\d+\//, '/image/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Price for a brand-new listing: only a clean, recent store price that sits between cost and MRP. */
/** Price checks an admin may accept for a new listing (shown to them first): everything else always stops it. */
// no_price: the store gave no usable price for a variant — accepted, it is listed at its ERP MRP.
export type ListingApproval = 'below_cost' | 'above_mrp' | 'no_price';
export function newListingPrice(i: { price: number | null; status: string | null; ageHours: number | null; maxAgeHours: number; mrp: number | null; cost: number | null; allow?: string[] }):
  { ok: true; price: number; atMrp?: boolean } | { ok: false; reason: string; code?: ListingApproval; leaveOut?: boolean } {
  const allow = i.allow ?? [];
  const problem = i.status !== 'ok' ? `store price not clean (${i.status ?? 'none'})`
    : !(typeof i.price === 'number' && i.price >= 1) ? 'no price on the store page'
    : (i.ageHours === null || !(i.ageHours <= i.maxAgeHours)) ? `store price older than ${i.maxAgeHours}h`
    : null;
  if (problem) {
    const mrp = i.mrp && i.mrp > 0 ? Math.round(i.mrp) : null;
    // Accepted: listed at its MRP — or, with no MRP either, left out of the listing.
    if (allow.includes('no_price')) return mrp ? { ok: true, price: mrp, atMrp: true } : { ok: false, leaveOut: true, reason: `${problem} and no MRP — left out of the listing` };
    return { ok: false, code: 'no_price', reason: mrp ? `${problem} — accept to list it at its MRP ₹${mrp.toLocaleString('en-IN')}`
      : `${problem} and no MRP in Product Master — accept to leave this variant out (or set its MRP and press Try again)` };
  }
  const price = Math.round(i.price as number);
  if (i.mrp && i.mrp > 0 && price > Math.round(i.mrp) && !allow.includes('above_mrp')) return { ok: false, code: 'above_mrp', reason: `store price ₹${price} is above MRP ₹${Math.round(i.mrp)}` };
  if (i.cost && i.cost > 0 && price < i.cost && !allow.includes('below_cost')) return { ok: false, code: 'below_cost', reason: `store price ₹${price} is below cost ₹${Math.round(i.cost)}` };
  return { ok: true, price };
}

// ── Whole-model listings (every colour and RAM/storage variant) ──────────────

const num = (s: string) => Number(s);
const toGb = (n: number, unit: string) => (/tb/i.test(unit) ? n * 1024 : n);

/** RAM and storage in GB from an ERP name: "8/128GB", "8GB/256GB", "8+256", "(128GB, Black)", "12GB RAM 256GB". */
export function memOf(model: string): { ram: number | null; storage: number | null } {
  const s = clean(model);
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:GB)?\s*[\/+]\s*(\d+(?:\.\d+)?)\s*(GB|TB)\b/i);
  if (m) {
    // "4/64GB" is RAM/storage; "128GB + 8GB RAM" is written the other way round — RAM is always the smaller.
    const a = num(m[1]), b = toGb(num(m[2]), m[3]);
    return a != null && b != null && a > b ? { ram: b, storage: a } : { ram: a, storage: b };
  }
  const ram = (m = s.match(/(\d+(?:\.\d+)?)\s*GB\s*RAM/i)) ? num(m[1]) : null;
  const all = [...s.matchAll(/(\d+(?:\.\d+)?)\s*(GB|TB)\b(?!\s*RAM)/gi)].map(x => toGb(num(x[1]), x[2])).filter(n => n !== ram);
  return { ram, storage: all.length ? Math.max(...all) : null };
}

/** Model name without colour, RAM or storage: "Ai+ Nova 2 5G 6/128GB (Blue)" → "Ai+ Nova 2 5G". */
export function familyName(model: string): string {
  return clean(clean(model)
    .replace(/\(([^()]*)\)/g, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:GB)?\s*[\/+]\s*\d+(?:\.\d+)?\s*(?:GB|TB)\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:GB|TB)(?:\s*RAM)?\b/gi, ' ')
    .replace(/\s+[-|,]\s*$/, ''));
}

/** Same model? Brand + family name, case/spacing/punctuation ignored. */
export const familyKey = (brand: string | null | undefined, model: string) =>
  `${clean(brand ?? '').toLowerCase()}|${familyName(model).toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim()}`;

const words = (s: string) => clean(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** ERP colour vs store colour: equal, or every word of one is in the other ("Black" ~ "Midnight Black"). */
export function colourScore(erp: string, page: string): number {
  const a = words(erp), b = words(page);
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  if (a.join(' ') === b.join(' ')) return 3;
  if (a.every(w => b.includes(w)) || b.every(w => a.includes(w))) return 2;
  return 0;
}

export const memLabel = (ram: number | null, storage: number | null) =>
  ram && storage ? `${ram} GB RAM + ${storage} GB` : storage ? `${storage} GB` : ram ? `${ram} GB RAM` : 'Standard';

export interface PageVariant { url?: string; colour: string; ram: number | null; storage: number | null; price: number | null; mrp: number | null; inStock: boolean | null; images: string[]; pincode?: string | null }
export interface ErpVariant { id: string; model: string; ean: string | null; mrp: number | null; cost: number | null; stock: number; marketPrice?: { price: number | null; status: string | null; ageHours: number | null } | null; existingVariantId?: string | null }
export interface PlannedVariant { erpId: string | null; mem: string; colour: string; price: number; compareAt: number | null; qty: number; sku: string | null; barcode: string | null; image: string | null; existingVariantId: string | null }

/**
 * Every variant for one website listing: each store variant (colour × RAM/storage),
 * with the ERP product it matches. Matched ones carry ERP stock and must pass the
 * price safety checks; the rest are listed at the store's price with 0 stock
 * (shown "sold out"). ERP products the store page doesn't show are still listed.
 */
export function planVariants(erp: ErpVariant[], page: PageVariant[], maxAgeHours: number, title = '', allow: string[] = []):
  { ok: true; variants: PlannedVariant[]; notes: string[] }
  | { ok: false; reason: string; approval?: { codes: ListingApproval[]; items: string[] } } {
  const notes: string[] = [];
  // Prices an admin can accept: every one is collected (not just the first) so they see them all at once.
  const toApprove: { code: ListingApproval; text: string }[] = [];
  const used = new Set<number>();
  const out: PlannedVariant[] = [];
  // MRP for colours the ERP doesn't have: the Product Master MRP of the same RAM/storage
  // (every colour of a variant has one MRP); the store's own MRP only when the ERP has none.
  const erpMrpOf = (ram: number | null, storage: number | null) => {
    const m = erp.filter(e => { const x = memOf(e.model); return x.storage === storage && (x.ram === ram || x.ram == null || ram == null); })
      .map(e => Number(e.mrp)).filter(n => n > 0);
    return m.length ? Math.max(...m) : null;
  };
  // Compare-at = MRP, shown on every variant (equal to the price when there's no discount).
  const mrpFor = (mrp: number | null, price: number) => (mrp && Math.round(mrp) >= price ? Math.round(mrp) : null);
  // A store-page MRP is only believed when it looks like one (at most 60% above the price).
  const pageMrp = (p: PageVariant | null) => (p?.mrp && p.price && p.mrp >= p.price && p.mrp <= p.price * 1.6 ? p.mrp : null);
  for (const e of erp) {
    const em = memOf(e.model), ec = colourOf(e.model);
    let best = -1, bestScore = 0;
    page.forEach((p, i) => {
      if (used.has(i)) return;
      if (em.storage != null && p.storage != null && em.storage !== p.storage) return;
      if (em.ram != null && p.ram != null && em.ram !== p.ram) return;
      const sc = colourScore(ec, p.colour);
      if (sc > bestScore) { bestScore = sc; best = i; }
    });
    const pv = best >= 0 ? page[best] : null;
    if (pv) used.add(best);
    const pagePrice = pv?.price && pv.price > 0 ? { price: pv.price, status: 'ok', ageHours: 0 } : null;
    const src = pagePrice ?? e.marketPrice ?? null;
    const mrp = (e.mrp && e.mrp > 0 ? e.mrp : null) ?? erpMrpOf(em.ram, em.storage) ?? pageMrp(pv);
    const pr = newListingPrice({ price: src?.price ?? null, status: src?.status ?? null, ageHours: src?.ageHours ?? null, maxAgeHours, mrp, cost: e.cost, allow });
    if (pr.ok === false) {
      if (pr.leaveOut) { notes.push(`${e.model}: ${pr.reason}`); continue; }
      if (!pr.code) return { ok: false, reason: `${e.model}: ${pr.reason}` };
      toApprove.push({ code: pr.code, text: `${e.model}: ${pr.reason}` });
      continue;
    }
    if (pr.atMrp) notes.push(`${e.model}: no clean store price — listed at its MRP ₹${pr.price.toLocaleString('en-IN')}`);
    out.push({
      erpId: e.id, mem: memLabel(pv?.ram ?? em.ram, pv?.storage ?? em.storage), colour: pv?.colour || ec || 'Standard',
      price: pr.price, compareAt: mrpFor(mrp, pr.price),
      qty: Math.max(0, Math.floor(Number(e.stock) || 0)), sku: e.model, barcode: validBarcode(e.ean) ? String(e.ean).trim() : null,
      image: pv?.images?.[0] ?? null, existingVariantId: e.existingVariantId ?? null,
    });
    if (!pv) notes.push(`${e.model} is not on the store page — listed from the ERP`);
  }
  if (toApprove.length) {
    return { ok: false, reason: toApprove.map(a => a.text).join(' · '),
      approval: { codes: [...new Set(toApprove.map(a => a.code))], items: toApprove.map(a => a.text) } };
  }
  // A store page that names some variants fully and one not at all (a brand site's default
  // "no colour, no memory" entry) would add a "Standard / Standard" variant: leave it out.
  const named = page.some(p => p.colour || p.ram != null || p.storage != null);
  page.forEach((p, i) => {
    if (used.has(i)) return;
    if (named && !p.colour && p.ram == null && p.storage == null) { notes.push('a store entry with no colour or memory was left out'); return; }
    if (!(p.price && p.price > 0)) { notes.push(`${p.colour || '?'} ${memLabel(p.ram, p.storage)}: no price on the store — left out`); return; }
    const mrp = erpMrpOf(p.ram, p.storage) ?? pageMrp(p);
    out.push({
      erpId: null, mem: memLabel(p.ram, p.storage), colour: p.colour || 'Standard', price: Math.round(p.price),
      compareAt: mrpFor(mrp, Math.round(p.price)),
      qty: 0, sku: skuFor(title, p.ram, p.storage, p.colour || ''), barcode: null, image: p.images?.[0] ?? null, existingVariantId: null,
    });
  });
  // Never "Standard" next to real memories: with one real RAM/storage it is that one; otherwise a
  // store-only variant without memory is left out (an ERP one keeps its row, with a note).
  const realMems = [...new Set(out.map(v => v.mem).filter(m => m !== 'Standard'))];
  if (realMems.length) {
    for (let k = out.length - 1; k >= 0; k--) {
      const v = out[k];
      if (v.mem !== 'Standard') continue;
      if (realMems.length === 1) v.mem = realMems[0];
      else if (!v.erpId) { notes.push(`${v.colour}: no RAM/storage on the store — left out`); out.splice(k, 1); }
      else notes.push(`${v.sku ?? v.colour}: RAM/storage not in the product name — listed as "Standard"`);
    }
  }
  // Same for colour: a nameless one beside named colours takes the only colour there is.
  const realColours = [...new Set(out.map(v => v.colour).filter(c => c !== 'Standard'))];
  if (realColours.length === 1) for (const v of out) if (v.colour === 'Standard') v.colour = realColours[0];
  // Same colour + RAM/storage twice (e.g. an ERP duplicate): keep the first (ERP ones come first).
  const seen = new Set<string>();
  const variants = out.filter(v => { const k = `${v.mem}|${v.colour}`.toLowerCase(); if (seen.has(k)) { notes.push(`duplicate ${v.colour} ${v.mem} left out`); return false; } seen.add(k); return true; });
  if (!variants.length) return { ok: false, reason: 'nothing to list' };
  // Every variant gets a SKU (unique); every one gets its MRP as compare-at, else a note.
  const skus = new Set<string>();
  for (const v of variants) {
    let sku = v.sku || skuFor(title || 'Item', null, null, `${v.mem} ${v.colour}`.trim());
    for (let n = 2; skus.has(sku.toLowerCase()); n++) sku = `${v.sku} #${n}`;
    v.sku = sku; skus.add(sku.toLowerCase());
    if (v.compareAt == null) notes.push(`${v.colour} ${v.mem}: no MRP found (Product Master or store) — compare-at price left empty`);
  }
  // Shown smallest RAM/storage first; colours in the store's order.
  const memNum = (m: string) => { const n = (m.match(/\d+(?:\.\d+)?/g) ?? []).map(Number); return n.length === 2 ? n[1] * 1000 + n[0] : (n[0] ?? 0) * 1000; };
  const colourRank = new Map<string, number>();
  for (const p of page) if (!colourRank.has((p.colour || 'Standard').toLowerCase())) colourRank.set((p.colour || 'Standard').toLowerCase(), colourRank.size);
  variants.sort((a, b) => memNum(a.mem) - memNum(b.mem) || (colourRank.get(a.colour.toLowerCase()) ?? 99) - (colourRank.get(b.colour.toLowerCase()) ?? 99));
  return { ok: true, variants, notes };
}

/** Customer-facing tags: brand, category, model, RAM / storage, colours, 5G. */
export function tagsFor(brand: string, category: string | null, title: string, variants: { mem: string; colour: string }[]): string[] {
  const t = new Set<string>();
  const add = (x: string | null | undefined) => { const c = clean(String(x ?? '')); if (c && c.length <= 40 && c !== 'Standard') t.add(c); };
  add(brand); add(category); add(title);
  if (/\b5G\b/i.test(title)) add('5G');
  for (const v of variants) {
    for (const part of v.mem.split('+')) add(part.trim());
    add(v.colour);
  }
  return [...t].slice(0, 40);
}

/** Shopify Standard Product Taxonomy search words for an ERP category. */
export function taxonomyTerm(erpCategory: string | null | undefined): string | null {
  const c = clean(String(erpCategory ?? '')).toLowerCase();
  const map: [RegExp, string][] = [
    [/smart\s*phone|mobile|phone/, 'Smart Phones'], [/\btab|tablet|ipad/, 'Tablet Computers'],
    [/smart\s*watch|watch/, 'Smart Watches'], [/ear\s*buds|tws|earphone|neckband/, 'Headphones'], [/head\s*phone/, 'Headphones'],
    [/sound\s*bar/, 'Soundbars'], [/speaker/, 'Speakers'], [/tv stick|fire stick|streaming/, 'Streaming Media Players'],
    [/\btv\b|television|led/, 'Televisions'], [/power\s*bank/, 'Power Banks'], [/charger|adapter/, 'Mobile Phone Chargers'],
    [/cable/, 'Cables'], [/air purifier/, 'Air Purifiers'], [/laptop|notebook/, 'Laptops'], [/camera/, 'Cameras'],
  ];
  for (const [re, term] of map) if (re.test(c)) return term;
  return c ? clean(String(erpCategory)) : null;
}

export const handleOf = (title: string) => clean(title).toLowerCase().replace(/\+/g, ' plus ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200);
