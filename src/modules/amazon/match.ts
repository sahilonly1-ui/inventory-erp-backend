/**
 * Is this Amazon listing / product page the same product as the ERP one?
 * No database, no network: tested in src/__tests__/amazonMatch.test.ts.
 *
 * A barcode alone is not trusted: on Amazon some EANs sit on the wrong product
 * (a charger's EAN on a phone page), so the name has to agree too.
 */
import { memOf } from '../shopify/listing.rules';
import { baseColours } from '../shopify/listing.meta';

export interface PageLite { sku?: string | null; asin?: string | null; name: string; ean?: string | null; brand?: string | null }
export interface Verdict { verdict: 'same' | 'maybe' | 'no'; score: number; problem: string | null; byBarcode: boolean }

const words = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/&/g, ' and ').replace(/(\d)\.(\d)/g, '$1p$2')
  .replace(/[^a-z0-9+]+/g, ' ').trim().split(' ').filter(Boolean);
/** Words that mean another model when only one side has them ("Edge 70" ↔ "Edge 70 Neo"). */
const VARIANT = new Set(['pro', 'ultra', 'plus', 'max', 'lite', 'neo', 'fusion', 'fe', 'mini', 'power', 'turbo', 'edge', 'se', 'prime', 'essential', 'nc', 'club', 'stage', 'flip', 'fold']);
/** Words that say what a thing is, not which one it is. */
const COMMON = new Set(['with', 'and', 'for', 'the', 'in', 'on', 'of', 'by', 'a', 'to', 'new', 'wireless', 'wired', 'bluetooth', 'portable', 'true', 'smart', 'watch', 'smartwatch', 'speaker', 'soundbar',
  'earbuds', 'earphones', 'earphone', 'headphone', 'headphones', 'headset', 'over', 'ear', 'noise', 'cancelling', 'cable', 'charger', 'adapter', 'adaptor', 'power', 'bank', 'powerbank', 'smartphone', 'mobile', 'phone',
  '5g', '4g', 'ram', 'rom', 'storage', 'gb', 'tb', 'inch', 'tv', 'led', 'music', 'player', 'android', 'waterproof', 'type', 'usb', 'pantone', 'without', 'buds', 'tws', 'wearable', 'calling', 'laptop', 'tablet', 'notebook']);
const ALIAS: Record<string, string[]> = { motorola: ['moto'], nothing: ['cmf'], carvaan: ['saregama'], elements: ['5e'], redmi: ['xiaomi', 'mi'], xiaomi: ['redmi', 'mi'], samsung: ['galaxy'], boat: ['boat'] };

const isMem = (t: string) => /^\d+(gb|tb)$/.test(t);
/** "(Blue)" parts and "8/128GB" out: what is left names the model. */
const modelPart = (s: string) => s.replace(/\([^()]*\)/g, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:gb)?\s*[/+]\s*\d+(?:\.\d+)?\s*(?:gb|tb)?\b/gi, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:gb|tb)(?:\s*r[ao]m)?\b/gi, ' ');
const codeIn = (t: string) => /\d/.test(t) && !isMem(t) && t !== '5g' && t !== '4g';
const bare = (s: string | null | undefined) => String(s ?? '').trim().replace(/^0+/, '');

export function brandWords(brand: string): string[] {
  const b = words(brand);
  return [...b, ...b.flatMap(x => ALIAS[x] ?? [])];
}

/** What kind of thing a name describes. Two names that both say it and disagree are different products. */
const KINDS: [string, RegExp][] = [
  ['mic', /\b(mics?|microphones?)\b/], ['case', /\b(case|cover|sleeve|strap|screen guard|tempered)\b/], ['charger', /\b(charger|adapter|adaptor|magpad)\b/], ['cable', /\bcable\b/], ['powerbank', /\bpower ?bank\b/],
  ['laptop', /\b(laptop|notebook|book\d*)\b/], ['tablet', /\b(tablet|tab|pad)\b/], ['tv', /\b(tv|television)\b/], ['soundbar', /\bsound ?bar\b/], ['speaker', /\b(speakers?|party ?box)\b/],
  ['watch', /\b(smart ?)?watch(es)?\d*\b/], ['band', /\bband\b/], ['neckband', /\bneck ?band\b/], ['buds', /\b(ear ?)?buds\b|\btws\b|\btrue(ly)? wireless\b|\btruly wireless\b/], ['headphone', /\bheadphones?\b|\bheadset\b|\b(over|on) ear\b/],
];
/** These say what it is even when another kind is named as well ("Partybox Wireless Mic", "Watch charger"). */
const ACCESSORY = new Set(['mic', 'case', 'charger', 'cable', 'powerbank']);
export function kindsOf(text: string, all = false): Set<string> {
  // "with mic" and "with charger" are features, not the thing itself.
  const t = ` ${words(text.replace(/\b(with|without|no|and|\+|&)\s+(?:[a-z-]+\s+){0,3}?(mics?|microphones?|charger|adapter|cable|strap|subwoofer)\b/gi, ' ')).join(' ')} `;
  const found = KINDS.filter(([, re]) => re.test(t)).map(([k]) => k);
  const accessory = found.filter(k => ACCESSORY.has(k));
  // Further down a long title an accessory is often just a feature: then every kind that is named counts.
  if (accessory.length && !all) return new Set(accessory);
  if (found.length) return new Set(found);
  return memOf(text).storage && /\d\s*(gb|tb)/i.test(text) ? new Set(['phone']) : new Set();
}

