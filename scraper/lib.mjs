// Pure helpers for the price scraper — no browser, unit-tested in lib.test.mjs.

// ── Store URL rules (mirror src/modules/pricewatch/stores.ts) ──────────────
export const PRODUCT_URL = {
  amazon: u => /\/(dp|gp\/product)\/[A-Z0-9]{10}/i.test(u.pathname) && /amazon\.in$/.test(u.hostname),
  flipkart: u => /\/p\/itm[a-z0-9]+/i.test(u.pathname) && /flipkart\.com$/.test(u.hostname),
  croma: u => /\/p\/\d+/.test(u.pathname) && /croma\.com$/.test(u.hostname),
  reliance: u => /reliancedigital\.in$/.test(u.hostname) && u.pathname.length > 10
    && !/^\/(search|products|collection|c|brand|cart|login|offers?)\b/i.test(u.pathname)
    && (/\/p\/|\/product\/|-\d{5,}/.test(u.pathname)),
  official: u => u.pathname.length > 3,
};
export function isProductUrl(store, href) {
  try { return !!PRODUCT_URL[store]?.(new URL(href)); } catch { return false; }
}
/** One key per product page, so duplicate links on a search page collapse. */
export function urlKey(store, href) {
  try {
    const u = new URL(href);
    if (store === 'amazon') return u.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase() ?? href;
    if (store === 'flipkart') return u.pathname.match(/\/p\/(itm[a-z0-9]+)/i)?.[1] ?? href;
    return u.hostname + u.pathname.replace(/\/+$/, '');
  } catch { return href; }
}

// ── Matching a search result to our product ────────────────────────────────
// Words that describe a category, not a model — they never decide a match.
const GENERIC = new Set(['soundbar', 'sound', 'subwoofer', 'woofer', 'channel', 'dolby', 'atmos', 'home', 'theatre', 'theater', 'surround',
  'speakers', 'earbuds', 'earphones', 'headphones', 'headphone', 'tws', 'true', 'smart', 'watch', 'smartwatch', 'tv', 'led', 'oled', 'qled',
  'inch', 'inches', 'cm', 'display', 'deep', 'bass', 'stereo', 'audio', 'music', 'waterproof', 'ultra', 'portable', 'party', 'karaoke',
  'microphone', 'mic', 'mics', 'noise', 'cancelling', 'canceling', 'anc', 'hdmi', 'earc', 'optical', 'bluetooth', 'wireless', 'wired', 'mobile', 'tablet',
  '5g', '4g', 'dual', 'sim', 'ram', 'rom', 'storage', 'memory', 'eco', 'headset', 'headsets', 'earphone', 'earpods', 'earbods', 'buds', 'neckband',
  'foldable', 'calling', 'player', 'over', 'ear', 'on', 'speaker', 'fitness', 'tracker', 'charging', 'case', 'generation', 'gen', 'series']);
const STOP = new Set(['with', 'and', 'the', 'for', 'of', 'in', 'by', 'new', 'latest', 'edition', 'version', 'speaker', 'speakers',
  'portable', 'bluetooth', 'wireless', 'wifi', 'wi', 'fi', 'smartphone', 'mobile', 'phone', 'android', 'india', 'black', 'white',
  'blue', 'grey', 'gray', 'red', 'green', 'silver', 'gold', 'party', 'box']);
