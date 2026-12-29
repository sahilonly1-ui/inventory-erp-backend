// Reads the text of a bank's own "Amazon offer" page into structured offers. Pure functions (tested in
// bankOffers.test.mjs); banks.mjs opens the pages. Money depends on these, so the rule is: an offer goes
// live by itself only when the page states everything (who, how much, up to what, till when). Anything
// missing or special gives `ask` with the reason, and the ERP waits for the admin's OK.
import { parseOffer } from './lib.mjs';

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const iso = (y, m, d) => { const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; const t = new Date(s + 'T00:00:00Z'); return !Number.isNaN(+t) && t.toISOString().slice(0, 10) === s ? s : null; };
const year = y => (String(y).length === 2 ? 2000 + Number(y) : Number(y));
/** Every date in a text, in order: "31st December 2026", "December 31, 2026", "31 Dec’26", "31-12-2026". */
export function dates(text) {
  const out = [];
  const re = /(\d{1,2})(?:st|nd|rd|th)?[\s-]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?[\s,’'‘-]*(\d{4}|\d{2})\b|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})|\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/gi;
  for (const m of String(text).matchAll(re)) {
    const d = m[1] ? iso(year(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, Number(m[1]))
      : m[4] ? iso(Number(m[6]), MONTHS.indexOf(m[4].toLowerCase()) + 1, Number(m[5])) : iso(Number(m[9]), Number(m[8]), Number(m[7]));
    if (d) out.push(d);
  }
  return out;
}
const num = s => Number(String(s).replace(/,/g, ''));
const flat = t => String(t || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
const inr = n => '₹' + n.toLocaleString('en-IN');
/** The last day, from the words that announce it. */
function lastDay(t) {
  const m = t.match(/(?:valid\s*(?:till|until|upto|up to)|offer ends|expires on|expiry date|valid through)\s*:?\s*([^\n]{0,40}(?:\n[^\n]{0,30})?)/i);
  return m ? dates(m[1])[0] ?? null : null;
}
const words = o => [o.percent ? `${o.percent}%` : o.amount ? inr(o.amount) : '', 'instant discount', o.maxDiscount ? `up to ${inr(o.maxDiscount)}` : '', `on ${o.bank.replace(/ Card$/, '')} ${o.cardType ?? ''}${o.mode ? ' ' + o.mode : ''}`.trim(),
  o.minTxn ? `min order ${inr(o.minTxn)}` : '', o.tiers?.length ? 'extra ' + o.tiers.map(x => `${inr(x.off)} from ${inr(x.min)}`).join(', ') : ''].filter(Boolean).join(' · ');
const done = (o, bank, url, ask = []) => {
  const x = { bank, cardType: 'Credit Card', offerType: 'instant_discount', mode: null, amount: null, percent: null, maxDiscount: null, minTxn: null, tiers: [], startsOn: null, endsOn: null, ...o, url };
  if (!x.endsOn) return null;
  if (x.percent && !x.maxDiscount) ask.push('the page does not say the most it gives');
  return { ...x, summary: words(x), ask: ask.length ? ask.join('; ') : null };
};

/** "10% instant discount up to ₹1,250 on Axis Bank credit card EMI transactions on Amazon." */
export function axis(text, url) {
  const t = flat(text);
  const line = t.split('\n').find(l => /\d+(\.\d+)?%.*on axis bank .*amazon/i.test(l));
  if (!line) return [];
  const o = parseOffer(line), all = t.split('\n').filter(l => /\d+(\.\d+)?%.*on axis bank .*amazon/i.test(l));
  const ask = [];
  if (all.length > 1) ask.push('more than one offer on the page');
  if (/up\s?to\s+\d+(\.\d+)?\s?%/i.test(line)) ask.push('"up to" a percentage: it differs by product');
  return [done({ cardType: o.cardType ?? 'Credit Card', mode: o.mode, percent: o.percent, amount: o.amount, maxDiscount: o.maxDiscount, minTxn: o.minTxn, endsOn: lastDay(t) }, 'Axis Bank', url, ask)].filter(Boolean);
}

/** SBI Card: a base offer in a table, and extra money above certain amounts. */
export function sbi(text, url) {
  const t = flat(text);
  const pct = t.match(/(\d+(?:\.\d+)?)% Instant Discount at Amazon/i);
  const rows = [...t.matchAll(/(?:All other categories|All categories|Mobiles[^\n]{0,80})\n(?:Rs\.?\s*)?([\d,]+)\n(?:Rs\.?\s*)?([\d,]+)/gi)];
  const range = t.match(/(\d{1,2}[^\n]{0,14}\d{2,4})\s*[-–]\s*(\d{1,2}[^\n]{0,14}\d{2,4})/);
  const ends = [...t.matchAll(/(\d{1,2}[^\n]{0,14}\d{2,4})\s*[-–]\s*(\d{1,2}[^\n]{0,14}\d{2,4})/g)].map(m => dates(m[2])[0]).filter(Boolean).sort();
  if (!pct || !rows.length || !ends.length) return [];
  const tiers = [...t.matchAll(/Additional Instant Discount of Rs\.? ?([\d,]+) on a single transaction worth Rs\.? ?([\d,]+)/gi)].map(m => ({ off: num(m[1]), min: num(m[2]) }));
  const ask = [];
  const emi = /applicable only on EMI|only on EMI transactions/i.test(t);
  if (!emi && /\bEMI\b/i.test(t.replace(/non[- ]?emi/gi, ''))) ask.push('EMI and full payment have different limits on the page: check them');
  if (rows.length > 1 || new Set(ends).size > 1) ask.push('more than one period or category row on the page');
  const start = range ? dates(range[1])[0] : null;
  return [done({ mode: emi ? 'EMI' : null, percent: Number(pct[1]), minTxn: num(rows[0][1]), maxDiscount: num(rows[0][2]), tiers, startsOn: start, endsOn: ends[ends.length - 1] }, 'SBI Card', url, ask)].filter(Boolean);
}

/** A bank that gives a headline and a last day, and not always all conditions. */
export function headline(bank) {
  return (text, url) => {
    const t = flat(text), L = t.split('\n');
    const line = L.find(l => /(\d+(\.\d+)?\s?%|₹\s?\d|\brs\.? ?\d|\binr ?\d)/i.test(l) && /discount|cashback|\boff\b/i.test(l));
    if (!line) return [];
    const o = parseOffer(line);
    const min = t.match(/transaction of (?:₹|Rs\.?|INR) ?([\d,]+) or above/i);
    const ask = [];
    if (/up\s?to\s+\d+(\.\d+)?\s?%/i.test(line)) ask.push('"up to" a percentage: it differs by product');
    const period = t.match(/Validity\s*[-:]?\s*([^\n]+?)\s+to\s+([^\n]+)/i);
    return [done({ cardType: o.cardType ?? 'Credit Card', offerType: o.offerType === 'cashback' ? 'cashback' : 'instant_discount', mode: o.mode, percent: o.percent, amount: o.amount, maxDiscount: o.maxDiscount,
      minTxn: o.minTxn ?? (min ? num(min[1]) : null), startsOn: period ? dates(period[1])[0] ?? null : null, endsOn: (period && dates(period[2])[0]) || lastDay(t) }, bank, url, ask)].filter(Boolean);
  };
}

/** HSBC lists all brands on one page: "Amazon" / the offer / "Offer valid until …". Which HSBC card is only in its PDF. */
export function hsbc(text, url) {
  const L = flat(text).split('\n');
  const out = [];
  L.forEach((l, i) => {
    if (l.trim() !== 'Amazon') return;
    const line = L.slice(i + 1, i + 3).find(x => /% off|discount|cashback/i.test(x));
    if (!line) return;
    const o = parseOffer(line), spend = line.match(/spend (?:INR|₹|Rs\.?) ?([\d,]+)/i);
    out.push(done({ percent: o.percent, amount: o.percent ? null : o.amount, maxDiscount: o.maxDiscount, minTxn: spend ? num(spend[1]) : o.minTxn, endsOn: lastDay(L.slice(i + 1, i + 8).join('\n')) },
      'HSBC', url, ['HSBC often gives this only on certain cards (for example the Taj card)']));
  });
  return out.filter(Boolean);
}

/** SaveMoneyIndia lists what a sale page on Amazon shows: "• Axis Credit Cards EMI – 10% off upto Rs. 1250 on Rs. 4990+".
 *  Always asks: it is not the bank itself, and gives no last day (kept while the post is new). */
export function deals(text, url, { title, till }) {
  const by = new Map();
  for (const raw of flat(text).split('\n')) {
    const l = raw.replace(/[–—]/g, '-');
    const m = l.match(/^•\s*(.+?)\s+(Credit|Debit) Cards?( EMI)?\s*-\s*(?:(\d+) Months\+\s*-\s*)?(.+)$/i);
    if (!m) continue;
    const [, name, kind, emi, months, rest] = m;
    const key = [name, kind, emi ? 'EMI' : ''].join('|').toLowerCase();
    // Longer EMIs give a little more: the shortest is what most customers get.
    if (by.has(key) && by.get(key).months !== (months ?? null)) continue;
    const o = by.get(key) ?? { months: months ?? null, name, kind, emi: !!emi, tiers: [], percent: null, maxDiscount: null, minTxn: null };
    const p = rest.match(/([\d.]+)% off(?: upto Rs\. ?([\d,]+))?(?: on Rs\. ?([\d,]+)\+)?/i);
    if (p) { o.percent = Number(p[1]); o.maxDiscount = p[2] ? num(p[2]) : null; o.minTxn = p[3] ? num(p[3]) : null; }
    else o.tiers.push(...[...rest.matchAll(/Rs\. ?([\d,]+) off on Rs\. ?([\d,]+)\+/gi)].map(x => ({ off: num(x[1]), min: num(x[2]) })));
    if (o.percent || o.tiers.length) by.set(key, o);
  }
  return [...by.values()].map(o => {
    const known = parseOffer(`10% off on ${/bank|card/i.test(o.name) ? o.name : o.name + ' Bank'} Credit Card`).bank;
    const bank = known ?? (/bank|mastercard|rupay|visa/i.test(o.name) ? o.name : `${o.name} Bank`);
    const some = bank === 'HSBC' ? '; HSBC often gives this only on certain cards' : '';
    const x = done({ cardType: `${/credit/i.test(o.kind) ? 'Credit' : 'Debit'} Card`, mode: o.emi ? 'EMI' : null, percent: o.percent, maxDiscount: o.maxDiscount, minTxn: o.minTxn, tiers: o.tiers, endsOn: till }, bank, url,
      [`from SaveMoneyIndia ("${title}"), not from the bank${o.months ? `; for EMIs of ${o.months} months or more` : ''}${some}`]);
    // `third`: nothing is missing, only the bank itself has not said it (the admin can choose to trust these).
    return x && { ...x, third: !some && !(o.percent && !o.maxDiscount) };
  }).filter(Boolean);
}

/** A bank's page that leaves something out, and the same offer in the deals list with it: two sources that
 *  agree on bank, card, payment and percentage make one complete offer, with the bank's own last day. */
export function complete(offers, listed) {
  return offers.map(o => {
    if (!o.ask || o.bank === 'HSBC' || !o.percent || o.maxDiscount) return o;
    const m = listed.find(l => l.bank === o.bank && l.cardType === o.cardType && l.mode === o.mode && l.percent === o.percent && l.maxDiscount && (!o.minTxn || l.minTxn === o.minTxn));
    if (!m) return o;
    const x = { ...o, maxDiscount: m.maxDiscount, minTxn: o.minTxn ?? m.minTxn, tiers: m.tiers, ask: null };
    return { ...x, summary: words(x) };
  });
}
