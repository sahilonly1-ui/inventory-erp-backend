/**
 * Is this Amazon listing / product page the same product as the ERP one?
 * No database, no network: tested in src/__tests__/amazonMatch.test.ts.
 *
 * A barcode alone is not trusted: on Amazon some EANs sit on the wrong product
 * (a charger's EAN on a phone page), so the name has to agree too.
 */
import { memOf } from '../shopify/listing.rules';
import { baseColours } from '../shopify/listing.meta';

export interface PageLite { sku?: string | null; asin?: string | null; name: string; ean?: string | null }
export interface Verdict { verdict: 'same' | 'maybe' | 'no'; score: number; problem: string | null; byBarcode: boolean }

const words = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/&/g, ' and ').replace(/(\d)\.(\d)/g, '$1p$2')
  .replace(/[^a-z0-9+]+/g, ' ').trim().split(' ').filter(Boolean);
/** Words that mean another model when only one side has them ("Edge 70" ↔ "Edge 70 Neo"). */
const VARIANT = new Set(['pro', 'ultra', 'plus', 'max', 'lite', 'neo', 'fusion', 'fe', 'mini', 'power', 'turbo', 'edge', 'se', 'prime', 'essential', 'nc', 'club', 'stage', 'flip', 'fold']);
/** Words that say what a thing is, not which one it is. */
const COMMON = new Set(['with', 'and', 'for', 'the', 'in', 'on', 'of', 'by', 'a', 'to', 'new', 'wireless', 'wired', 'bluetooth', 'portable', 'true', 'smart', 'watch', 'smartwatch', 'speaker', 'soundbar',
  'earbuds', 'earphones', 'earphone', 'headphone', 'headphones', 'headset', 'over', 'ear', 'noise', 'cancelling', 'cable', 'charger', 'adapter', 'adaptor', 'power', 'bank', 'powerbank', 'smartphone', 'mobile', 'phone',
  '5g', '4g', 'ram', 'rom', 'storage', 'gb', 'tb', 'inch', 'tv', 'led', 'music', 'player', 'android', 'waterproof', 'type', 'usb', 'pantone', 'without', 'buds', 'tws', 'wearable', 'calling']);
const ALIAS: Record<string, string[]> = { motorola: ['moto'], nothing: ['cmf'], carvaan: ['saregama'], redmi: ['xiaomi', 'mi'], xiaomi: ['redmi', 'mi'], samsung: ['galaxy'], boat: ['boat'] };

const isMem = (t: string) => /^\d+(gb|tb)$/.test(t);
/** "(Blue)" parts and "8/128GB" out: what is left names the model. */
const modelPart = (s: string) => s.replace(/\([^()]*\)/g, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:gb)?\s*[/+]\s*\d+(?:\.\d+)?\s*(?:gb|tb)?\b/gi, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:gb|tb)(?:\s*r[ao]m)?\b/gi, ' ');
const codeIn = (t: string) => /\d/.test(t) && !isMem(t) && t !== '5g' && t !== '4g';
const bare = (s: string | null | undefined) => String(s ?? '').trim().replace(/^0+/, '');

export function brandWords(brand: string): string[] {
  const b = words(brand);
  return [...b, ...b.flatMap(x => ALIAS[x] ?? [])];
}