// Always an accessory listing:
const ACCESSORY_STRONG = /\b(tempered|screen guard|protector|replacement|sticker|decal|skin)\b|compatible (with|for)\b/i;
// Accessories that lead the title ("Ear Cushions for JBL Tune 760NC", "Silicon Strap for
// Realme Watch 2 Pro") — before any word naming our kind of product.
const ACCESSORY_LEAD = /\b(cushions?|ear ?pads?|ear ?tips?|straps?|belts?|protectors?|guards?|covers?|cases?|pouch|skins?)\b/i;
// A listing that sells our product together with something else.
const BUNDLE = /\bwith (amazon )?echo\b|\bcombo\b|\bbundle\b|\b(pack|set) of [2-9]\b|\+\s?(free\s)?(amazon|echo|alexa)\b/i;
// What kind of product a title is about. Two titles of different kinds are never the same
// product ("Redmi Earbuds S" is not "Redmi Note 17 5G (8GB RAM, 128GB)").
const KINDS = {
  ear: /^(earbuds?|buds|earphones?|tws|neckband|airdopes|earclips?|ows|earpods|airpods|headphones?|headsets?|iem)$/,
  speaker: /^(speakers?|soundbars?|subwoofer|boombox|partybox|bar|karaoke)$/,
  watch: /^(watch|watches|smartwatch|band|smartband)$/,
  tablet: /^(tab|tablet|tablets|pad|ipad)$/,
  phone: /^(phone|smartphones?|iphone)$/,
};
export function kindsOf(text) {
  const raw = String(text || '').replace(/\b(dual|tri|multi)[ -]band\b/gi, ' ');
  const toks = raw.toLowerCase().match(/[a-z0-9]+/g) || [];
  const out = new Set(Object.keys(KINDS).filter(k => toks.some(t => KINDS[k].test(t))));
  // "8GB RAM", "8/256GB", "(12GB, 256GB)": a phone — or a tablet when it says so.
  if (!out.has('tablet') && /\b\d{1,2}\s?gb\s?ram\b|\b\d{1,2}\s?\/\s?\d{2,4}\s?gb\b|\(\s*\d{1,2}\s?gb\s?[,+/]\s?\d{2,4}\s?gb/i.test(raw)) out.add('phone');
  return out;
}
// Accessory words that also appear in real product titles ("…with Alexa Voice
// Remote", "…with charger") — only an accessory when it is "X for <product>".
const ACCESSORY = /\b(case|cover|pouch|strap|band|charger|adapter|adaptor|cable|bag|sleeve|stand|mount|holder|remote|refill|spare|carry)\b[^,]{0,40}\bfor\b/i;
const NOT_NEW = /\b(renewed|re-newed|refurbished|pre-?owned|used|open box|certified re)\b/i;

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const tokens = s => norm(s).split(' ').filter(Boolean);

/**
 * 0..1 — how well a listing title matches our product name. Any token with a
 * digit (model numbers: "120", "s26", "160w") must appear exactly, and the
 * brand must appear, otherwise 0: a PartyBox 110 is never a PartyBox 120.
 */
// Spec tokens ("160w", "5000mah", "120hz") are often left out of listing titles,
// so they don't decide a match. Model numbers ("120", "s26", "3rd") and storage
// ("256gb") do.
const SPEC = /^\d+(w|watt|watts|mah|hz|mm|cm|inch|in|v|h|hr|hrs|hours|k)$/;

// "128 GB" and "128GB" are the same thing. Stores write it both ways (Flipkart and
// Amazon usually with a space), and with the space the storage token never matched —
// worse, in the space-free fallback "128gb" ran straight into the next number ("…128gb4gb"
// or "14128gb") and was rejected as a different model. Joined before anything else.
const joinUnits = s => String(s || '').replace(/(\d)\s+(gb|tb|mb)\b/gi, '$1$2');

/**
 * Does the store title name a newer / other model than ours by adding a model number right after
 * one of our words? "JBL Tune Buds 2" is not "JBL Tune Buds", "Fire TV Stick 4K" is not "Fire TV
 * Stick HD", "Nord 4" is not "Nord CE4", "iPhone 16e" is not "iPhone 16". Sizes and specs that
 * follow a number ("108 cm", "64 GB", "60 W") and 4G / 5G don't count; "II", "2nd Gen" read as 2.
 * (Same rule in the ERP screen: inventory-erp-frontend src/lib/titleMatch.ts.)
 */
export function addsModelNumber(name, candidate) {
  if (!name || !candidate) return false;
  const ROM = { ii: '2', iii: '3', iv: '4', vi: '6' };
  const prep = x => String(x).toLowerCase()
    .replace(/\b(\d+)\s*(st|nd|rd|th)\s*gen(eration)?\b/g, '$1')
    .replace(/\b(\d+)(st|nd|rd|th)\b/g, '$1')
    .replace(/\b\d+(\.\d+)+\b/g, ' ')
    .replace(/\b(ii|iii|iv|vi)\b/g, m => ROM[m]);
  const nameT = prep(name).match(/[a-z0-9]+/g) || [];
  const have = new Set(nameT);
  const words = new Set(nameT.filter(t => /^[a-z]{2,}$/.test(t)));
  const cand = (prep(candidate).match(/[a-z0-9]+/g) || []).slice(0, 9);
  const UNIT = /^(gb|tb|mb|w|watts?|mah|hrs?|hours?|h|mm|cm|inch(es)?|in|ch|channels?|pcs|pc|pack|x|v|hz|kg|g|m|ft|days?|months?|years?|yrs?|mins?|db|k|mp|nits|ram|rom|gen)$/;
  for (let i = 1; i < cand.length; i++) {
    const t = cand[i];
    if (/^[45]g$/.test(t) || /^\d+[whv]$/.test(t)) continue;   // 5G; 60W, 42H, 9V are specs
    if (words.has(cand[i - 1]) && /^\d{1,3}[a-z]?$/.test(t) && !have.has(t) && !UNIT.test(cand[i + 1] || '')
      && !have.has(t + (cand[i + 1] || '')) && ![...have].some(h => h.startsWith(t) && /^[a-z]+$/.test(h.slice(t.length)))) return true;   // "680 NC" is our "680NC"
  }
  for (const t of cand) {
    const m = t.match(/^([a-z]{3,})(\d{1,3}[a-z]?)$/);
    if (m && words.has(m[1]) && !have.has(t) && !have.has(m[2]) && !/^[45]g$/.test(m[2])) return true;
  }
  return false;
}

export function titleScore(name, brand, candidate) {
  if (addsModelNumber(name, candidate)) return 0;   // "Tune Buds 2" for our "Tune Buds"
  name = joinUnits(name);
  candidate = joinUnits(candidate);
  // "Acton III" on the store is "Acton 3" in the ERP.
  candidate = String(candidate).replace(/\b([A-Za-z]{2,})\s+(II|III|IV|VI)\b/g, (m, w, r) => `${w} ${{ II: 2, III: 3, IV: 4, VI: 6 }[r.toUpperCase()]}`);
  // "5G" in our name is not needed in a title that leaves it out — only a title that
  // names the other network ("4G") is a different phone.
  const net5 = /\b5g\b/i.test(name), net4 = /\b4g\b/i.test(name);
  if ((net5 && /\b4g\b/i.test(candidate) && !/\b5g\b/i.test(candidate)) || (net4 && /\b5g\b/i.test(candidate) && !/\b4g\b/i.test(candidate))) return 0;
  name = String(name).replace(/\b[45]g\b/gi, ' ');
  // A model code in brackets ("(WF-1000XM4)") is often left out by stores, but a listing
  // carrying a different code of the same series ("WH-1000XM6") is another product.
  const codes = (String(name).match(/\(([^)]*)\)/g) || []).map(b => b.slice(1, -1).toLowerCase().replace(/[^a-z0-9]/g, '')).filter(c => /[a-z]/.test(c) && /\d{3,}/.test(c));
  const candSq = String(candidate).toLowerCase().replace(/[^a-z0-9]/g, '');
  const candT = String(candidate).toLowerCase().replace(/(\w)-(\w)/g, '$1$2').match(/[a-z0-9]+/g) || [];
  for (const c of codes) {
    if (candSq.includes(c)) continue;
    const core = c.match(/\d{3,}/)[0];
    if (candT.some(t => t !== c && t.includes(core) && /[a-z]/.test(t))) return 0;
  }
  if (BUNDLE.test(candidate) && !BUNDLE.test(name)) return 0;
  const nk = kindsOf(name), ck = kindsOf(candidate);
  if (nk.size && ck.size && ![...nk].some(k => ck.has(k))) return 0;
  // Bracketed extras in ERP names — SKU codes "(JBLCLIP5SQUAD)", colours
  // "(Black)" — aren't in store titles, so they don't count. Storage/RAM in
  // brackets "(8GB/256GB)" does.
  name = String(name).replace(/\(([^)]*)\)/g, (m, inner) => (/\d+\s?(gb|tb)\b/i.test(inner) || (/^[a-z]{0,3}\d{1,3}[a-z]{0,3}$/i.test(inner.trim()) && !/^[45]g$/i.test(inner.trim())) ? ` ${inner} ` : ' '));
  const cand = norm(candidate);
  if (!cand) return 0;
  const squashed = cand.replace(/ /g, '');
  const nameN = norm(name);
  // "Case for iPhone 15" — the accessory word leads the title; "…Speaker … Detachable Strap
  // (ULT Button for Massive Bass)" far down a long title is still the speaker.
  if ((ACCESSORY_STRONG.test(cand) && !ACCESSORY_STRONG.test(nameN)) || (ACCESSORY.test(cand.slice(0, 70)) && !ACCESSORY.test(nameN))) return 0;
  if (NOT_NEW.test(cand)) return 0;
  {
    const acc = cand.match(ACCESSORY_LEAD);
    if (acc && !ACCESSORY_LEAD.test(nameN)) {
      const kindAt = tokens(cand).findIndex(t => [...nk].some(k => KINDS[k].test(t)));
      const accAt = tokens(cand.slice(0, acc.index)).length;
      if (kindAt < 0 ? accAt < 6 : accAt < kindAt) return 0;
    }
  }
  // The brand must appear — or the line it is sold under, which is how many listings are
  // titled: "Redmi 13C" for Xiaomi, "Moto g37" for Motorola, "POCO X7" for Xiaomi.
  if (brand && !squashed.includes(norm(brand).replace(/ /g, ''))) {
    const line = tokens(name)[0];
    const lineOk = line && line !== norm(brand).replace(/ /g, '') && line.length >= 3 && /[a-z]/.test(line)
      && !/\d/.test(line) && !isGenericWord(line) && squashed.includes(line);
    if (!lineOk) return 0;
  }

  // "2.1", "5.1", "3.1.2" (channels) are specs, not model numbers.
  const nameNoChannels = String(name).replace(/\b\d(\.\d){1,2}\b(\s*(ch|channel))?/gi, ' ');
  const candTokensAll = tokens(cand);
  const all = tokens(nameNoChannels);
  const pairs = candTokensAll.slice(0, -1).map((c, i) => c + candTokensAll[i + 1]);   // "Go 4" → "go4"
  const has = t => new RegExp(`(^|[^0-9])${t}(?![0-9])`).test(cand) || new RegExp(`(^|[^0-9])${t}(?![0-9])`).test(squashed) || pairs.includes(t);
  let modelMatched = false;
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (!/\d/.test(t) || SPEC.test(t)) continue;
    // A stock code after the model ("Flip 7 … JBLFLIP7BLK", "Aurel 1 … POR-1374") is
    // the ERP's own reference; stores rarely print it, so it may be missing.
    const skuLike = (t.length >= 6 && /[a-z].*\d|\d.*[a-z]/.test(t) && (t.match(/[a-z]/g) || []).length >= 3) || (/^\d{3,5}$/.test(t) && /^[a-z]{2,4}$/.test(all[i - 1] || '') && ['por', 'tor', 'bsw', 'pfb', 'fit', 'ms', 'mh', 'es', 'sc', 'scm', 'hp', 'ptwe', 'sm', 'r'].includes(all[i - 1]));
    if (skuLike && modelMatched && !has(t)) continue;
    if (!has(t)) return 0;                       // model number must match exactly
    modelMatched = true;
    // …and not as the start of another model: "90" is not "90x", "6" is not "6R", "13" is not "13C".
    if (/^\d+$/.test(t) && !candTokensAll.includes(t) && candTokensAll.some(c => new RegExp(`^${t}[a-z]$`).test(c))) return 0;
    // …and so must the word naming the line right before it: "Club 120" is not
    // "PartyBox 120", "Encore 2" is not "Flip 2". Generic words are skipped.
    const prev = all[i - 1];
    if (prev && !/\d/.test(prev) && !STOP.has(prev) && prev.length > 1 && !squashed.includes(prev)) return 0;
  }
  // A model variant we didn't ask for ("S26 Ultra", "Clip 5 Pro") — but not when
  // it is part of a hyphenated adjective ("Ultra-Portable", "Max-Bass").
  // Only counts next to the model number ("S26 Ultra", "Clip 5 Pro", "Encore
  // Essential 2") — "Superior Pro Sound" further along the title is just marketing.
  const rawToks = String(candidate).toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) || [];
  const modelNums = all.filter(t => /\d/.test(t) && !SPEC.test(t));
  const numAt = rawToks.map((t, i) => (modelNums.some(n => t === n || t.endsWith(n) || (i > 0 && rawToks[i - 1] + t === n)) ? i : -1)).filter(i => i >= 0);
  for (const v of ['pro', 'ultra', 'max', 'plus', 'lite', 'mini', 'fe', 'neo', 'essential', 'go', 'air', 'prime', 'club', 'encore']) {
    if (all.includes(v) || all.some(t => t.startsWith(v) && /^\d/.test(t.slice(v.length)))) continue;   // "GO4" is "Go 4"
    // "ULT Field 1 Wireless Ultra Portable", "Max Bass": an adjective before a plain
    // describing word, not a model variant.
    const ADJ = { ultra: /^(portable|slim|thin|compact|light|lightweight)$/, max: /^(bass|sound|volume|battery)$/, pro: /^(sound|audio|grade|gaming)$/ };
    const adjective = i => !!ADJ[rawToks[i]] && ADJ[rawToks[i]].test(rawToks[i + 1] || '');
    const near = numAt.length
      ? rawToks.some((t, i) => t === v && !adjective(i) && numAt.some(d => i >= d - 1 && i <= d + 2))
      : rawToks.some((t, i) => t === v && !adjective(i));
    if (near) return 0;
  }
  // Distinctive words ("Essential", "Cinema", "Bar", "Boombox") identify the model:
  // all must be present (one may be missing/misspelt when the name has 3 or more).
  const brandN = norm(brand || '').replace(/ /g, '');
  const distinctive = [...new Set(all.filter(t => !/\d/.test(t) && t !== brandN && ((!isGenericWord(t) && t.length > 2) || /^(go|fe)$/.test(t))))];
  // Short line words ("Go", "FE") must stand as words: "go" inside "algorithm" isn't one.
  const found = w => (w.length <= 2 ? candTokensAll.includes(w) || pairs.some(p => p.startsWith(w) && /\d/.test(p.slice(w.length))) : wordFound(w, candTokensAll, squashed));
  // A single-letter variant ("Buds S", "Earbuds S") must be there too.
  for (let i = 1; i < all.length; i++) {
    const t = all[i];
    if (/^[b-z]$/.test(t) && !/\d/.test(all[i - 1]) && !candTokensAll.includes(t) && !squashed.includes(all[i - 1] + t)) return 0;
  }
  // Nothing but the brand / its line and a kind of product ("Moto Watch", "Redmi Earbuds
  // S", "Mi Smart Speaker"): the listing must at least be that kind of product.
  const line0 = tokens(name)[0];
  const core = distinctive.filter(w => w !== line0);
  if (!modelNums.length && !core.length && nk.size && ![...nk].some(k => ck.has(k))) return 0;
  // A model number the listing adds straight after one of our model words is a different
  // model: "Nova 2" is not "Nova", "Clip 5" is not "Clip". (Numbers we have, like "iPhone 14",
  // are fine; "5G" and "64GB" are not model numbers.)
  // Channel counts ("Bar 2.1", "5.1 ch") are specs, not model numbers — left out here too.
  // Decimals ("1.47\" display", "2.1 ch") are sizes and channel counts, never model numbers.
  const candToks = String(candidate).toLowerCase().replace(/\b\d+(\.\d+){1,2}\b(\s*(ch|channel))?/gi, ' ').match(/[a-z0-9]+/g) || [];
  for (let i = 0; i + 1 < candToks.length; i++) {
    if (distinctive.includes(candToks[i]) && /^\d{1,4}$/.test(candToks[i + 1]) && !modelNums.includes(candToks[i + 1])
      && !modelNums.includes(candToks[i + 1] + (candToks[i + 2] || ''))) return 0;   // "680 NC" is our "680NC"
  }
  const missingW = distinctive.filter(w => !found(w));
  // A line word we asked for ("Pro", "Ultra", "Lite"…) is never the one allowed to be missing.
  if (missingW.some(w => /^(pro|ultra|max|plus|lite|mini|fe|neo|prime|power|edge|fold|flip|essential|club|encore|air|go|mk\d?)$/.test(w))) return 0;
  const missing = missingW.length;
  // With the model number matched (and the word before it checked above), one stray or
  // misspelt word in the ERP name ("OveEar") is allowed.
  // Without a model number the naming words are the model ("Aavante Bar Theme"): all of them.
  if (missing > ((modelMatched && distinctive.length >= 2) || distinctive.length >= 4 ? 1 : 0)) return 0;
  const words = all.filter(t => (!/\d/.test(t) || SPEC.test(t)) && !STOP.has(t) && t.length > 1);
  const hit = words.length ? words.filter(w => wordFound(w, candTokensAll, squashed)).length / words.length : 1;
  // Tie-break only: a listing full of words our name doesn't have is less likely to be it.
  const candWords = tokens(candidate).filter(t => !/\d/.test(t) && !STOP.has(t) && t.length > 1);
  const extra = candWords.length ? candWords.filter(w => !nameN.replace(/ /g, '').includes(w)).length / candWords.length : 0;
  return Math.max(0, 0.5 + 0.5 * hit - 0.15 * extra);
}

export function pickBest(name, brand, candidates, min = 0.55) {
  let best = null;
  for (const c of candidates) {
    const s = titleScore(name, brand, c.text);
    if (s >= min && (!best || s > best.score)) best = { ...c, score: s };
  }
  return best;
}