/** Model numbers in a name, without sizes and ratings ("160 Watt", "80 cm", "44MM"). */
const UNIT = '(?:w|watts?|mm|cm|m|mah|inch(?:es)?|ch|channels?|hz|khz|k|mp|db|h|hours?|hrs?|v|amp|a|gb|tb|kg|g|ml)';
/** Screen size, Bluetooth version, playing time and the like: numbers that do not name a model. */
const describing = (s: string) => s.replace(/\b\d+(?:\.\d+)?\s*(?:["”″]|'')/g, ' ').replace(/\b(?:bluetooth|bt)?\s*v?\d\.\d(?=\s*(?:bluetooth|ghz|gbps|channel|ch\b))/gi, ' ').replace(/\b(?:bluetooth|bt|usb)\s*v?\d(?:\.\d)?\b/gi, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:ghz|gbps|mbps|dpi|nits)\b/gi, ' ').replace(/\b(?:up\s?to\s*)?\d+\+?\s*(?:hours?|hrs?|h|days?)\b/gi, ' ');
const codesOf = (s: string) => words(modelPart(describing(s)).replace(/(\d)\.(\d)/g, '$1p$2').replace(new RegExp(`\\b\\d+(?:p\\d+)?\\s*-?\\s*${UNIT}\\b`, 'gi'), ' ')).filter(codeIn);

/** Words of a colour name that single it out: "Pantone Capri Cyan" → capri, "Light Blue" → nothing. */
const PLAIN = new Set(['pantone', 'light', 'dark', 'deep', 'awesome', 'bright', 'matte', 'metallic', 'classic', 'stylish', 'titanium', 'new', 'colour', 'color', 'black', 'white', 'blue', 'green', 'red', 'pink', 'purple', 'violet', 'gray', 'grey', 'silver', 'gold', 'golden', 'orange', 'yellow', 'brown', 'beige', 'navy', 'rose', 'cyan',
  'wifi', 'only', 'lte', 'bluetooth', 'gps', 'storage', 'ram', 'other', 'offers', 'compatible', 'android', 'ios']);
const shadeWords = (s: string) => words(s).filter(t => t.length > 3 && !/\d/.test(t) && !COMMON.has(t) && !PLAIN.has(t));
const inBrackets = (s: string) => [...s.matchAll(/\(([^()]*)\)/g)].map(m => m[1]).join(' , ');

/** The part of a long Amazon title that names the product: before the first "|", "(" or ",". */
const headOf = (name: string) => name.split(/[|(,]|\s-\s/)[0];

// Working out what a name says is the slow part, and each name is compared hundreds of times: remember it per object.
type Erp = { model: string; brand: string; ean?: string | null; category?: string | null };
interface PageFacts { both: string; page: Set<string>; glue: Set<string>; squashed: string; title: string; kinds: Set<string>; mem: ReturnType<typeof memOf>; skuMem: ReturnType<typeof memOf> }
const pages = new WeakMap<object, PageFacts>();
function pageFacts(p: PageLite): PageFacts {
  const old = pages.get(p); if (old) return old;
  const both = `${p.sku ?? ''} ${p.name}`, w = words(both);
  // The first part of the title and the SKU say what it is; the rest lists features and what is in the box.
  const title = headOf(p.name), k = kindsOf(`${p.sku ?? ''} ${title}`);
  const f = { both, page: new Set(w), glue: new Set(w.flatMap(t => { const m = t.match(/^([a-z]{2,})(\d+\+?)$/); return m ? [m[1], `${m[1]}|${m[2]}`] : []; })), squashed: w.join(''), title, kinds: k.size ? k : kindsOf(p.name, !/\bcompatible (with|for)\b/i.test(title)), mem: memOf(p.name), skuMem: memOf(String(p.sku ?? '')) };
  pages.set(p, f); return f;
}
const erps = new WeakMap<object, { bw: Set<string>; kind: Set<string>; model: string[] }>();
function erpFacts(e: Erp) {
  const old = erps.get(e); if (old) return old;
  const bw = new Set(brandWords(e.brand)), k = kindsOf(e.model);
  const f = { bw, kind: k.size ? k : kindsOf(e.category ?? ''), model: words(modelPart(e.model)).filter(t => !bw.has(t)) };
  erps.set(e, f); return f;
}

const apart = (s: string) => s.replace(/([a-z])(\d)/gi, '$1 $2');
/** Model words only Amazon has. "Pro Sound" and "Power Adapter" are not models, "Fold6" has the word "fold" in it. */
const plainVariants = (s: string) => words(apart(s.replace(/\bpro\s+(sound|bass)\b/gi, ' ').replace(/\b(turbo\s?)?power\s*(adapt[eo]r|bank|output|cord|supply)\b/gi, ' ').replace(/\bmini\s+mic/gi, ' ').replace(/\bultra[- ]+(low|fast|compact|thin|light|slim|hd|portable|wide|soft)\b/gi, ' '))).filter(t => VARIANT.has(t));
const extraVariants = (model: string, title: string) => { const own = new Set(words(apart(model))); return plainVariants(title).filter(t => !own.has(t)); };
const watts = (s: string) => [...s.matchAll(/\b(\d+(?:\.\d+)?)\s*w(?:atts?)?\b/gi)].map(m => Number(m[1]));
const mah = (s: string) => [...s.matchAll(/\b(\d{3,6})\s*mah\b/gi)].map(m => Number(m[1]));

/**
 * Amazon has this very barcode on the page. That is stronger than any wording, so a word or number
 * that is merely left out does not matter. Only what really contradicts it does: Amazon pages carry
 * a wrong barcode now and then.
 */
function sameBarcode(erp: Erp, p: PageLite, missing: string[]): Verdict {
  const { page, glue, title, kinds: theirKind, mem: b } = pageFacts(p);
  const { bw, kind, model } = erpFacts(erp);
  const say = (problem: string | null): Verdict => ({ verdict: problem ? 'maybe' : 'same', score: 1, problem: problem && `Same EAN, but ${problem}`, byBarcode: true });
  // Something of the name must be there, else it is a page with somebody else's barcode on it.
  const inName = [...new Set([...model, ...words(inBrackets(erp.model)).filter(codeIn)])].filter(t => !COMMON.has(t) && !bw.has(t));
  const joinedPage = [...page].join(' '), all = words(p.name).join('');
  const seen = inName.filter(t => page.has(t) || glue.has(t) || (t.length >= 4 && (joinedPage.includes(t) || all.includes(t))) || (t.length === 3 && /\d/.test(t) && all.includes(t)));
  const brandSeen = [...bw].some(w => page.has(w)) || (!!p.brand && words(p.brand).some(w => bw.has(w)));
  const kindsMeet = [...kind].some(k => theirKind.has(k));
  if (inName.length ? !seen.length : !(brandSeen && (kindsMeet || !kind.size || !theirKind.size))) return say('the name looks like another product');
  if (kind.size && theirKind.size && !kindsMeet && seen.length / inName.length < 0.34 && !seen.some(t => /\d/.test(t) && t.length >= 3)) return say('it looks like another kind of product');
  const a = memOf(erp.model);
  if (a.storage && b.storage && a.storage !== b.storage) return say(`the storage differs (${a.storage} GB in ERP, ${b.storage} GB on Amazon)`);
  if (a.ram && b.ram && a.ram !== b.ram) return say(`the RAM differs (${a.ram} GB in ERP, ${b.ram} GB on Amazon)`);
  for (const [f, unit] of [[watts, 'W'], [mah, 'mAh']] as const) { const x = f(erp.model), y = f(p.name); if (x.length && y.length && !x.some(n => y.includes(n))) return say(`${x[0]} ${unit} in ERP is ${y[0]} ${unit} on Amazon`); }
  const stuck = new Set(model.flatMap((t, i) => (i && page.has(model[i - 1] + t) ? [model[i - 1], t] : [])));
  const lost = plainVariants(modelPart(erp.model)).filter(t => !stuck.has(t)).filter(t => !words(apart(p.name)).includes(t) || [...glue].some(g => g.startsWith(`${t}|`) && !words(erp.model).includes(g.replace('|', ''))));
  if (lost.length) return say(`the page is not the "${lost.join(' ')}" model`);
  const more = extraVariants(erp.model, title);
  if (more.length) return say(`the page is the "${[...new Set(more)].join(' ')}" model`);
  // Another number of the same make-up in its place: "Rockerz 109" and "Rockerz 110", "S10" and "S9".
  const shape = (t: string) => t.replace(/\d+/g, '0');
  const own = words(erp.model).join('');
  const other = codesOf(title).filter(t => !own.includes(t) && !missing.some(m => t.includes(m)));
  const swapped = missing.filter(m => !isUnit(m)).map(m => other.find(t => shape(t) === shape(m) && !isUnit(t))).find(Boolean);
  if (swapped) return say(`"${missing.join(' ')}" in ERP is "${swapped}" on Amazon`);
  const phrase = [...erp.model.matchAll(/\(([^()]*)\)/g)].map(m => m[1]).filter(x => !/\d\s*(gb|tb)/i.test(x)).join(' ');
  const mineC = baseColours(shadeWords(phrase).length ? phrase.replace(/\btitanium\b/gi, ' ') : phrase), theirs = baseColours(`${title} , ${inBrackets(p.name)} , ${p.name.split(/[-,|]/).pop() ?? ''}`);
  if (mineC.length && theirs.length && !mineC.some(c => theirs.includes(c)) && !shadeWords(phrase).some(t => page.has(t))) return say(`the colour differs (${phrase.trim()} in ERP)`);
  return say(null);
}
const isUnit = (t: string) => new RegExp(`^\\d+(?:p\\d+)?${UNIT}$`).test(t) || /^\d+(st|nd|rd|th)$/.test(t);

export function judge(erp: { model: string; brand: string; ean?: string | null; category?: string | null }, p: PageLite): Verdict {
  const byBarcode = bare(erp.ean).length >= 7 && bare(erp.ean) === bare(p.ean);
  const { both, page, glue, squashed, title, kinds: theirKind, mem: b, skuMem: c } = pageFacts(p);
  const { bw, kind, model } = erpFacts(erp);
  // "Party Box" is also written "Partybox": two words of ours that stand as one on the page.
  const joined = new Set(model.flatMap((t, i) => (i && page.has(model[i - 1] + t) ? [model[i - 1], t] : [])));
  const has = (t: string) => page.has(t) || (t.length >= 3 && /\d/.test(t) && squashed.includes(t));
  const no = (problem: string, score = 0): Verdict => ({ verdict: byBarcode ? 'maybe' : 'no', score, problem, byBarcode });

  const codes = model.filter(codeIn);
  // "Vibe 2" is also written "Vibe2": a short number may be stuck to the word before it.
  const glued = (t: string) => t.length < 3 && glue.has(`${model[model.indexOf(t) - 1]}|${t}`);
  const missing = codes.filter(t => !has(t) && !glued(t));
  if (byBarcode) return sameBarcode(erp, p, missing);
  if (missing.length) return no(`"${missing.join(' ')}" is not in the Amazon name`);
  if (p.brand && !words(p.brand).some(w => bw.has(w)) && ![...bw].some(w => w.length > 2 && words(p.brand).join('').includes(w))) return no(`made by another brand (${p.brand})`);
  if (kind.size && theirKind.size && ![...kind].some(k => theirKind.has(k))) return no(`different kind of product (${[...theirKind].join(', ')} on Amazon)`);
  const names = model.filter(t => !codeIn(t) && !COMMON.has(t));
  const hit = names.filter(t => has(t) || glue.has(t) || joined.has(t)).length;
  const score = names.length ? hit / names.length : codes.length ? 1 : 0;
  const brandSeen = [...bw].some(b => has(b));
  if (!brandSeen && !byBarcode) return no('another brand');
  if (score < 0.6) return no('the names are different', score);

  // Model words on one side only: "Edge 70 Neo" is not "Edge 70". Either the SKU or the start of the title may carry them.
  const mine = new Set(model.filter(t => VARIANT.has(t)));
  const lostVariant = [...mine].filter(t => !has(t));
  if (lostVariant.length) return no(`Amazon page is not the "${lostVariant.join(' ')}" model`, score);
  const inTitle = extraVariants(erp.model, `${headOf(p.name)} ${p.sku ?? ''}`);
  if (inTitle.length) return no(`Amazon page is the "${inTitle.join(' ')}" model`, score);

  const a = memOf(erp.model);
  const ram = b.ram ?? c.ram, storage = b.storage ?? c.storage;
  if (a.storage && storage && a.storage !== storage) return no(`storage differs (${a.storage} GB in ERP, ${storage} GB on Amazon)`, score);
  if (a.ram && ram && a.ram !== ram) return no(`RAM differs (${a.ram} GB in ERP, ${ram} GB on Amazon)`, score);

  if (kind.has('watch')) {
    const lte = (s: string) => /\b(lte|4g|cellular)\b/i.test(s), mm = (s: string) => s.match(/\b(\d{2})\s*mm\b/i)?.[1];
    if (/\b(bluetooth|bt)\b/i.test(erp.model.replace(/calling/i, '')) && !lte(erp.model) && lte(both)) return no('LTE version on Amazon, Bluetooth in ERP', score);
    const x = mm(erp.model), y = mm(both);
    if (x && y && x !== y) return no(`size differs (${x} mm in ERP, ${y} mm on Amazon)`, score);
  }

  const phrase = [...erp.model.matchAll(/\(([^()]*)\)/g)].map(m => m[1]).filter(x => !/\d\s*(gb|tb)/i.test(x)).join(' ');
  const shades = shadeWords(phrase), named = words(phrase).length > 1 && squashed.includes(words(phrase).join(''));
  const theirColour = `${p.sku ?? ''} , ${title} , ${inBrackets(p.name)}`;
  // "Titanium" is the finish when another colour word follows: Titanium Silverblue is not grey.
  const mineC = baseColours(shades.length ? phrase.replace(/\btitanium\b/gi, ' ') : phrase), theirs = new Set(baseColours(theirColour));
  if (!named && mineC.length && theirs.size && !mineC.some(x => theirs.has(x))) return no(`colour differs (${phrase.trim()} in ERP)`, score);
  // Two-tone: "White / Gray" and "Mint / Gray" share one colour only.
  if (!named && mineC.length > 1 && theirs.size > 1 && mineC.some(x => !theirs.has(x)) && [...theirs].some(x => !mineC.includes(x))) return no(`colour differs (${phrase.trim()} in ERP)`, score);
  // The first colour is the main one: "White / Gray" is not a plain graphite case.
  if (!named && mineC.length > 1 && theirs.size === 1 && !theirs.has(mineC[0])) return no(`colour differs (${phrase.trim()} in ERP)`, score);
  // "Capri Cyan" and "Nautical Blue" are both blue, yet two products.
  if (shades.length && !shades.some(t => page.has(t)) && shadeWords(inBrackets(p.name) + ' ' + inBrackets(String(p.sku ?? ''))).some(t => !bw.has(t) && !words(modelPart(erp.model)).includes(t)))
    return { verdict: 'maybe', score, problem: `colour name differs (${phrase.trim()} in ERP)`, byBarcode };
  // A number only Amazon has: "Buds Air" is not "Buds Air 2". The shop's own SKU says it best.
  const own = words(String(p.sku ?? '')).length >= 3 ? String(p.sku) : title;
  const mineCodes = [...codes, ...words(erp.model).filter(codeIn)];
  const extra = codesOf(own).filter(t => !mineCodes.some(m => m.includes(t) || t.includes(m)) && !words(erp.model).join('').includes(t));
  if (extra.length) return { verdict: 'maybe', score, problem: `"${extra[0]}" is only in the Amazon name`, byBarcode };
  if (mineC.length && !theirs.size && !shades.some(t => page.has(t)) && !byBarcode) return { verdict: 'maybe', score, problem: 'Amazon name does not say the colour', byBarcode };
  if ((a.storage && !storage) && !byBarcode) return { verdict: 'maybe', score, problem: 'Amazon name does not say the storage', byBarcode };
  if (shades.length && !mineC.length && !shades.some(t => page.has(t)) && !byBarcode) return { verdict: 'maybe', score, problem: 'Amazon name does not say the colour', byBarcode };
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
  find(erp: { model: string; brand: string; ean?: string | null; category?: string | null }): { item: T; v: Verdict }[] {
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