/** The part of a long Amazon title that names the product: before the first "|", "(" or ",". */
const headOf = (name: string) => name.split(/[|(,]|\s-\s/)[0];

export function judge(erp: { model: string; brand: string; ean?: string | null }, p: PageLite): Verdict {
  const byBarcode = bare(erp.ean).length >= 7 && bare(erp.ean) === bare(p.ean);
  const both = `${p.sku ?? ''} ${p.name}`;
  const page = new Set(words(both));
  const squashed = words(both).join('');
  const bw = new Set(brandWords(erp.brand));
  const has = (t: string) => page.has(t) || (t.length >= 3 && /\d/.test(t) && squashed.includes(t));
  const no = (problem: string, score = 0): Verdict => ({ verdict: byBarcode ? 'maybe' : 'no', score, problem, byBarcode });

  const model = words(modelPart(erp.model)).filter(t => !bw.has(t));
  const codes = model.filter(codeIn);
  const missing = codes.filter(t => !has(t));
  if (missing.length) return no(`"${missing.join(' ')}" is not in the Amazon name`);
  const names = model.filter(t => !codeIn(t) && !COMMON.has(t));
  const hit = names.filter(has).length;
  const score = names.length ? hit / names.length : codes.length ? 1 : 0;
  const brandSeen = [...bw].some(b => has(b));
  if (!brandSeen && !byBarcode) return no('another brand');
  if (score < 0.6) return no('the names are different', score);

  // Model words on one side only: "Edge 70 Neo" is not "Edge 70". Either the SKU or the start of the title may carry them.
  const mine = new Set(model.filter(t => VARIANT.has(t)));
  const lostVariant = [...mine].filter(t => !has(t));
  if (lostVariant.length) return no(`Amazon page is not the "${lostVariant.join(' ')}" model`, score);
  const inTitle = words(headOf(p.name)).filter(t => VARIANT.has(t) && !mine.has(t) && !words(erp.model).includes(t));
  if (inTitle.length) return no(`Amazon page is the "${inTitle.join(' ')}" model`, score);

  const a = memOf(erp.model), b = memOf(p.name), c = memOf(String(p.sku ?? ''));
  const ram = b.ram ?? c.ram, storage = b.storage ?? c.storage;
  if (a.storage && storage && a.storage !== storage) return no(`storage differs (${a.storage} GB in ERP, ${storage} GB on Amazon)`, score);
  if (a.ram && ram && a.ram !== ram) return no(`RAM differs (${a.ram} GB in ERP, ${ram} GB on Amazon)`, score);

  const phrase = [...erp.model.matchAll(/\(([^()]*)\)/g)].map(m => m[1]).filter(x => !/\d\s*(gb|tb)/i.test(x)).join(' ');
  const mineC = baseColours(phrase), theirs = new Set(baseColours(both));
  const colourWords = words(phrase).filter(t => t.length > 3 && !COMMON.has(t));
  if (mineC.length && theirs.size && !mineC.some(x => theirs.has(x)) && !colourWords.some(t => page.has(t)))
    return no(`colour differs (${phrase.trim()} in ERP)`, score);
  if (mineC.length && !theirs.size && !colourWords.some(t => page.has(t)) && !byBarcode) return { verdict: 'maybe', score, problem: 'Amazon name does not say the colour', byBarcode };
  if ((a.storage && !storage) && !byBarcode) return { verdict: 'maybe', score, problem: 'Amazon name does not say the storage', byBarcode };
  // A name with no model number at all needs a very close match (or the barcode) to be sure.
  if (!codes.length && score < 1 && !byBarcode) return { verdict: 'maybe', score, problem: 'names are only similar', byBarcode };
  if (score < 0.8 && !byBarcode) return { verdict: 'maybe', score, problem: 'names are only similar', byBarcode };
  return { verdict: 'same', score, problem: null, byBarcode };
}

/** Listings that share a telling word with a product, so 700 products × 3,000 listings stays quick. */
export class ListingIndex<T extends PageLite> {
  private post = new Map<string, number[]>();
  private eans = new Map<string, number[]>();
  constructor(private list: T[]) {
    list.forEach((l, i) => {
      for (const t of new Set(words(`${l.sku ?? ''} ${l.name}`))) { const a = this.post.get(t); if (a) a.push(i); else this.post.set(t, [i]); }
      const e = bare(l.ean); if (e.length >= 7) this.eans.set(e, [...(this.eans.get(e) ?? []), i]);
    });
  }
  find(erp: { model: string; brand: string; ean?: string | null }): { item: T; v: Verdict }[] {
    const ids = new Set<number>(this.eans.get(bare(erp.ean)) ?? []);
    const bw = new Set(brandWords(erp.brand));
    const lists = [...new Set(words(modelPart(erp.model)))].filter(t => !bw.has(t) && !COMMON.has(t)).map(t => this.post.get(t) ?? []).filter(a => a.length).sort((a, b) => a.length - b.length);
    for (const a of lists.slice(0, 2)) for (const i of a.slice(0, 600)) ids.add(i);
    return [...ids].map(i => ({ item: this.list[i], v: judge(erp, this.list[i]) })).filter(r => r.v.verdict !== 'no')
      .sort((x, y) => Number(y.v.verdict === 'same') - Number(x.v.verdict === 'same') || Number(y.v.byBarcode) - Number(x.v.byBarcode) || y.v.score - x.v.score);
  }
}

/** Reads Seller Central's "All Listings" / "Active Listings" report (tab-separated text). */
export function parseReport(text: string): { rows: { sku: string; asin: string | null; ean: string | null; name: string; price: number | null; quantity: number | null; channel: string; status: string | null }[]; full: boolean } {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  const head = (lines[0] ?? '').split('\t').map(h => h.trim().toLowerCase().replace(/^"|"$/g, '').replace(/[\s_]+/g, '-'));
  const col = (...names: string[]) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
  const sku = col('seller-sku', 'sku'), name = col('item-name', 'title'), asin = col('asin1', 'asin'), price = col('price'), qty = col('quantity'),
    ch = col('fulfillment-channel', 'fulfilment-channel'), st = col('status'), pid = col('product-id'), pt = col('product-id-type');
  if (sku < 0 || name < 0) throw new Error('This is not a listings report. In Seller Central open Reports → Inventory reports, choose "All Listings Report" and upload that file');
  const num = (s: string | undefined) => { const n = Number(String(s ?? '').replace(/,/g, '')); return String(s ?? '').trim() !== '' && Number.isFinite(n) ? n : null; };
  const rows = new Map<string, any>();
  for (const line of lines.slice(1)) {
    const c = line.split('\t').map(x => x.trim());
    if (!c[sku]) continue;
    const id = pid >= 0 ? c[pid] ?? '' : '';
    const isAsin = /^B0[A-Z0-9]{8}$/.test(id);
    rows.set(c[sku], {
      sku: c[sku], name: c[name] || c[sku], asin: (asin >= 0 && c[asin]) || (isAsin ? id : null) || null,
      ean: /^\d{8,14}$/.test(id) && (pt < 0 || ['3', '4'].includes(c[pt])) ? id : null,
      price: price >= 0 ? num(c[price]) : null, quantity: qty >= 0 ? num(c[qty]) : null,
      channel: /^amazon/i.test(ch >= 0 ? c[ch] ?? '' : '') ? 'fba' : 'merchant', status: st >= 0 ? c[st] || null : null,
    });
  }
  if (!rows.size) throw new Error('The report has no listings in it');
  return { rows: [...rows.values()], full: st >= 0 };   // the Active report has no status column and lists only live offers
}