// ── Prices ─────────────────────────────────────────────────────────────────
export function toNumber(text) {
  const m = String(text ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

// ── Offers ─────────────────────────────────────────────────────────────────
const BANKS = [
  // Co-branded cards first, so "Flipkart Axis" isn't reported as plain Axis.
  ['Amazon Pay ICICI', /amazon pay icici/i], ['Flipkart Axis', /flipkart axis/i], ['Flipkart SBI', /flipkart sbi/i],
  ['Swiggy HDFC', /swiggy hdfc/i], ['Tata Neu SBI', /tata neu (sbi|state bank)/i], ['Tata Neu HDFC', /tata neu (hdfc|bank)/i], ['Tata Neu UPI', /tata neu upi/i], ['Airtel Axis', /airtel axis/i],
  ['HDFC Bank', /\bhdfc\b/i], ['ICICI Bank', /\bicici\b/i], ['SBI Card', /\b(sbi|state bank)\b/i], ['Axis Bank', /\baxis\b/i],
  ['Kotak', /\bkotak\b/i], ['IDFC FIRST Bank', /\bidfc\b/i], ['OneCard', /\bone ?card\b/i], ['Federal Bank', /\bfederal\b/i],
  ['RBL Bank', /\brbl\b/i], ['Bank of Baroda', /\b(bob ?card|bank of baroda|bob)\b/i], ['AU Bank', /\bau (small|bank)\b/i],
  ['Yes Bank', /\byes bank\b/i], ['IndusInd Bank', /\bindusind\b/i], ['American Express', /\b(amex|american express)\b/i],
  ['HSBC', /\bhsbc\b/i], ['Standard Chartered', /\bstandard chartered\b/i], ['DBS Bank', /\bdbs\b/i], ['Citi', /\bciti\b/i],
  ['Canara Bank', /\bcanara\b/i], ['PNB', /\b(pnb|punjab national)\b/i], ['Union Bank', /\bunion bank\b/i],
  ['IDBI Bank', /\bidbi\b/i], ['Indian Overseas Bank', /\b(indian overseas|iob)\b/i], ['Bandhan Bank', /\bbandhan\b/i],
  ['Bank of India', /\bbank of india\b/i], ['Central Bank', /\bcentral bank\b/i],
  ['Paytm', /\bpaytm\b/i],
  ['BHIM UPI', /\bbhim\b/i], ['Bajaj Finserv', /\bbajaj\b/i], ['Jio Finance', /\bjio ?finance\b/i],
  // Pay-later accounts last: an EMI line listing "HDFC Bank Debit Cards, Amazon Pay Later" is HDFC's.
  ['Flipkart Pay Later', /flipkart (pay later|finance)/i], ['Amazon Pay Later', /amazon pay later/i],
];
const bankOf = t => BANKS.find(([, re]) => re.test(t))?.[0] ?? null;
const OFFER_HINT = /(bank offer|cashback|instant discount|no cost emi|\bemi\b|credit card|debit card|neu ?coins?|\bupi\b.*(off|back|discount)|\b(off|discount)\b.*(card|bank)|(card|bank).*\b(off|discount)\b)/i;
const RUPEE = /(?:₹|\brs\.?(?=\s?\d)|\binr(?=\s?\d))\s?([\d,]+(?:\.\d+)?)/gi;

/** Picks out offer sentences from page text, joining a short line with its neighbours. */
export function offerBlocks(text) {
  const lines = String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  lines.forEach((l, i) => {
    if (l.length > 400 || !OFFER_HINT.test(l)) return;
    let block = l;
    // A card often splits "Bank Offer" / "Upto ₹1,500 off on HDFC…" over two or
    // three lines. A line that already names a bank and an amount stands alone,
    // so it never swallows the next card's heading ("Cashback").
    const complete = /\d/.test(l) && BANKS.some(([, re]) => re.test(l));
    if (!complete && lines[i + 1]) block += ' ' + lines[i + 1];
    if (!/\d/.test(block) && lines[i + 2]) block += ' ' + lines[i + 2];
    out.push(block.slice(0, 400));
  });
  return [...new Set(out)];
}

export function parseOffer(text) {
  const t = String(text).replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, ' ').trim();
  // "ICICI Bank Credit Card (Excluding Amazon Pay ICICI Card)" is ICICI's offer.
  const bank = BANKS.find(([, re]) => re.test(t.replace(/\((excluding|except|not (valid|applicable) on)[^)]*\)/gi, ' ')))?.[0] ?? null;
  const lower = t.toLowerCase();

  let offerType = 'other';
  if (/no cost emi/.test(lower)) offerType = 'no_cost_emi';
  else if (/instant (discount|savings?)/.test(lower) && !/neu ?coins?/.test(lower)) offerType = 'instant_discount';
  else if (/cashback|neu ?coins?|reward points|\d\s?% back\b|₹\s?[\d,]+ back\b/.test(lower)) offerType = 'cashback';
  else if (/exchange/.test(lower) && !bank) offerType = 'exchange';
  else if (/coupon/.test(lower) && !bank) offerType = 'coupon';
  else if (/(discount|\boff\b|save)/.test(lower)) offerType = 'instant_discount';

  const credit = /credit|\bcc\b/.test(lower), debit = /debit|\bdc\b/.test(lower);
  const cardType = credit && debit ? 'Credit & Debit' : credit ? 'Credit Card' : debit ? 'Debit Card' : /\bupi\b/.test(lower) ? 'UPI' : null;
  const notOnEmi = /not (applicable|valid|available) (on|for) emi/.test(lower);
  // "Non EMI" is not an EMI mention.
  const emi = /\bemi\b/.test(lower.replace(/non[- ]?emi/g, ' ')) && offerType !== 'no_cost_emi' && !notOnEmi;
  const nonEmi = notOnEmi || /(non[- ]?emi|full[- ]?swipe|one[- ]?time|without emi)/.test(lower);
  const mode = emi && nonEmi ? 'EMI & Full swipe' : nonEmi ? 'Full swipe' : emi ? (/(emi and non|emi & non|emi\/non)/.test(lower) ? 'EMI & Full swipe' : 'EMI') : null;

  const pcts = [...t.matchAll(/(\d+(?:\.\d+)?)\s?%/g)].map(m => Number(m[1]));
  // "5% back for Prime members, 3% for others": count what every customer gets.
  // "…10% on Infinity variant and 7% on Plus variant" (card tiers): count the lower one.
  const percent = !pcts.length ? null : ((/prime/i.test(t) || /variant|tier/i.test(t)) && pcts.length > 1 ? Math.min(...pcts) : pcts[0]);
  // Amounts "per month" are EMI instalments, never a saving.
  // "Get at ₹61,999 with ₹3,000 instant bank discount": the first is a price, not a saving.
  const rupees = [...t.matchAll(RUPEE)]
    .filter(m => !/^\s*(\/-)?\s*(\/\s?m(o|onth)?\b|per month|p\.?m\.?\b|x\s?\d+\s?m)/i.test(t.slice(m.index + m[0].length, m.index + m[0].length + 16)))
    .filter(m => !/(\bat|\bfrom|\bprice:?|\bbuy for|\bpay)\s*$/i.test(t.slice(Math.max(0, m.index - 20), m.index)))
    .map(m => ({ v: Number(m[1].replace(/,/g, '')), at: m.index }));
  const minM = t.match(/(?:\bmin(?:imum)?\.?(?:\s*(?:txn|transaction|purchase|order|cart))?(?:\s*(?:value|amount))?(?:\s*of)?|(?:orders?|purchases?|transactions?|txns?)\s*(?:value\s*)?(?:of|above|over|worth)|above)\s*:?\s*(?:₹|rs\.?|inr)?\s?([\d,]+)/i);
  const minTxn = minM ? Number(minM[1].replace(/,/g, '')) : null;
  // "up to ₹1,500"; NeuCoins / points caps are written without ₹ ("up to 250").
  const upTo = t.match(/(?:up\s?to|upto|\bmax(?:imum)?(?: discount| cashback)?(?: of)?)\s*(?:₹|\brs\.?|\binr)\s?([\d,]+)/i)
    || (/neu ?coins?|points/i.test(t) ? t.match(/(?:up\s?to|upto)\s+([\d,]+)(?![\d,]*\s*%)(?!\s*(?:months?|days?))/i) : null);
  let maxDiscount = upTo ? Number(upTo[1].replace(/,/g, '')) : null;

  let amount = null;
  const others = rupees.map(r => r.v).filter(v => v !== minTxn);
  if (percent === null) {
    // "Upto ₹3,000 discount on SBI cards" is the offer's ceiling across all
    // products, not what this product gets — keep it as a cap only, never as
    // the saving. A flat "₹2,000 off" (no "upto") is a real amount.
    if (maxDiscount) amount = null;
    else amount = others[0] ?? null;
  } else if (!maxDiscount && others.length) maxDiscount = others[0];

  // No-cost EMI is a facility, not a discount — unless it states the interest saved.
  if (offerType === 'no_cost_emi' && !/(saving|save)/i.test(t)) { amount = null; maxDiscount = null; }
  return {
    bank, cardType, offerType, mode, amount, percent, maxDiscount, minTxn,
    summary: t.replace(/\b(T&C|Know more|View plans?|Details)\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 250),
  };
}

/** The offer-looking lines of a page, as shown — kept with each result so offers can be checked. */
export function offerRawLines(text) {
  const seen = new Set();
  return String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l.length >= 8 && l.length <= 300 && /(offer|bank|card|cashback|discount|\bemi\b|\bupi\b|neu ?coin|% off|₹\s?[\d,]+ off|save ₹)/i.test(l) && !seen.has(l) && seen.add(l))
    .slice(0, 50).join('\n').slice(0, 6000);
}

export function isEmiRow(b) {
  const l = String(b).toLowerCase();
  if (/^pay ₹?\s?[\d,]+\s*•/.test(l)) return true;
  const saving = /(instant discount|cashback|\boff\b|save|saving|discount of|back on|neu ?coins?)/.test(l);
  if (saving) return false;
  return /(standard emi|emi starts?|emi from|₹\s?[\d,.]+\s*\/\s*\d+\s*m\b|\/\s*mo(nth)?\b|per month|effective price)/.test(l);
}

/** Text → structured offers, de-duplicated, only real bank/payment offers. */
export function extractOffers(text) {
  const seen = new Set(); const out = [];
  for (const b of offerBlocks(text)) {
    // An EMI plan row ("Standard EMI ₹4,427.22/3m", "₹949/month") or a tab label
    // ("Pay ₹5,399 • No Cost EMI Exchange offer") is not an offer.
    if (isEmiRow(b)) continue;
    const o = parseOffer(b);
    // "Incl. of ₹3000 instant bank discount", "10% off with select bank cards": a real
    // bank offer whose bank the page doesn't name.
    if (!o.bank && ['instant_discount', 'cashback'].includes(o.offerType) && /\bbank\b|credit cards?|debit cards?|\bcards\b/i.test(b) && (o.amount || o.percent)) o.bank = 'Bank offer';
    if (!o.bank && !['cashback', 'no_cost_emi'].includes(o.offerType)) continue;
    if (!o.amount && !o.percent && !o.maxDiscount && o.offerType !== 'no_cost_emi') continue;
    const key = [o.bank, o.offerType, o.amount, o.percent, o.maxDiscount, o.cardType].join('|');
    if (seen.has(key)) continue;
    seen.add(key); out.push(o);
  }
  return out.slice(0, 20);
}

