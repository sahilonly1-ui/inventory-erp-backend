/**
 * Bank and card offers for Amazon prices.
 *
 * No Amazon API gives bank offers, and Amazon.in pages are not read by a program. Amazon's bank
 * offers are campaigns ("10% off on SBI Credit Card up to ₹1,250, min order ₹5,000, till Sunday")
 * that hold for many products at once, so the admin pastes the offer text once with its last day;
 * from then on the ERP works it out on every Amazon price by itself and drops it when it ends.
 */
import { randomUUID } from 'crypto';
import { pathToFileURL } from 'url';
import { join } from 'path';
import { prisma } from '../../config/prisma';
import { BadRequestError, NotFoundError } from '../../common/errors';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

export interface BankOffer {
  id: string; bank: string | null; cardType: string | null; offerType: string; mode: string | null;
  amount: number | null; percent: number | null; maxDiscount: number | null; minTxn: number | null; summary: string;
  /** Where it holds: one Market Prices entry, else these brands and/or categories (empty = all). */
  itemId: string | null; itemName?: string | null; brands: string[]; categories: string[];
  startsOn: string | null; endsOn: string;
}
const TYPES = ['instant_discount', 'cashback', 'no_cost_emi', 'coupon'];
const num = (v: unknown) => { const n = Number(String(v ?? '').replace(/[₹,\s]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) && !Number.isNaN(Date.parse(String(v))) ? String(v) : null);
/** Today in the showroom, YYYY-MM-DD. */
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const COLS = `o.id, o.bank, o."cardType", o."offerType", o.mode, o.amount::float AS amount, o.percent::float AS percent, o."maxDiscount"::float AS "maxDiscount", o."minTxn"::float AS "minTxn", o.summary,
  o."itemId", o.brands, o.categories, to_char(o."startsOn",'YYYY-MM-DD') AS "startsOn", to_char(o."endsOn",'YYYY-MM-DD') AS "endsOn"`;

/** All that have not ended (and those that ended in the last 30 days, to be renewed). */
export const list = () => q<BankOffer>(`SELECT ${COLS}, i.name AS "itemName" FROM amazon_bank_offers o LEFT JOIN price_watch_items i ON i.id=o."itemId"
  WHERE o."endsOn" >= $1::date - 30 ORDER BY o."endsOn" DESC, o.bank`, today());
/** Only those that hold today. */
export const current = () => q<BankOffer>(`SELECT ${COLS} FROM amazon_bank_offers o WHERE o."endsOn" >= $1::date AND (o."startsOn" IS NULL OR o."startsOn" <= $1::date)`, today());

/** The offers that hold for one entry. */
export function offersFor(all: BankOffer[], item: { id: string; brand?: string | null; category?: string | null }): BankOffer[] {
  const has = (l: string[], v?: string | null) => !l?.length || l.some(a => a.trim().toLowerCase() === String(v ?? '').trim().toLowerCase());
  return all.filter(o => (o.itemId ? o.itemId === item.id : has(o.brands, item.brand) && has(o.categories, item.category)));
}

// The scraper's own offer reader (an ES module), so pasted text is understood as page text was.
const load = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
export async function read(text: string) {
  const t = String(text ?? '').slice(0, 20_000);
  if (!t.trim()) throw new BadRequestError('Paste the offer text first');
  const lib = await load(pathToFileURL(join(process.cwd(), 'scraper', 'lib.mjs')).href);
  return lib.extractOffers(t) as Partial<BankOffer>[];
}

/** Adds one, or changes the one with this id. */
export async function save(b: any, userId: string | null, id?: string) {
  const o = {
    bank: String(b?.bank ?? '').trim().slice(0, 60), cardType: b?.cardType ? String(b.cardType).slice(0, 40) : null,
    offerType: TYPES.includes(b?.offerType) ? b.offerType : 'instant_discount', mode: b?.mode ? String(b.mode).slice(0, 40) : null,
    amount: num(b?.amount), percent: num(b?.percent), maxDiscount: num(b?.maxDiscount), minTxn: num(b?.minTxn),
    summary: String(b?.summary ?? '').trim().slice(0, 300), itemId: b?.itemId ? String(b.itemId) : null,
    brands: (Array.isArray(b?.brands) ? b.brands : []).map((v: any) => String(v).trim()).filter(Boolean).slice(0, 60),
    categories: (Array.isArray(b?.categories) ? b.categories : []).map((v: any) => String(v).trim()).filter(Boolean).slice(0, 60),
    startsOn: day(b?.startsOn), endsOn: day(b?.endsOn),
  };
  if (!o.bank) throw new BadRequestError('Which bank or card is the offer for?');
  if (!o.endsOn) throw new BadRequestError('Set the last day of the offer, so that it stops by itself');
  if (o.startsOn && o.startsOn > o.endsOn) throw new BadRequestError('The offer ends before it starts');
  if (o.offerType !== 'no_cost_emi' && !o.amount && !o.percent) throw new BadRequestError('Set the discount: an amount in ₹ or a percentage');
  if (o.percent && o.percent > 50) throw new BadRequestError('More than 50% off is not a bank offer — check the percentage');
  if (!o.summary) o.summary = [o.percent ? `${o.percent}%` : o.amount ? `₹${o.amount.toLocaleString('en-IN')}` : 'No Cost EMI', o.offerType === 'cashback' ? 'cashback' : o.offerType === 'no_cost_emi' ? '' : 'off', 'on', o.bank, o.cardType ?? '',
    o.maxDiscount ? `up to ₹${o.maxDiscount.toLocaleString('en-IN')}` : '', o.minTxn ? `min order ₹${o.minTxn.toLocaleString('en-IN')}` : ''].filter(Boolean).join(' ');
  if (o.itemId && !(await q(`SELECT 1 AS y FROM price_watch_items WHERE id=$1`, o.itemId)).length) throw new NotFoundError('That product is not on Market Prices');
  const v = [o.bank, o.cardType, o.offerType, o.mode, o.amount, o.percent, o.maxDiscount, o.minTxn, o.summary, o.itemId, o.brands, o.categories, o.startsOn, o.endsOn];
  if (id) {
    const n = await x(`UPDATE amazon_bank_offers SET bank=$1,"cardType"=$2,"offerType"=$3,mode=$4,amount=$5::numeric,percent=$6::numeric,"maxDiscount"=$7::numeric,"minTxn"=$8::numeric,summary=$9,"itemId"=$10,brands=$11::text[],categories=$12::text[],"startsOn"=$13::date,"endsOn"=$14::date,"updatedAt"=now() WHERE id=$15`, ...v, id);
    if (!Number(n)) throw new NotFoundError('Offer not found');
    return { id };
  }
  const newId = randomUUID();
  await x(`INSERT INTO amazon_bank_offers (bank,"cardType","offerType",mode,amount,percent,"maxDiscount","minTxn",summary,"itemId",brands,categories,"startsOn","endsOn",id,"createdBy")
           VALUES ($1,$2,$3,$4,$5::numeric,$6::numeric,$7::numeric,$8::numeric,$9,$10,$11::text[],$12::text[],$13::date,$14::date,$15,$16)`, ...v, newId, userId);
  return { id: newId };
}
export async function remove(id: string) { await x(`DELETE FROM amazon_bank_offers WHERE id=$1`, id); return { ok: true }; }
