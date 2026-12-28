/**
 * Pure decision rules for the Shopify sync — no database, no network.
 * Everything that decides a stock figure or a price for the website lives here
 * so it can be tested on its own (src/__tests__/shopifyRules.test.ts).
 */

/** How many units the website may sell. Never negative, never fractional. */
export function websiteQuantity(erpSellable: number, openOnlineOrders: number): number {
  const a = Number.isFinite(erpSellable) ? Math.floor(erpSellable) : 0;
  const b = Number.isFinite(openOnlineOrders) ? Math.max(0, Math.floor(openOnlineOrders)) : 0;
  return Math.max(0, a - b);
}
/*
 * Why open orders are subtracted: when a customer orders on the website, Shopify
 * lowers its own stock at once, but the ERP still holds the unit until staff do
 * Stock Out. Setting Shopify back to the ERP figure in that gap would put the sold
 * unit on sale again. Counting the unfulfilled order lines keeps the website at
 * what is really free to sell. Once staff stock it out AND mark the order
 * fulfilled, both sides agree again. Between those two steps the website shows
 * one fewer, never one more — errors only ever fall on the safe side.
 */

export interface PriceInput {
  current: number | null;          // price on Shopify now
  market: number | null;           // price read from the chosen store
  marketStatus: string | null;     // snapshot status ('ok' required)
  marketAgeHours: number | null;   // how old the reading is
  marketInStock?: boolean | null;  // false = the store shows it out of stock
  /** Follow the store price even while the store shows it out of stock (owner's setting). */
  followOutOfStock?: boolean;
  mrp: number | null;              // ERP MRP (products.sellingPrice)
  cost: number | null;             // ERP cost price
  maxChangePct: number;            // above this the change is held for approval
  maxAgeHours: number;             // older readings are not used
}

export type PriceDecision =
  | { action: 'none'; reason: string }
  | { action: 'skip'; reason: string }
  | { action: 'hold'; price: number; reason: string }
  | { action: 'apply'; price: number; reason: string };

const good = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * Flipkart's price depends on the delivery pincode: a visitor without a location is shown the
 * cheapest seller anywhere in India, who may not deliver here (Poco C71: ₹8,999 without a pincode,
 * ₹12,999 for 160022 — the website copied ₹8,999 and an order came in). A Flipkart reading may set a
 * website price only when it was read for the showroom's pincode; any other counts as 'no_pincode'.
 */
export const SHOWROOM_PIN = '160022';
export const usableStatus = (store: string, status: string | null, pincode: string | null | undefined): string | null =>
  store === 'flipkart' && status === 'ok' && pincode !== SHOWROOM_PIN ? 'no_pincode' : status;

export function decidePrice(i: PriceInput): PriceDecision {
  const d = decideInner(i);
  if (i.marketInStock === false && i.followOutOfStock && (d.action === 'apply' || d.action === 'hold')) {
    // Out of stock on the store: nobody can buy it there at that price, so a LOWER price is not
    // followed and not sent for approval either. A higher one is followed (and says so).
    if (i.current != null && d.price != null && d.price < i.current) return { action: 'skip', reason: 'out of stock on the store — a lower price is not followed' };
    return { ...d, reason: `${d.reason} · store shows it out of stock` };
  }
  return d;
}
function decideInner(i: PriceInput): PriceDecision {
  if (i.marketStatus === 'no_pincode') return { action: 'skip', reason: `price not confirmed for pincode ${SHOWROOM_PIN} — website price kept` };
  if (i.marketStatus !== 'ok') return { action: 'skip', reason: `store reading not clean (${i.marketStatus ?? 'none'})` };
  if (!good(i.market)) return { action: 'skip', reason: 'no price on the store page' };
  if (i.marketAgeHours === null || !(i.marketAgeHours <= i.maxAgeHours)) return { action: 'skip', reason: `store reading older than ${i.maxAgeHours}h` };
  // Out of stock on the store: its price is not a real selling price — the website keeps its own.
  if (i.marketInStock === false && !i.followOutOfStock) return { action: 'skip', reason: 'out of stock on the store — website price kept' };
  const price = Math.round(i.market);
  if (price < 1) return { action: 'skip', reason: 'price rounds to zero' };
  if (good(i.current) && Math.round(i.current) === price) return { action: 'none', reason: 'already this price' };

  // A rise never needs approval (owner's rule): selling dearer cannot lose money. Above the ERP
  // MRP the website MRP follows the store page (websiteMrp).
  if (good(i.current) && price > Math.round(i.current)) {
    return { action: 'apply', price, reason: good(i.mrp) && price > Math.round(i.mrp) ? `price went up — above ERP MRP ₹${Math.round(i.mrp)}` : 'price went up' };
  }
  // A drop (or a first price) is checked: below cost or a big cut waits for approval.
  if (good(i.cost) && price < i.cost) return { action: 'hold', price, reason: `below cost price ₹${Math.round(i.cost)}` };
  if (good(i.current)) {
    const pct = (Math.abs(price - i.current) / i.current) * 100;
    if (pct > i.maxChangePct) return { action: 'hold', price, reason: `${pct.toFixed(1)}% drop (limit ${i.maxChangePct}%)` };
  } else {
    return { action: 'hold', price, reason: 'website has no price yet' };
  }
  return { action: 'apply', price, reason: 'matched store price' };
}

/** "Compare at" (struck-through) price: MRP when it is above the selling price, otherwise none. */
export function compareAtFor(price: number, mrp: number | null): number | null {
  return good(mrp) && Math.round(mrp) > price ? Math.round(mrp) : null;
}

/**
 * MRP to show on the website (compare-at). The ERP MRP when it is above the price; when the price
 * went above the ERP MRP (the brand raised it), the MRP on the store page the price came from —
 * only if it looks like an MRP (not below the price, at most 60% above it).
 */
export function websiteMrp(price: number, erpMrp: number | null, storeMrp: number | null): { mrp: number | null; from: 'erp' | 'store' | null } {
  const erp = compareAtFor(price, erpMrp);
  if (erp !== null) return { mrp: erp, from: 'erp' };
  if (good(storeMrp) && Math.round(storeMrp) > price && storeMrp <= price * 1.6) return { mrp: Math.round(storeMrp), from: 'store' };
  return { mrp: null, from: null };
}

/** Brand key used for the brand → store rules: case, spacing and odd characters ignored. */
export const brandKey = (b: string | null | undefined) =>
  String(b ?? '').replace(/[ ​-‍﻿]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