// ── Search queries & URLs ─────────────────────────────────────────────────
const FLUFF = /\b(portable|bluetooth|wireless|wifi|wi-fi|speaker|speakers|party speaker|with|and|the|for|smartphone|mobile|phone|true|earbuds?)\b/gi;
/** Two queries: a cleaned full name, then just brand + model up to the model number. */
export function searchQueries(name, brand, variant) {
  const base = String(name).replace(/\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = base.replace(FLUFF, ' ').replace(/\s+/g, ' ').trim();
  const words = base.split(' ');
  const firstNum = words.findIndex(w => /\d/.test(w));
  const short = firstNum >= 0 ? words.slice(0, firstNum + 1).join(' ') : clean;
  const withBrand = q => (brand && !q.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${q}` : q);
  const qs = [withBrand([clean, variant].filter(Boolean).join(' ')), withBrand(short)];
  return [...new Set(qs.map(q => q.trim()).filter(Boolean))];
}

// Brand sites whose search isn't at /search?q=
const BRAND_SEARCH = {
  'samsung.com': q => `https://www.samsung.com/in/search/?searchvalue=${q}`,
  'apple.com': q => `https://www.apple.com/in/search/${q}?src=globalnav`,
  'oneplus.in': q => `https://www.oneplus.in/search?keyword=${q}`,
  'mi.com': q => `https://www.mi.com/in/search/${q}`,
  'boat-lifestyle.com': q => `https://www.boat-lifestyle.com/search?q=${q}`,
  'sony.co.in': q => `https://www.sony.co.in/search?query=${q}`,
  'shopatsc.com': q => `https://shopatsc.com/search?q=${q}`,
};

export function storeSearchUrl(store, query, officialSite) {
  const q = encodeURIComponent(query);
  switch (store) {
    case 'amazon': return `https://www.amazon.in/s?k=${q}`;
    case 'flipkart': return `https://www.flipkart.com/search?q=${q}`;
    case 'croma': return `https://www.croma.com/searchB?q=${q}%3Arelevance&text=${q}`;
    case 'reliance': return `https://www.reliancedigital.in/products?q=${q}`;
    case 'official': {
      if (!officialSite) return null;
      const f = BRAND_SEARCH[officialSite];
      return f ? f(q) : `https://${officialSite}/search?q=${q}`;
    }
  }
  return null;
}

// ── Web search engines as a fallback way to find product pages ─────────────
export const STORE_DOMAIN = { amazon: 'amazon.in', flipkart: 'flipkart.com', croma: 'croma.com', reliance: 'reliancedigital.in' };
/** Marketplaces are never a brand's "official site" (Amazon devices → amazon.in). */
export const MARKETPLACES = ['amazon.in', 'amazon.com', 'flipkart.com', 'croma.com', 'reliancedigital.in'];

/** Bing / DuckDuckGo wrap result links; return the real target URL. */
export function unwrapSearchLink(href) {
  try {
    const u = new URL(href, 'https://www.bing.com');
    if (/bing\.com$/.test(u.hostname) && u.pathname.startsWith('/ck/a')) {
      const v = u.searchParams.get('u');
      if (v && v.startsWith('a1')) return Buffer.from(v.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    }
    if (/duckduckgo\.com$/.test(u.hostname) && u.searchParams.get('uddg')) return decodeURIComponent(u.searchParams.get('uddg'));
    // Google: /url?q=<target>&… (older markup) — current markup links directly.
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === '/url') return u.searchParams.get('q') || u.searchParams.get('url') || href;
    // Yahoo: https://r.search.yahoo.com/_ylt=…/RU=<encoded url>/RK=2/RS=…
    const ru = u.pathname.match(/\/RU=([^/]+)\/RK=/);
    if (/yahoo\.com$/.test(u.hostname) && ru) return decodeURIComponent(ru[1]);
    return u.toString();
  } catch { return href; }
}
export function engineUrls(domain, query) {
  const q = encodeURIComponent(`site:${domain} ${query}`);
  return [
    `https://www.bing.com/search?q=${q}&setlang=en-IN&cc=IN`,
    `https://in.search.yahoo.com/search?p=${q}`,
    `https://search.brave.com/search?q=${q}&source=web`,
    `https://html.duckduckgo.com/html/?q=${q}&kl=in-en`,
  ];
}

// ── Brand sitemaps ─────────────────────────────────────────────────────────
/** <loc> URLs from a sitemap or sitemap index. */
export function sitemapLocs(xml) {
  return [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => m[1].replace(/&amp;/g, '&'));
}
/** Words in a product URL's slug, for matching against our product name. */
export function slugText(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname).replace(/\.(html?|aspx?)$/i, '').replace(/[\/_\-+.]+/g, ' ').trim();
  } catch { return ''; }
}
/** Child sitemaps likely to hold products (skip blogs, pages, images). */
export function productSitemaps(locs) {
  const xmls = locs.filter(l => /\.xml(\.gz)?(\?|$)/i.test(l) && !/\.gz/i.test(l));
  const prod = xmls.filter(l => /product/i.test(l));
  return (prod.length ? prod : xmls.filter(l => !/(blog|page|post|image|video|categor|collection|article|store-?locator)/i.test(l))).slice(0, 12);
}

