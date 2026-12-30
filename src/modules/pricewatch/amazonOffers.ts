/**
 * Bank and card offers for Amazon prices.
 *
 * Coupons and deals come with the price from Amazon's API (amazon/prices.service.ts). Bank offers are
 * in none of Amazon's APIs, so the admin can add one here with its last day. Reading them from the
 * banks' own websites (scraper/banks.mjs → ingest) is built but OFF: the owner does not want to depend
 * on other websites. One switch (`sites`) turns it on; off, nothing that came from a website is used.
 * Only full-payment offers count: EMI-only ones are refused everywhere.
 */
import { randomUUID } from 'crypto';
import { pathToFileURL } from 'url';
import { join } from 'path';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { BadRequestError, NotFoundError } from '../../common/errors';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

export interface BankOffer {
  id: string; bank: string | null; cardType: string | null; offerType: string; mode: string | null;
  amount: number | null; percent: number | null; maxDiscount: number | null; minTxn: number | null; summary: string;
  /** Where it holds: one Market Prices entry, else these brands and/or categories (empty = all). */
  itemId: string | null; itemName?: string | null; brands: string[]; categories: string[];
  startsOn: string | null; endsOn: string;
  /** Extra money from certain amounts on (only the highest one reached counts). */
  tiers: { min: number; off: number }[];
  status: 'on' | 'wait' | 'no'; ask: string | null; source: string | null; sourceUrl: string | null;
}
const TYPES = ['instant_discount', 'cashback', 'no_cost_emi', 'coupon'];
const num = (v: unknown) => { const n = Number(String(v ?? '').replace(/[₹,\s]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) && !Number.isNaN(Date.parse(String(v))) ? String(v) : null);
/** Today in the showroom, YYYY-MM-DD. */
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const COLS = `o.id, o.bank, o."cardType", o."offerType", o.mode, o.amount::float AS amount, o.percent::float AS percent, o."maxDiscount"::float AS "maxDiscount", o."minTxn"::float AS "minTxn", o.summary,
  o."itemId", o.brands, o.categories, to_char(o."startsOn",'YYYY-MM-DD') AS "startsOn", to_char(o."endsOn",'YYYY-MM-DD') AS "endsOn",
  o.tiers, o.status, o.ask, o.source, o."sourceUrl"`;

const SITES = 'bankOfferSites';
/** Are offers from other websites used? Off unless the admin turns it on. */
export const sites = async () => (await q<{ value: any }>(`SELECT value FROM price_watch_settings WHERE key=$1`, SITES))[0]?.value === true;
export async function setSites(on: boolean) {
  await x(`INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES($1,$2::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=now()`, SITES, JSON.stringify(on));
  return { on };
}
/** Offers in play: the admin's own, websites' only when switched on, never EMI-only. */
const USED = `(o.source IS NULL OR EXISTS (SELECT 1 FROM price_watch_settings s WHERE s.key='${SITES}' AND s.value='true'::jsonb)) AND upper(COALESCE(o.mode,''))<>'EMI' AND o."offerType"<>'no_cost_emi'`;

/** All that have not ended (and the admin's own that ended in the last 30 days, to be renewed). */
export const list = () => q<BankOffer>(`SELECT ${COLS}, i.name AS "itemName" FROM amazon_bank_offers o LEFT JOIN price_watch_items i ON i.id=o."itemId"
  WHERE ${USED} AND o.status<>'no' AND (o."endsOn" >= $1::date OR (o.source IS NULL AND o."endsOn" >= $1::date - 30)) ORDER BY o."endsOn" DESC, o.bank`, today());
/** Only those that hold today. */
export const current = () => q<BankOffer>(`SELECT ${COLS} FROM amazon_bank_offers o WHERE ${USED} AND o.status='on' AND o."endsOn" >= $1::date AND (o."startsOn" IS NULL OR o."startsOn" <= $1::date)`, today());

/** The offers that hold for one entry. */
export function offersFor(all: BankOffer[], item: { id: string; brand?: string | null; category?: string | null }): BankOffer[] {
  const has = (l: string[], v?: string | null) => !l?.length || l.some(a => a.trim().toLowerCase() === String(v ?? '').trim().toLowerCase());
  return all.filter(o => (o.itemId ? o.itemId === item.id : has(o.brands, item.brand) && has(o.categories, item.category)));
}

const isEmi = (o: any) => o?.offerType === 'no_cost_emi' || /^emi$/i.test(String(o?.mode ?? '').trim());
// The scraper's own offer reader (an ES module), so pasted text is understood as page text was.
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
export async function read(text: string) {
  const t = String(text ?? '').slice(0, 20_000);
  if (!t.trim()) throw new BadRequestError('Paste the offer text first');
  const lib = await load(pathToFileURL(join(process.cwd(), 'scraper', 'lib.mjs')).href);
  return (lib.extractOffers(t) as Partial<BankOffer>[]).filter(o => !isEmi(o));
}

const tiersOf = (v: unknown) => (Array.isArray(v) ? v : []).map((t: any) => ({ min: num(t?.min) ?? 0, off: num(t?.off) ?? 0 })).filter(t => t.min && t.off).sort((a, b) => a.min - b.min).slice(0, 12);
/** Checks and cleans one offer, whoever it comes from. */
function tidy(b: any) {
  const o = {
    bank: String(b?.bank ?? '').trim().slice(0, 60), cardType: b?.cardType ? String(b.cardType).slice(0, 40) : null,
    offerType: TYPES.includes(b?.offerType) ? b.offerType : 'instant_discount', mode: b?.mode ? String(b.mode).slice(0, 40) : null,
    amount: num(b?.amount), percent: num(b?.percent), maxDiscount: num(b?.maxDiscount), minTxn: num(b?.minTxn),
    summary: String(b?.summary ?? '').trim().slice(0, 300), itemId: b?.itemId ? String(b.itemId) : null,
    brands: (Array.isArray(b?.brands) ? b.brands : []).map((v: any) => String(v).trim()).filter(Boolean).slice(0, 60),
    categories: (Array.isArray(b?.categories) ? b.categories : []).map((v: any) => String(v).trim()).filter(Boolean).slice(0, 60),
    startsOn: day(b?.startsOn), endsOn: day(b?.endsOn), tiers: tiersOf(b?.tiers),
  };
  if (isEmi(o)) throw new BadRequestError('Only full-payment offers are used, not EMI ones');
  if (!o.bank) throw new BadRequestError('Which bank or card is the offer for?');
  if (!o.endsOn) throw new BadRequestError('Set the last day of the offer, so that it stops by itself');
  if (o.startsOn && o.startsOn > o.endsOn) throw new BadRequestError('The offer ends before it starts');
  if (o.offerType !== 'no_cost_emi' && !o.amount && !o.percent && !o.tiers.length) throw new BadRequestError('Set the discount: an amount in ₹ or a percentage');
  if (o.percent && o.percent > 50) throw new BadRequestError('More than 50% off is not a bank offer — check the percentage');
  if (!o.summary) o.summary = [o.percent ? `${o.percent}%` : o.amount ? `₹${o.amount.toLocaleString('en-IN')}` : 'No Cost EMI', o.offerType === 'cashback' ? 'cashback' : o.offerType === 'no_cost_emi' ? '' : 'off', 'on', o.bank, o.cardType ?? '',
    o.maxDiscount ? `up to ₹${o.maxDiscount.toLocaleString('en-IN')}` : '', o.minTxn ? `min order ₹${o.minTxn.toLocaleString('en-IN')}` : '',
    o.tiers.length ? 'extra ' + o.tiers.map(t => `₹${t.off.toLocaleString('en-IN')} from ₹${t.min.toLocaleString('en-IN')}`).join(', ') : ''].filter(Boolean).join(' ');
  return o;
}
const values = (o: ReturnType<typeof tidy>) => [o.bank, o.cardType, o.offerType, o.mode, o.amount, o.percent, o.maxDiscount, o.minTxn, o.summary, o.itemId, o.brands, o.categories, o.startsOn, o.endsOn, JSON.stringify(o.tiers)];
const INSERT = `INSERT INTO amazon_bank_offers (bank,"cardType","offerType",mode,amount,percent,"maxDiscount","minTxn",summary,"itemId",brands,categories,"startsOn","endsOn",tiers,id`;
const VALUES = `VALUES ($1,$2,$3,$4,$5::numeric,$6::numeric,$7::numeric,$8::numeric,$9,$10,$11::text[],$12::text[],$13::date,$14::date,$15::jsonb,$16`;

/** Adds one, or changes the one with this id (a changed one is in use from then on, with the admin's terms). */
export async function save(b: any, userId: string | null, id?: string) {
  const o = tidy(b);
  if (o.itemId && !(await q(`SELECT 1 AS y FROM price_watch_items WHERE id=$1`, o.itemId)).length) throw new NotFoundError('That product is not on Market Prices');
  if (id) {
    const n = await x(`UPDATE amazon_bank_offers SET bank=$1,"cardType"=$2,"offerType"=$3,mode=$4,amount=$5::numeric,percent=$6::numeric,"maxDiscount"=$7::numeric,"minTxn"=$8::numeric,summary=$9,"itemId"=$10,brands=$11::text[],categories=$12::text[],"startsOn"=$13::date,"endsOn"=$14::date,tiers=$15::jsonb,status='on',ask=NULL,"updatedAt"=now() WHERE id=$16`, ...values(o), id);
    if (!Number(n)) throw new NotFoundError('Offer not found');
    return { id };
  }
  const newId = randomUUID();
  await x(`${INSERT},"createdBy") ${VALUES},$17)`, ...values(o), newId, userId);
  return { id: newId };
}
/** The admin's answer to an offer read from a website: use it, or never this one. */
export async function answer(id: string, use: boolean) {
  const n = await x(`UPDATE amazon_bank_offers SET status=$2, ask=NULL, "updatedAt"=now() WHERE id=$1`, id, use ? 'on' : 'no');
  if (!Number(n)) throw new NotFoundError('Offer not found');
  return { ok: true };
}
/** Deleting one that was read from a website means "not this one": otherwise the next reading brings it back. */
export async function remove(id: string) {
  await x(`UPDATE amazon_bank_offers SET status='no' WHERE id=$1 AND source IS NOT NULL`, id);
  await x(`DELETE FROM amazon_bank_offers WHERE id=$1 AND source IS NULL`, id);
  return { ok: true };
}

const RUN = 'bankOfferRun', TRUST = 'bankOfferTrust';
/** The admin's choice: use complete offers from the deals site without asking each time. */
export const trusts = async () => (await q<{ value: any }>(`SELECT value FROM price_watch_settings WHERE key=$1`, TRUST))[0]?.value === true;
export async function trust(on: boolean) {
  await x(`INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES($1,$2::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=now()`, TRUST, JSON.stringify(on));
  if (on) await x(`UPDATE amazon_bank_offers SET status='on', ask=NULL, "updatedAt"=now() WHERE status='wait' AND third`);
  return { on };
}
export const lastRun = async () => (await q<{ value: any }>(`SELECT value FROM price_watch_settings WHERE key=$1`, RUN))[0]?.value ?? null;
export const waiting = async () => (await q<{ n: number }>(`SELECT COUNT(*)::int AS n FROM amazon_bank_offers o WHERE ${USED} AND o.status='wait' AND o."endsOn" >= $1::date`, today()))[0]?.n ?? 0;

/** What scraper/banks.mjs read. The terms (not the dates) make an offer the same one: its last day moves on, the admin's answer stays. */
export async function ingest(sources: any[]) {
  if (!(await sites())) return { added: 0, renewed: 0, skipped: 0, off: true };
  const now = today(), done: any[] = [], trusted = await trusts();
  let added = 0, renewed = 0, skipped = 0;
  // Banks first: what a bank says itself is not asked again from another site's list.
  const third = (s: any) => String(s?.name) === 'SaveMoneyIndia';
  for (const s of [...(Array.isArray(sources) ? sources : [])].sort((a, b) => Number(third(a)) - Number(third(b))).slice(0, 30)) {
    const name = String(s?.name ?? '').slice(0, 60);
    if (!name) continue;
    const offers = s?.ok && Array.isArray(s.offers) ? s.offers.slice(0, 40) : [];
    const seen: string[] = [];
    let kept = 0;
    for (const raw of offers) {
      let o: ReturnType<typeof tidy>;
      try { o = tidy({ ...raw, itemId: null, brands: [], categories: [] }); } catch { skipped++; continue; }
      if (o.endsOn! < now) continue;
      if (third(s) && (await q(`SELECT 1 AS y FROM amazon_bank_offers WHERE source IS NOT NULL AND source<>$1 AND "endsOn">=$2::date AND bank=$3 AND "cardType" IS NOT DISTINCT FROM $4 AND mode IS NOT DISTINCT FROM $5 LIMIT 1`, name, now, o.bank, o.cardType, o.mode)).length) continue;
      const key = JSON.stringify([name, o.bank, o.cardType, o.offerType, o.mode, o.percent, o.amount, o.maxDiscount, o.minTxn, o.tiers]);
      const ask = raw?.ask && !(raw.third === true && trusted) ? String(raw.ask).slice(0, 300) : null, url = /^https:\/\//.test(String(raw?.url)) ? String(raw.url).slice(0, 500) : null;
      seen.push(key); kept++;
      const n = await x(`UPDATE amazon_bank_offers SET "startsOn"=$2::date, "endsOn"=$3::date, "sourceUrl"=$4, "seenAt"=now() WHERE "termsKey"=$1`, key, o.startsOn, o.endsOn, url);
      if (Number(n)) { renewed++; continue; }
      await x(`${INSERT},status,ask,source,"sourceUrl","termsKey",third,"seenAt") ${VALUES},$17,$18,$19,$20,$21,$22,now())`, ...values(o), randomUUID(), ask ? 'wait' : 'on', ask, name, url, key, raw?.third === true);
      added++;
    }
    // The site was read and lists other offers now: one that is gone from it has ended.
    if (seen.length) await x(`UPDATE amazon_bank_offers SET "endsOn"=$3::date - 1 WHERE source=$1 AND "endsOn">=$3::date AND NOT ("termsKey" = ANY($2::text[]))`, name, seen, now);
    done.push({ name, ok: !!s?.ok, offers: kept, error: s?.ok ? null : String(s?.error ?? 'not read').slice(0, 160) });
  }
  const value = { at: new Date().toISOString(), sources: done };
  await x(`INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES($1,$2::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=now()`, RUN, JSON.stringify(value));
  logger.info({ added, renewed, skipped, sources: done.map(d => `${d.name}: ${d.ok ? d.offers : d.error}`) }, 'Bank offers read');
  return { added, renewed, skipped };
}
