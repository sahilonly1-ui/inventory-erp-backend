/**
 * Pure decision rules for the Amazon sync: no database, no network.
 * Tested on their own in src/__tests__/amazonRules.test.ts.
 */
import { websiteQuantity } from '../shopify/rules';

export type Channel = 'merchant' | 'fba' | 'unknown';

/**
 * Who ships a listing. "DEFAULT" is the seller's own stock, "AMAZON_IN" / "AMAZON_EU"…
 * is stock lying at Amazon. A listing that has any Amazon channel is treated as FBA:
 * writing a merchant quantity to it could turn it back into a self-shipped listing.
 */
export function channelOf(fa: { fulfillmentChannelCode?: string }[] | null | undefined): Channel {
  const codes = (fa ?? []).map(f => String(f?.fulfillmentChannelCode ?? '').toUpperCase());
  if (codes.some(c => c.startsWith('AMAZON'))) return 'fba';
  return codes.includes('DEFAULT') ? 'merchant' : 'unknown';
}

export interface StockInput {
  erpSellable: number;
  openOrders: number;          // units in Amazon orders not shipped yet
  buffer: number;              // units always kept back for the showroom / website
  channel: Channel;
  current: number | null;      // quantity on Amazon now
}
export type StockDecision =
  | { action: 'none' }
  | { action: 'skip'; reason: string }
  | { action: 'set'; target: number };

/** Amazon quantity = ERP sellable − open Amazon orders − units kept back. Never negative. */
export const amazonQuantity = (erpSellable: number, openOrders: number, buffer: number) =>
  websiteQuantity(websiteQuantity(erpSellable, openOrders), buffer);

export function decideStock(i: StockInput): StockDecision {
  if (i.channel === 'fba') return { action: 'skip', reason: 'FBA listing: Amazon counts this stock itself' };
  if (i.channel === 'unknown') return { action: 'skip', reason: 'Amazon did not say who ships this listing' };
  const target = amazonQuantity(i.erpSellable, i.openOrders, i.buffer);
  if (i.current !== null && i.current === target) return { action: 'none' };
  return { action: 'set', target };
}

/**
 * A live run that would take many listings off sale at once is more often a data
 * problem than a real sell-out, so it stops and asks.
 */
export function tooManyZeros(changes: { from: number | null; to: number }[], linked: number): boolean {
  const zeroed = changes.filter(c => c.to === 0 && (c.from ?? 0) > 0).length;
  return zeroed >= 5 && zeroed > linked * 0.3;
}

/** Units of each SKU in orders that have not been shipped yet. */
export function openUnits(orders: any[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const o of orders) {
    const st = String(o?.fulfillment?.fulfillmentStatus ?? '');
    if (!['PENDING', 'UNSHIPPED', 'PARTIALLY_SHIPPED'].includes(st)) continue;
    if (String(o?.fulfillment?.fulfilledBy ?? 'MERCHANT') === 'AMAZON') continue;
    for (const it of o.orderItems ?? []) {
      const sku = it?.product?.sellerSku;
      if (!sku) continue;
      const f = it.fulfillment ?? {};
      const left = Number(f.quantityUnfulfilled ?? (Number(it.quantityOrdered ?? 0) - Number(f.quantityFulfilled ?? 0)));
      if (left > 0) out.set(sku, (out.get(sku) ?? 0) + left);
    }
  }
  return out;
}

/** EAN-8, UPC-A and EAN-13 with a correct check digit. In-house codes are not looked up on Amazon. */
export function validBarcode(s: string | null | undefined): boolean {
  const t = String(s ?? '').trim();
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(t)) return false;
  const d = [...t].map(Number);
  const check = d.pop()!;
  const sum = d.reverse().reduce((n, v, i) => n + v * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}