// ── Google: one search finds the product on every store at once ───────────
export function googleUrl(query) {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=in&num=20&pws=0`;
}
/** Google's "unusual traffic" wall. */
export function isGoogleBlock(url, text) {
  return /google\.[a-z.]+\/sorry\//i.test(url) || /unusual traffic from your computer|not a robot/i.test(text || '');
}

// ── Amazon "Payment offers" panel ─────────────────────────────────────────
// Amazon works out the exact saving for this product ("Save ₹1,750 · SBI Credit
// Card") in the panel behind "See all offers & discounts". Those numbers are
// what a customer gets, unlike the "Upto ₹3,000" headline on the offer card.
export function parseAmazonPanel(text, mode, price) {
  const lines = String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^Save ₹\s?([\d,]+)(?:\.\d+)?( as cashback)?$/i);
    if (!m) continue;
    // The next line must name a payment method; tab headers ("EMI plans") and
    // hints ("Select card at checkout…") are skipped.
    const card = lines[i + 1];
    if (!card || !/(card|upi|bank|wallet|net ?banking|pay later)/i.test(card) || /select card|checkout|emi plans|full payment/i.test(card)) continue;
    const amount = Number(m[1].replace(/,/g, ''));
    const bank = BANKS.find(([, re]) => re.test(card))?.[0] ?? (/upi/i.test(card) ? 'UPI' : card.slice(0, 40));
    const low = card.toLowerCase();
    const cardType = /credit/.test(low) && /debit/.test(low) ? 'Credit & Debit' : /credit/.test(low) ? 'Credit Card' : /debit/.test(low) ? 'Debit Card' : /upi/.test(low) ? 'UPI' : null;
    out.push({ bank, cardType, offerType: m[2] ? 'cashback' : 'instant_discount', mode, amount, percent: null, maxDiscount: null, minTxn: null,
      summary: `Save ₹${amount.toLocaleString('en-IN')}${m[2] ? ' as cashback' : ''} with ${card}${mode === 'EMI' ? ' on EMI' : ''}` });
    // "Save ₹1,000 extra on orders above ₹39,990" under the same card
    for (const l of lines.slice(i + 2, i + 7)) {
      if (/^Save ₹\s?[\d,]+(?:\.\d+)?( as cashback)?$/i.test(l)) break;   // next card's block
      const x = l.match(/^Save ₹\s?([\d,]+) extra on orders above ₹\s?([\d,]+)/i);
      if (!x) continue;
      const minTxn = Number(x[2].replace(/,/g, ''));
      if (!price || price >= minTxn) {
        out.push({ bank, cardType, offerType: 'instant_discount', mode, amount: Number(x[1].replace(/,/g, '')), percent: null, maxDiscount: null, minTxn,
          summary: `Extra ₹${x[1]} with ${card} on orders above ₹${x[2]}` });
      }
      break;
    }
  }
  const seen = new Set();
  return out.filter(o => { const k = [o.bank, o.cardType, o.offerType, o.amount, o.mode].join('|'); return seen.has(k) ? false : seen.add(k); });
}

// ── Typo-tolerant word match ("Speakar" ~ "speaker", "Soundber" ~ "soundbar") ──
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export function wordFound(word, candTokens, squashed) {
  if (squashed.includes(word)) return true;
  const tol = word.length >= 7 ? 2 : word.length >= 5 ? 1 : 0;
  return tol > 0 && candTokens.some(t => editDistance(word, t) <= tol);
}

/** A category word, or a misspelling of one ("Speakar", "Soundber"). */
function isGenericWord(w) {
  if (STOP.has(w) || GENERIC.has(w) || Object.values(KINDS).some(re => re.test(w))) return true;
  if (w.length < 5) return false;
  const tol = w.length >= 7 ? 2 : 1;
  for (const g of [...STOP, ...GENERIC]) if (g.length >= 5 && editDistance(w, g) <= tol) return true;
  return false;
}

// ── Amazon offer cards on the product page (no click needed) ───────────────
// "Buy for ₹43,749 / SBI Credit Card / -₹3,250"            → full-swipe saving
// "No Cost EMI ₹3,583 x 12m / SBI Credit Card / -₹4,000"   → EMI saving
// "Buy for ₹34,999 + cashback / Amazon Pay ICICI Bank Credit Card / ₹1,049" → cashback
export function parseAmazonCards(text) {
  const lines = String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const buy = lines[i].match(/^(?:or\s+)?buy for ₹\s?[\d,]+(?:\.\d+)?(\s*\+\s*cashback)?/i);
    const emi = lines[i].match(/^no cost emi\b/i);
    if (!buy && !emi) continue;
    const block = lines.slice(i + 1, i + 5);
    const cardIdx = block.findIndex(l => /(card|upi|bank)/i.test(l) && !/^(buy for|no cost emi)/i.test(l));
    if (cardIdx < 0) continue;
    let card = block[cardIdx];
    let amt = card.match(/[-–]\s?₹\s?([\d,]+)\s*$/) || card.match(/₹\s?([\d,]+)\s*$/);
    if (amt) card = card.slice(0, amt.index).trim();
    else {
      const next = block[cardIdx + 1] || '';
      amt = next.match(/^[-–]?\s?₹\s?([\d,]+)(?:\.\d+)?$/);
    }
    if (!amt) continue;
    const amount = Number(amt[1].replace(/,/g, ''));
    const bank = BANKS.find(([, re]) => re.test(card))?.[0] ?? (/upi/i.test(card) ? 'UPI' : card.slice(0, 40));
    const low = card.toLowerCase();
    const cardType = /credit/.test(low) && /debit/.test(low) ? 'Credit & Debit' : /credit/.test(low) ? 'Credit Card' : /debit/.test(low) ? 'Debit Card' : /upi/.test(low) ? 'UPI' : null;
    const cashback = !!(buy && buy[1]);
    out.push({ bank, cardType, offerType: cashback ? 'cashback' : 'instant_discount', mode: emi ? 'EMI' : 'Full swipe',
      amount, percent: null, maxDiscount: null, minTxn: null,
      summary: `${cashback ? 'Cashback' : 'Save'} ₹${amount.toLocaleString('en-IN')} with ${card}${emi ? ' on No Cost EMI' : ''}` });
  }
  // Signed-out card layout: "Upto ₹509.00 cashback as Amazon Pay Balance when you pay with
  // Amazon Pay ICICI Bank Credit Cards" — Amazon works the figure out for this product.
  // ("Upto ₹3,000 discount on select Credit Cards" is the best of 50 offers, EMI ones
  // included, with no bank named — not usable on its own.)
  for (const l of lines) {
    if (/…$/.test(l)) continue;
    const m = l.match(/^up\s?to ₹\s?([\d,]+(?:\.\d+)?) cashback as amazon pay balance when you pay with (.+)$/i);
    if (!m) continue;
    const amount = Math.floor(Number(m[1].replace(/,/g, '')));
    const card = m[2];
    const bank = BANKS.find(([, re]) => re.test(card))?.[0] ?? null;
    const low = card.toLowerCase();
    out.push({ bank, cardType: /credit/.test(low) ? 'Credit Card' : /debit/.test(low) ? 'Debit Card' : null, offerType: 'cashback', mode: 'Full swipe',
      amount, percent: null, maxDiscount: null, minTxn: null, summary: `₹${amount.toLocaleString('en-IN')} cashback (Amazon Pay balance) with ${card}` });
  }
  // "Upto ₹474.97 discount on Axis Bank Credit Cards": one named bank — Amazon's figure
  // for this product. ("…on select Credit Cards" names none and is skipped.)
  for (const l of lines) {
    if (/…$/.test(l)) continue;
    const m = l.match(/^up\s?to ₹\s?([\d,]+(?:\.\d+)?) (?:instant )?discount on (.+?(credit|debit) cards?.*)$/i);
    if (!m || /\bselect\b|\bbanks\b|\band\b|,/i.test(m[2])) continue;
    const bank = bankOf(m[2]);
    if (!bank) continue;
    const amount = Math.floor(Number(m[1].replace(/,/g, '')));
    const low = m[2].toLowerCase();
    out.push({ bank, cardType: /credit/.test(low) && /debit/.test(low) ? 'Credit & Debit' : /credit/.test(low) ? 'Credit Card' : 'Debit Card', offerType: 'instant_discount',
      mode: /\bemi\b/.test(low) ? 'EMI' : null, amount, percent: null, maxDiscount: null, minTxn: null, summary: `Up to ₹${amount.toLocaleString('en-IN')} off with ${m[2]}` });
  }
  const seen = new Set();
  return out.filter(o => { const k = [o.bank, o.cardType, o.offerType, o.amount, o.mode].join('|'); return seen.has(k) ? false : seen.add(k); });
}

/**
 * Flipkart's offer box (2026): "Bank offers" followed by cards — "₹3,125 off" /
 * "Credit Card • Includes cashback", "₹2,000 off" / "Credit Card" / "Multiple Banks".
 * The amount is what this product gets; the bank is shown as a logo, so its name
 * comes from the card's picture (cards: "₹3,125 off | Credit Card • … | banks: HDFC Bank").
 */
export function parseFlipkartOffers(text, cards = []) {
  const out = [];
  // A card whose text is only the section's own words ("Bank offers • View EMI offers")
  // is the section heading picked up with the first amount, not a card.
  const bare = d => !String(d || '').replace(/\b(bank offers?|view emi offers|best value for you|apply|know more)\b|•/gi, '').trim();
  const add = (amount, desc, banks) => {
    const d = String(desc || '').toLowerCase().replace(/view emi offers/g, ' ');
    if (!amount || /exchange/.test(d)) return;
    const bankTxt = [banks, desc].filter(Boolean).join(' ');
    const bank = bankOf(bankTxt) ?? (/multiple banks/i.test(bankTxt) ? 'Multiple Banks' : bare(desc) && !banks ? 'Bank offer' : null);
    const cardType = /pay later/.test(d) ? 'Pay Later' : /credit/.test(d) && /debit/.test(d) ? 'Credit & Debit' : /credit/.test(d) ? 'Credit Card' : /debit/.test(d) ? 'Debit Card' : /upi/.test(d) ? 'UPI' : null;
    out.push({ bank, cardType, offerType: /cashback/.test(d) ? 'cashback' : 'instant_discount', mode: /\bemi\b/.test(d) ? 'EMI' : null,
      amount, percent: null, maxDiscount: null, minTxn: null,
      summary: `₹${amount.toLocaleString('en-IN')} off${cardType ? ` with ${cardType}` : ''}${bank ? ` (${bank})` : ''}${/cashback/.test(d) ? ' — includes cashback' : ''}` });
  };
  if (cards.length) {
    const parsed = cards.map(c => {
      const [head, desc, banks] = String(c).split(' | ');
      const m = (head || '').match(/^₹\s?([\d,]+) off$/i);
      return m && { amount: Number(m[1].replace(/,/g, '')), desc, banks: (banks || '').replace(/^banks:\s*/i, '').trim() };
    }).filter(Boolean);
    // Heading-only cards count only when no real card was read.
    const real = parsed.filter(p => p.banks || !bare(p.desc));
    for (const p of (real.length ? real : parsed.slice(0, 1))) add(p.amount, p.desc, p.banks);
  } else {
    const lines = String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const start = lines.findIndex(l => /^bank offers?$/i.test(l));
    if (start >= 0) {
      for (let i = start + 1; i < Math.min(lines.length, start + 30); i++) {
        if (/^(view emi offers|buy with emi|unlock|gift cards?|special price|exchange offer)/i.test(lines[i])) break;
        const m = lines[i].match(/^₹\s?([\d,]+) off$/i);
        if (!m) continue;
        const desc = lines[i + 1] && !/^₹/.test(lines[i + 1]) ? lines[i + 1] : '';
        const banks = lines[i + 2] && /bank|card/i.test(lines[i + 2]) && !/^₹/.test(lines[i + 2]) ? lines[i + 2] : '';
        add(Number(m[1].replace(/,/g, '')), desc, banks);
      }
    }
  }
  const seen = new Set();
  return out.filter(o => { const k = [o.amount, o.cardType, o.offerType, o.bank].join('|'); return seen.has(k) ? false : seen.add(k); });
}

/**
 * Reliance Digital's offers, from its own promotions API (the page asks
 * /ext/raven-api/promotions?article-id=…): bank_offers carry percent, cap and minimum
 * cart value; top_emi_offer_list carries flat instant discounts given on EMI.
 * pg_offer (catalogue "_custom_meta") is Reliance's own best figure for the product —
 * used when the promotions answer wasn't seen.
 */
export function relianceOffers(promo, pgOffer) {
  const out = [];
  const cardOf = pm => {
    const p = String(pm || '').toUpperCase();
    return /CC/.test(p) && /DC/.test(p) ? 'Credit & Debit' : /CC/.test(p) ? 'Credit Card' : /DC/.test(p) ? 'Debit Card' : /UPI/.test(p) ? 'UPI' : null;
  };
  for (const b of Array.isArray(promo?.bank_offers) ? promo.bank_offers : []) {
    const desc = String(b.offer_desc || '').replace(/\s+/g, ' ').trim();
    const codes = (b.bank_codes || []).filter(Boolean).join(' ');
    const pm = String(b.payment_method || '').toUpperCase();
    const bank = bankOf(`${codes} ${desc}`) ?? (pm === 'UPI' || /\bupi\b/i.test(desc) ? 'UPI' : codes || null);
    const emi = pm === 'EMI' || /\bemi\b/i.test(desc);
    const fixed = Number(b.fixed_offer_amount) || Number(b.bank_offer_discount) || null;
    out.push({
      bank, cardType: pm === 'EMI' ? (/debit/i.test(desc) ? 'Debit Card' : 'Credit Card') : cardOf(pm) ?? (/credit/i.test(desc) ? 'Credit Card' : /debit/i.test(desc) ? 'Debit Card' : null),
      offerType: /cashback/i.test(`${b.discount_type} ${desc}`) ? 'cashback' : 'instant_discount', mode: emi ? 'EMI' : 'Full swipe',
      amount: fixed, percent: fixed ? null : Number(b.offer_percentage) || null, maxDiscount: Number(b.offer_capping) || null, minTxn: Number(b.min_car_amount) || null,
      summary: [desc, b.offer_capping ? `up to ₹${Number(b.offer_capping).toLocaleString('en-IN')}` : '', b.min_car_amount ? `min ₹${Number(b.min_car_amount).toLocaleString('en-IN')}` : ''].filter(Boolean).join(' · '),
    });
  }
  const seen = new Set();
  for (const e of Array.isArray(promo?.top_emi_offer_list) ? promo.top_emi_offer_list : []) {
    const amt = Math.round(Number(e.offer_amount) || 0);
    if (amt <= 0) continue;
    const bank = bankOf(`${e.bank_code} ${e.bank_name}`) ?? e.bank_name ?? null;
    const key = `${bank}|${amt}|${e.emi_card_type}`;
    if (seen.has(key)) continue; seen.add(key);
    out.push({ bank, cardType: /dc/i.test(e.emi_card_type) ? 'Debit Card' : 'Credit Card', offerType: 'instant_discount', mode: 'EMI',
      amount: amt, percent: null, maxDiscount: null, minTxn: null,
      summary: `₹${amt.toLocaleString('en-IN')} instant discount on ${String(e.emi_type || 'EMI').replace(/_/g, ' ').toLowerCase()} with ${e.card_name || bank}` });
  }
  if (!out.length && pgOffer && Number(pgOffer.discount) > 0) {
    const t = String(pgOffer.bank || '');
    const amt = Math.round(Number(pgOffer.discount));
    out.push({ bank: bankOf(t) ?? (/upi/i.test(t) ? 'UPI' : t.replace(/\s*no cost emi\s*/i, '').trim() || null), cardType: null, offerType: 'instant_discount',
      mode: /\bemi\b/i.test(t) || pgOffer.subtitle ? 'EMI' : null, amount: amt, percent: null, maxDiscount: null, minTxn: null,
      summary: `₹${amt.toLocaleString('en-IN')} off with ${t} (Reliance's best offer)` });
  }
  return out;
}

// ── Reliability helpers ──────────────────────────────────────────────────────

/**
 * Why a search came up empty, and whether that is evidence the product is not
 * sold there. `why` is the running note scrapeStore builds up, e.g.
 * `google: no match; query "Moto G04": 12 links, best "…" (0.00);`.
 *
 * Everything that ends in no page used to be filed as "not_listed" — "this store
 * does not sell it" — and the ERP then left that store alone for days. But a
 * brand site whose sitemap would not load, or a store page that came back blank,
 * is not evidence of anything. A miss now counts as "not listed" only when a
 * page was really read and the product was not on it:
 *   • a store search page that showed three or more product links, none matching, or
 *   • a brand site's whole product list, with no match in it.
 * Anything else is "not_found" (could not look properly — tried again next cycle),
 * or "blocked" when the store said so.
 */
export function classifyMiss(why) {
  const w = String(why || '');
  const linkCounts = [...w.matchAll(/(\d+) links/g)].map(m => Number(m[1]));
  const sawResults = linkCounts.some(n => n >= 3);
  const readWholeSitemap = /sitemap: \d+ urls, no match/.test(w);
  if (sawResults || readWholeSitemap) return 'not_listed';
  if (/blocked/.test(w)) return 'blocked';
  return 'not_found';
}

/** A time limit for a run, so it can stop cleanly before the CI job is killed. 0 = no limit. */
export function makeBudget(minutes, now = Date.now) {
  const start = now();
  const limitMs = minutes > 0 ? minutes * 60_000 : Number.POSITIVE_INFINITY;
  return {
    expired: () => now() - start >= limitMs,
    elapsedMin: () => Math.round((now() - start) / 60_000),
  };
}

/**
 * Stops hammering a store that is blocking this run. After `threshold` blocked
 * results in a row the store is skipped for `coolMs`; then one attempt is let
 * through, and if that is blocked too the store is skipped again. A store that
 * answers normally (even "not found") resets the count. Errors say nothing
 * either way.
 */
export function makeBreaker({ threshold = 8, coolMs = 15 * 60_000, now = Date.now } = {}) {
  const state = new Map();
  const get = store => { let s = state.get(store); if (!s) state.set(store, s = { streak: 0, openUntil: 0 }); return s; };
  return {
    isOpen: store => now() < get(store).openUntil,
    record(store, status) {
      const s = get(store);
      if (status === 'blocked') {
        s.streak++;
        if (s.streak >= threshold) { s.openUntil = now() + coolMs; s.streak = threshold - 1; }
      } else if (['ok', 'suspect', 'not_listed', 'not_found'].includes(status)) {
        s.streak = 0;
      }
    },
  };
}

/**
 * Which saved debug files to delete on the showroom PC. Every failed page used to
 * leave a screenshot and the page's full HTML behind with nothing ever clearing
 * them, so the folder grew without limit on the PC (and each new file was scanned
 * by the antivirus). Files older than `maxAgeMs` go, and beyond that only the
 * newest `keep` are kept. `files` is [{ name, mtimeMs }].
 */
export function debugFilesToDelete(files, { maxAgeMs = 86_400_000, keep = 100, now = Date.now() } = {}) {
  const newestFirst = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return newestFirst.filter((f, i) => i >= keep || now - f.mtimeMs > maxAgeMs).map(f => f.name);
}

/**
 * RAM / storage a product name asks for: "6/128GB", "6GB 128GB", "8GB+256GB",
 * "(12 GB RAM, 256 GB)", "1TB". Returns { ram, rom } in GB (either may be null).
 */
export function wantedMemory(text) {
  const t = String(text || '').toLowerCase().replace(/(\d)\s*tb\b/g, (_, d) => `${d * 1024}gb`);
  let m = t.match(/\b(\d{1,2})\s*(?:gb)?\s*(?:ram)?\s*[/+,|&-]\s*(\d{2,4})\s*gb\b/);
  if (m && +m[1] <= 24 && +m[2] >= 16) return { ram: +m[1], rom: +m[2] };
  const all = [...t.matchAll(/\b(\d{1,4})\s*gb\b(\s*(?:ram|memory))?/g)].map(x => ({ n: +x[1], ram: !!x[2] }));
  if (!all.length) return { ram: null, rom: null };
  // Two figures without "RAM": the small one is RAM, the large one storage — in either
  // order ("8GB 128GB", Samsung's "128 GB｜8 GB").
  const small = all.filter(x => x.n <= 24), large = all.filter(x => x.n >= 32);
  const ram = all.find(x => x.ram)?.n ?? (small.length === 1 && large.length >= 1 ? small[0].n : null);
  const rom = all.filter(x => !x.ram && x.n >= 16).map(x => x.n).pop() ?? null;
  return { ram, rom };
}

/**
 * Does a variant-picker option ("6 GB, 128 GB", "8GB | 256GB", "256 GB") match what
 * we want? true = it is our variant, false = another one, null = can't tell.
 */
export function memoryOptionMatches(optionText, want) {
  if (!want || (want.ram == null && want.rom == null)) return null;
  const m = memMatch(optionText, want);
  if (m !== null) return m;
  // A RAM-only picker ("8 GB"): one small figure.
  const nums = [...String(optionText).toLowerCase().matchAll(/(\d{1,4})\s*gb/g)].map(x => +x[1]);
  if (nums.length === 1 && nums[0] <= 24 && want.ram != null) return nums[0] === want.ram;
  return null;
}

// ── Brand sites ─────────────────────────────────────────────────────────────
// How each brand's Indian store can be searched without a person. Found by probing
// the live sites (scraper/research): Shopify stores answer /search/suggest.json,
// Motorola runs VTEX (catalog API), the rest publish their Indian products in a
// sitemap or on a product-list page. `include` keeps only product pages of the
// Indian store; `exclude` drops specs / support / accessory pages.
export const BRAND_SITE_RULES = {
  'boat-lifestyle.com': { shopify: true },
  'shopatsc.com': { shopify: true },
  'gonoise.com': { shopify: true },
  'portronics.com': { shopify: true },
  'pebblecart.com': { shopify: true },
  'aiplusstore.com': { shopify: true },
  'infinixmobiles.in': { shopify: true },
  'fireboltt.com': { shopify: true },
  'zebronics.com': { shopify: true },
  'gizmore.in': { shopify: true },
  'motorola.in': { vtex: true },
  // Nothing's store is a Shopify headless site: its search and product data answer on
  // the shop's own Shopify address.
  'in.nothing.tech': { shopify: true, shopifyApi: 'https://nothingtech-in.myshopify.com', sitemaps: ['https://in.nothing.tech/sitemap/products/1.xml'], include: /\/products\/[a-z0-9-]+$/i,
    exclude: /(cable|charger|case|tips|adapter|strap|lanyard|-charging-case)$/i },
  'samsung.com': {
    sitemaps: ['https://www.samsung.com/in/im-sitemap.xml', 'https://www.samsung.com/in/vd-sitemap.xml', 'https://www.samsung.com/in/da-sitemap.xml', 'https://www.samsung.com/in/assorted-sitemap.xml'],
    include: /samsung\.com\/in\/(smartphones|tablets|watches|audio-sound|galaxy-buds|tvs|audio-video|monitors|computers)\/[a-z0-9-]+\/[a-z0-9-]+/i,
    exclude: /\/(mobile-accessories|explore|support|business|multistore|ai-products|offer|compare|reviews|specs|accessories)\b/i,
  },
  'mi.com': { lists: ['https://www.mi.com/in/product-list/'], include: /mi\.com\/in\/product\/[a-z0-9-]+\/?$/i },
  // realme sells on buy.realme.com/in/goods/<id>; the store page lists them (drawn by script).
  'realme.com': { renders: ['https://www.realme.com/in/store'], sitemaps: ['https://www.realme.com/sitemap-in.xml'],
    include: /buy\.realme\.com\/in\/goods\/\d+$|realme\.com\/in\/(realme|narzo|gt|c\d|p\d)[a-z0-9-]*$/i, exclude: /\/specs$/i },
  // OPPO's own store pages (/in/product/<name>.P.P<id>) carry the price; its search page lists them.
  'oppo.com': { searches: ['https://www.oppo.com/in/search/?q={q}'], include: /oppo\.com\/in\/product\/[a-z0-9-]+\.P\.P?\d+/i },
  'vivo.com': { sitemaps: ['https://www.vivo.com/in/sitemap.xml'], include: /vivo\.com\/in\/products\/[a-z0-9-]+$/i, exclude: /\/(param|360|compare)\b/i },
  'oneplus.in': { sitemaps: ['https://www.oneplus.in/sitemap.xml'], include: /oneplus\.in\/(oneplus-[a-z0-9-]+|product\/[a-z0-9-]+)$/i, exclude: /specs|terms|offer/i },
  'marshall.com': { sitemaps: ['https://www.marshall.com/sitemap_0_in.xml'], include: /marshall\.com\/in\/en\/product\//i, exclude: /cabinet|amp|pedal|head|combo|1959|1960/i },
  'hmd.com': { sitemaps: ['https://www.hmd.com/en_in/sitemap-dtc.xml'], include: /hmd\.com\/en_in\/(hmd|nokia)-[a-z0-9-]+$/i, exclude: /terms|contest|specs|support|-free-/i },
  'store.google.com': { sitemaps: ['https://store.google.com/sitemap/sitemap_in.xml'], include: /store\.google\.com\/in\/product\/[a-z0-9_]+/i, exclude: /_specs|case|band|charger|cable/i },
  'itel-india.com': { sitemaps: ['https://www.itel-india.com/sitemap.xml'], include: /itel-india\.com\/product\/[a-z0-9-]+$/i },
  'tecno-mobile.in': { sitemaps: ['https://www.tecno-mobile.in/sitemap.xml'], include: /tecno-mobile\.in\/phones\/product-detail\//i },
  'apple.com': { lists: ['https://www.apple.com/in/shop/buy-iphone', 'https://www.apple.com/in/shop/buy-airpods', 'https://www.apple.com/in/shop/buy-watch', 'https://www.apple.com/in/shop/buy-ipad'],
    include: /apple\.com\/in\/shop\/buy-(iphone|airpods|watch|ipad)\/[a-z0-9-]+$/i },
  'saregama.com': { sitemaps: ['https://www.saregama.com/sitemap/carvaan.xml'], include: /saregama\.com\/carvaan[a-z0-9.]*\/[a-z0-9.-]+/i, exclude: /gifting|all-products/i },
};
export function brandSiteRule(domain) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  return BRAND_SITE_RULES[d] || null;
}
/** Is this URL a product page of that brand's Indian store (by the site's own rules)? */
export function brandUrlOk(domain, href) {
  const r = brandSiteRule(domain);
  try {
    const u = new URL(href);
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    const d = String(domain).toLowerCase().replace(/^www\./, '');
    if (!(h === d || h.endsWith('.' + d))) return false;
    if (/\.(jpg|jpeg|png|webp|gif|pdf|xml|json|js|oembed|atom)(\?|$)/i.test(u.pathname)) return false;
    // Another country's store (us.gonoise.com, marshall.com/us/en, mi.com/hk) or a support page.
    const sub = h.slice(0, Math.max(0, h.length - d.length)).replace(/\.$/, '');
    if (sub && sub !== 'www' && !d.startsWith(sub + '.') && /^(us|uk|gb|au|ca|sg|hk|ae|eu|de|fr|my|id|ph|th|vn|bd|pk|np|lk|global|support|help|community|blog|investors?)$/.test(sub)) return false;
    if (/^\/(us|uk|gb|au|ca|sg|hk|ae|eu|de|fr|es|it|my|id|ph|th|vn|bd|pk|np|lk|global|int|en_int|en-us|en-gb)(\/|$|_)/i.test(u.pathname)) return false;
    if (/\/(support|help|faq|manuals?|downloads?|blog|news|press|careers?|terms|privacy)(\/|-|$)/i.test(u.pathname) && !/\/products?\//i.test(u.pathname)) return false;
    if (!r) return u.pathname.length > 3;
    const full = h + u.pathname.replace(/\/+$/, '');
    if (r.include && !r.include.test(href) && !r.include.test(full)) return false;
    if (r.exclude && (r.exclude.test(href) || r.exclude.test(u.pathname))) return false;
    return true;
  } catch { return false; }
}

/** RAM / storage in any of the ways stores write it — also Shopify's bare "8 | 256". */
export function memOf(text) {
  const m = wantedMemory(text);
  if (m.ram != null || m.rom != null) return m;
  const b = String(text || '').match(/(?:^|[^\d])(\d{1,2})\s*(?:gb)?\s*[|+/x]\s*(\d{2,4})(?!\d)/i);
  if (b && +b[1] <= 24 && +b[2] >= 32) return { ram: +b[1], rom: +b[2] };
  return m;
}
/** true = same RAM/storage, false = a different one, null = can't tell. */
export function memMatch(text, want) {
  if (!want || (want.ram == null && want.rom == null)) return null;
  const got = memOf(text);
  if (got.ram == null && got.rom == null) return null;
  if (want.ram != null && got.ram != null && got.ram !== want.ram) return false;
  if (want.rom != null && got.rom != null && got.rom !== want.rom) return false;
  return true;
}
const MEM_RE = /\(?\b\d{1,2}\s*(?:gb)?\s*(?:ram)?\s*[/+|]\s*\d{2,4}\s*(?:gb|tb)?\b\)?|\b\d{1,4}\s*(?:gb|tb)\b(\s*(?:ram|rom|storage))?/gi;
const stripMem = s => String(s || '').replace(MEM_RE, ' ').replace(/\(\s*[,/+]*\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
/**
 * Match score for a brand-site page (0 = not it). Brand sites have one page per
 * model with RAM / storage chosen on the page, and leave "5G" out of URLs — so the
 * model decides, memory only rules a page out when it names a different one.
 */
const ROMAN = { ii: '2', iii: '3', iv: '4', v: '5', vi: '6' };
const BRAND_ACCESSORY = /\b(cover|case|strap|band|charger|cable|adapter|adaptor|tips|protector|tempered|skin|pouch|stand|mount|holder|refill|replacement|ear ?tips|charging case|silicon|silicone)\b/i;
export function brandScore(name, brand, candText) {
  if (addsModelNumber(name, String(candText || '').replace(/^\s*\S+\s+/, ' '))) return 0;   // another model of the same line
  // "Phone (3a)", "Pixel (10a)": a model in brackets is the model, not an extra.
  name = String(name || '').replace(/\(([a-z0-9]{1,4})\)/gi, (m, x) => (/\d/.test(x) && !/gb|tb/i.test(x) ? ` ${x} ` : m));
  // "Willen II" on the site is "Willen 2" in the ERP.
  candText = String(candText || '').replace(/\b(ii|iii|iv|vi)\b/gi, m => ROMAN[m.toLowerCase()]);
  // A cover / strap / charger page is never the product itself.
  // (Only near the start: "…Speaker with … Detachable Strap" is still the speaker.)
  const head = candText.split(/\s+/).slice(0, 7).join(' ');
  if (BRAND_ACCESSORY.test(head) && !BRAND_ACCESSORY.test(name)) return 0;
  const want = memOf(name);
  if (memMatch(candText, want) === false) return 0;
  // Line words that make a different phone ("S25" vs "S25 Ultra", "G37" vs "G37 Power")
  // must be on both sides. (They are generic words for marketplaces, so checked here.)
  const VARIANT = /\b(pro|ultra|max|plus|lite|mini|fe|neo|prime|power|edge|fold|flip|turbo|slim|go)\b/gi;
  const VARIANT_ONE = /^(pro|ultra|max|plus|lite|mini|fe|neo|prime|power|edge|fold|flip|turbo|slim|go)$/;
  const nv = new Set((String(name).match(VARIANT) || []).map(x => x.toLowerCase()));
  const candClean = String(candText).replace(/\b(ultra|max|pro|power|slim)(?=[\s-]+(portable|bass|sound|audio|volume|battery|bank|button|backup|thin|compact|light)\b)/gi, ' ');
  const cv = new Set((candClean.match(VARIANT) || []).map(x => x.toLowerCase()));
  for (const v of nv) if (!cv.has(v)) return 0;
  // A line word the page adds right after our model number is another model: "S25" → "S25 Ultra".
  const nums = new Set((stripMem(name).toLowerCase().match(/[a-z0-9]*\d[a-z0-9]*/g) || []).filter(t => !/^[45]g$/.test(t)));
  // A model code the page leads with that our name doesn't have is another product:
  // "Aavante Bar 4100DA" is not "Aavante Bar Maven"; "ALT Buds (S)" is not "ALT Buds".
  const nameToks = new Set(String(name).toLowerCase().match(/[a-z0-9]+/g) || []);
  const lead = stripMem(candClean).toLowerCase().replace(/\b(in|en|products?|smartphones?|tablets?|audio|buy|p)\b/g, ' ').match(/[a-z0-9]+/g) || [];
  for (const t of lead.slice(0, 7)) {
    if (/\d{5,}/.test(t)) continue;   // a page id (OPPO ".P.P1110156"), not a model
    if (/^[b-hj-oq-z]$/.test(t) && !nameToks.has(t) && !lead.some(o => o.length > 1 && o.startsWith(t) && /\d/.test(o))) return 0;   // "ALT Buds S" is not "ALT Buds"
    if (/\d/.test(t) && t.length >= 3 && !/^[45]g$/.test(t) && !SPEC.test(t) && !nameToks.has(t) && ![...nameToks].some(n => n.length >= 3 && t.includes(n))) return 0;
  }
  const bracket = String(candText).match(/\(\s*([a-z0-9]{1,2})\s*\)/i);
  if (bracket && !nameToks.has(bracket[1].toLowerCase())) return 0;
  const ct = candClean.toLowerCase().match(/[a-z0-9]+/g) || [];
  for (let i = 0; i < ct.length; i++) {
    if (!nums.has(ct[i])) continue;
    const w = ct[i + 1];
    if (w && VARIANT_ONE.test(w) && !nv.has(w)) return 0;
  }
  const n5 = /\b5g\b/i.test(name), n4 = /\b4g\b/i.test(name);
  const c5 = /\b5g\b/i.test(candText), c4 = /\b4g\b/i.test(candText);
  if ((n5 && c4 && !c5) || (n4 && c5 && !c4)) return 0;
  const clean = s => stripMem(s).replace(/\b[45]g\b/gi, ' ');
  // No model number in our name ("Aavante Bar Maven"): then every naming word must be on
  // the page — "Aavante Bar Joy" is another product.
  if (!nums.size) {
    const brandN = String(brand || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const words = (clean(name).toLowerCase().match(/[a-z]+/g) || []).filter(w => w.length > 2 && w !== brandN && !isGenericWord(w));
    const ct2 = clean(candText).toLowerCase().match(/[a-z0-9]+/g) || [];
    const sq = ct2.join('');
    if (words.some(w => !wordFound(w, ct2, sq))) return 0;
  }
  const s = titleScore(clean(name), brand, clean(candText));
  return s ? Math.min(1, s + (memMatch(candText, want) === true ? 0.05 : 0)) : 0;
}
export function pickBrandPage(name, brand, cands, min = 0.55) {
  let best = null;
  for (const c of cands) {
    const s = brandScore(name, brand, c.text);
    if (s >= min && (!best || s > best.score || (s === best.score && c.text.length < best.text.length))) best = { ...c, score: s };
  }
  return best;
}

/**
 * Shopify product JSON (/products/<handle>.js) → the variant for our RAM / storage:
 * matching memory first, in stock before sold out, then the lowest price.
 * `variantId` (from a pasted ?variant= link) wins when given.
 */
export function shopifyPick(product, name, variantId = null) {
  const vs = Array.isArray(product?.variants) ? product.variants : [];
  if (!vs.length) return null;
  const want = memOf(name);
  let v = variantId ? vs.find(x => String(x.id) === String(variantId)) : null;
  if (!v) {
    const scored = vs.map(x => ({ x, m: memMatch([x.title, x.public_title, ...(x.options || [])].filter(Boolean).join(' / '), want) }))
      .filter(o => o.m !== false);
    if (!scored.length) return null;
    scored.sort((a, b) => (b.m === true) - (a.m === true) || (b.x.available === true) - (a.x.available === true) || a.x.price - b.x.price);
    v = scored[0].x;
  }
  const cents = n => (n == null ? null : Number(n) / 100);
  const price = cents(v.price);
  const mrp = cents(v.compare_at_price);
  return { variantId: v.id, title: [product.title, v.public_title || v.title].filter(Boolean).join(' — '), price, mrp: mrp && mrp > price ? mrp : null, inStock: !!v.available };
}

/** VTEX catalog search result → our product and SKU (RAM / storage) with its offer. */
export function vtexPick(products, name, brand, skuId = null, trust = false) {
  const want = memOf(name);
  let best = null;
  for (const p of Array.isArray(products) ? products : []) {
    const s = brandScore(name, brand, `${brand || ''} ${p.productName || ''}`);
    if (s >= 0.55 && (!best || s > best.s)) best = { p, s };
  }
  if (!best && trust && products?.length) best = { p: products[0], s: 1 };   // the admin's own link
  if (!best) return null;
  const items = best.p.items || [];
  const offer = it => it?.sellers?.find(x => x.sellerDefault)?.commertialOffer || it?.sellers?.[0]?.commertialOffer || {};
  let it = skuId ? items.find(x => String(x.itemId) === String(skuId)) : null;
  if (!it) {
    const scored = items.map(x => ({ x, m: memMatch(`${x.name || ''} ${x.nameComplete || ''}`, want), o: offer(x) })).filter(o => o.m !== false);
    if (!scored.length) return null;
    scored.sort((a, b) => (b.m === true) - (a.m === true) || (b.o.AvailableQuantity > 0) - (a.o.AvailableQuantity > 0) || (a.o.Price || 9e9) - (b.o.Price || 9e9));
    it = scored[0].x;
  }
  const o = offer(it);
  const price = Number(o.Price) || null;
  const mrp = Number(o.ListPrice) || null;
  return { url: `${best.p.link}?skuId=${it.itemId}`, title: it.nameComplete || it.name || best.p.productName, price, mrp: mrp && price && mrp > price ? mrp : null, inStock: (o.AvailableQuantity || 0) > 0 };
}

// ── New website listings ────────────────────────────────────────────────────
/** Full-size version of a store's product photo URL (pages show small thumbnails). */
export function upscaleImage(url, store) {
  let u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return '';
  if (u.startsWith('http://')) u = 'https://' + u.slice(7);
  // Showcase banners keep their wide shape; product photos are square.
  if (/rukminim\d*\.flixcart\.com\/image\/\d+\/\d+\/cms-rpd-img\//.test(u)) return u.replace(/\/image\/\d+\/\d+\//, '/image/1620/910/').replace(/\?.*$/, '?q=90');
  if (/rukminim\d*\.flixcart\.com\/image\/\d+\/\d+\//.test(u)) u = u.replace(/\/image\/\d+\/\d+\//, '/image/832/832/').replace(/\?.*$/, '?q=90');
  if (/m\.media-amazon\.com\/images\/I\//.test(u) || /images-amazon\.com\/images\/I\//.test(u)) u = u.replace(/\._[^/]*?_\.(jpe?g|png|webp)$/i, '._SL1500_.$1');
  // VTEX stores (Motorola): ".../arquivos/ids/162986-80-80/name.png" is an 80 px thumbnail; without the size it's the original.
  if (/\/arquivos\/ids\/\d+-\d+-\d+\//.test(u)) u = u.replace(/(\/arquivos\/ids\/\d+)-\d+-\d+\//, '$1/');
  return u;
}

/**
 * A whole listing from a VTEX store's catalogue (Motorola): every colour × RAM/storage
 * item with its own full-size photos, price, MRP and stock, and the brand's showcase
 * pictures from the product's marketing content — far better than the page's thumbnails.
 */
export function vtexListing(product) {
  if (!product || !Array.isArray(product.items)) return null;
  const offer = it => it?.sellers?.find(x => x.sellerDefault)?.commertialOffer || it?.sellers?.[0]?.commertialOffer || {};
  // "PANTONE Capulet Olive (Green)" → "Pantone Capulet Olive (Green)"
  const nice = c => String(c || '').replace(/\s+/g, ' ').trim().replace(/\b([A-Z]{3,})\b/g, w => w[0] + w.slice(1).toLowerCase());
  const variants = product.items.map(it => {
    const memText = `${[].concat(it.Storage || []).join(' ')} ${it.name || ''}`;
    const m = memText.match(/(\d+(?:\.\d+)?)\s*(?:GB)?\s*[\/+]\s*(\d+(?:\.\d+)?)\s*(GB|TB)/i);
    let ram = null, storage = null;
    if (m) { const a = Number(m[1]), b = Number(m[2]) * (/tb/i.test(m[3]) ? 1024 : 1); [ram, storage] = a > b ? [b, a] : [a, b]; }
    const o = offer(it);
    const price = Number(o.Price) || null, mrp = Number(o.ListPrice) || null;
    return {
      url: `${product.link}?skuId=${it.itemId}`, pid: String(it.itemId), colour: nice([].concat(it.Color || it.Colour || [])[0] || ''), ram, storage,
      price, mrp: mrp && price && mrp > price ? mrp : null, inStock: (o.AvailableQuantity || 0) > 0,
      images: (it.images || []).map(i => String(i.imageUrl || '').replace(/\?.*$/, '')).filter(Boolean),
      family: String(product.productName || '').trim(),
    };
  });
  // Showcase: pictures in the marketing blocks; the desktop copy of each (files ending "-d-"), never logos.
  const blob = JSON.stringify([product.PdpContent ?? null, product.description ?? '']);
  const urls = [...blob.matchAll(/https?:\/\/[^"'\\\s)]+?\.(?:png|jpe?g|webp)/gi)].map(x => x[0].replace(/^http:/, 'https:'));
  // (product photos "/arquivos/ids/…" belong to the gallery, not the showcase)
  const showcase = [...new Set(urls)].filter(u => !/\/arquivos\/ids\/|logo|icon|badge|-m-\.(png|jpe?g|webp)$|_m\.(png|jpe?g|webp)$|mobile/i.test(u));
  return { title: String(product.productTitle || product.productName || '').trim(), family: String(product.productName || '').trim(), variants, showcase };
}

/** Cleans what a store page gave for a listing: full-size, unique photos (max 8) and short highlight lines. */
export function tidyListing(raw, store, max = 8) {
  const seen = new Set();
  const images = [];
  for (const u of raw?.images || []) {
    const big = upscaleImage(u, store);
    if (!big || /sprite|icon|logo|placeholder|pixel|spacer|\.svg(\?|$)|\.gif(\?|$)|data:image/i.test(big)) continue;
    // Same picture from another server (rukminim1/2) or size counts once.
    const key = big.replace(/\?.*$/, '').replace(/^https:\/\/rukminim\d*\./, 'https://rukminim.').replace(/\/image\/\d+\/\d+\//, '/image/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); images.push(big);
    if (images.length >= max) break;
  }
  const highlights = [...new Set((raw?.highlights || []).map(h => String(h).replace(/\s+/g, ' ').trim()).filter(h => h.length >= 5 && h.length < 300 && /[a-z]/i.test(h)))].slice(0, 12);
  return { title: String(raw?.title || '').trim().slice(0, 300), images, highlights, description: String(raw?.description || '').replace(/\s+/g, ' ').trim().slice(0, 3000) };
}

/** "Ai+ Nova 2 5G (64 GB Storage, 4 GB RAM) Online at Best Price On Flipkart.com" → "Ai+ Nova 2 5G". */
export function familyTitle(t) {
  return String(t || '').replace(/\s+(online at best price|buy online|price in india).*$/i, '').replace(/\([^()]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

const gb = (n, unit) => (n == null ? null : Math.round(Number(n) * (/tb/i.test(unit || '') ? 1024 : /mb/i.test(unit || '') ? 1 / 1024 : 1) * 1000) / 1000);

/** RAM / storage / colour of one store variant page (Flipkart titles, headings and URLs). */
export function variantFromPage(raw, price, store) {
  const t = `${raw?.docTitle || ''} ${raw?.h1 || ''}`;
  let ram = null, storage = null, colour = '';
  let m = t.match(/(\d+(?:\.\d+)?)\s*(GB|TB|MB)\s*Storage\s*,\s*(\d+(?:\.\d+)?)\s*(GB|MB|TB)\s*RAM/i);
  if (m) { storage = gb(m[1], m[2]); ram = gb(m[3], m[4]); }
  if (ram == null && (m = t.match(/\((\d+(?:\.\d+)?)\s*(GB|MB)\s*RAM\)/i))) ram = gb(m[1], m[2]);
  // h1 "Ai+ Nova 2 5G (Black, 64 GB)": colour is the part without digits.
  const paren = String(raw?.h1 || '').match(/\(([^()]*)\)/);
  if (paren) {
    const parts = paren[1].split(',').map(x => x.trim());
    colour = parts.find(x => x && !/\d/.test(x)) || '';
    const st = parts.map(x => x.match(/^(\d+(?:\.\d+)?)\s*(GB|TB)$/i)).find(Boolean);
    if (storage == null && st) storage = gb(st[1], st[2]);
  }
  if (!colour) {
    // URL slug: /ai-nova-2-5g-black-64-gb/p/… → tokens after the model name, before the storage.
    try {
      const seg = new URL(raw.url).pathname.split('/').filter(Boolean)[0] || '';
      const fam = familyTitle(raw.docTitle || raw.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      let rest = seg.startsWith(fam + '-') ? seg.slice(fam.length + 1) : '';
      rest = rest.replace(/-?\d+(?:-\d+)?-(gb|tb)$/i, '');
      colour = rest.split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
    } catch { /* none */ }
  }
  const images = tidyListing({ images: raw?.images || [] }, store, 30).images;
  return { url: raw?.url || '', pid: raw?.pid || '', colour, ram, storage, price: price?.price ?? null, mrp: price?.mrp ?? null, inStock: price?.inStock ?? null, images };
}

/**
 * Flipkart's page API answer for one product asked with a delivery pincode → what a customer there
 * gets: { price, mrp, buyable }. Null when it isn't an answer for that pincode or has no single price
 * (never guess: an unconfirmed price must not reach the website).
 */
export function parseFlipkartPin(text, pin) {
  const t = String(text || '');
  if (!pin || !t.includes(String(pin))) return null;
  const blocks = t.match(/"ppd":\{[^{}]*\}/g) || [];
  if (blocks.length !== 1) return null;   // the page's own product carries exactly one
  const n = k => { const m = blocks[0].match(new RegExp(`"${k}":([\\d.]+)`)); return m ? Number(m[1]) : null; };
  const price = n('fsp');
  if (!price || price < 1) return null;
  const buttons = [...new Set((t.match(/"primaryProductPrice":\d+/g) || []).map(x => Number(x.split(':')[1])))];
  // The buy buttons must agree with the price block.
  if (buttons.length && !buttons.includes(Math.round(price))) return null;
  const nonBuyable = (t.match(/"nonBuyable":(true|false)/) || [])[1];
  const stock = (t.match(/"availabilityStatus":"([A-Z_]+)"/) || [])[1];
  if (nonBuyable === undefined && !stock) return null;
  return { price, mrp: n('mrp'), buyable: nonBuyable !== 'true' && stock !== 'OUT_OF_STOCK' };
}

/** Flipkart's URL name for a model: "Ai+ Nova 2 5G" → "ai-nova-2-5g". */
export function flipkartSlug(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * realme: the price a buyer pays right now for one SKU. A running "Limited Offer"
 * (actLimitOfferConfig with actStatus 1 inside its start/end time) replaces the regular
 * price; exchange offers need an old phone and are left out. stockStatus "0" = sold out.
 */
export function realmeLive(sku, status) {
  let livePrice = Number(status?.nowPrice || sku.price);
  let limited = false;
  let cfg = status?.actLimitOfferConfig;
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = null; } }
  const now = Number(status?.serverNowTime) || Date.now();
  const act = Number(cfg?.actPrice);
  if (cfg && Number(cfg.actStatus) === 1 && act > 0 && act < livePrice
      && (!cfg.startTime || now >= Number(cfg.startTime)) && (!cfg.endTime || now <= Number(cfg.endTime))) {
    livePrice = act; limited = true;
  }
  const inStock = status?.stockStatus == null ? null : String(status.stockStatus) !== '0';
  return { livePrice, limited, inStock };
}
