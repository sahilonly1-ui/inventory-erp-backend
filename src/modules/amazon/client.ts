/**
 * Amazon Selling Partner API access for the ERP (amazon.in seller account).
 *
 * Keys are read from the server's environment only. They are never stored in the
 * database, never sent to the browser and never logged:
 *   AMAZON_CLIENT_ID, AMAZON_CLIENT_SECRET, AMAZON_REFRESH_TOKEN, AMAZON_SELLER_ID
 *   AMAZON_ENV = sandbox (default) | production
 *   AMAZON_ALLOW_LIVE = yes   without it no change can be sent to Amazon
 */
import { logger } from '../../config/logger';

/** amazon.in. India is served by the Europe endpoint. */
export const MARKETPLACE_ID = 'A21TJRUUN4KGV';
const TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const HOST = { production: 'https://sellingpartnerapi-eu.amazon.com', sandbox: 'https://sandbox.sellingpartnerapi-eu.amazon.com' };

const KEYS = ['AMAZON_CLIENT_ID', 'AMAZON_CLIENT_SECRET', 'AMAZON_REFRESH_TOKEN', 'AMAZON_SELLER_ID'] as const;
const val = (k: string) => (process.env[k] ?? '').trim();

export const environment = (): 'sandbox' | 'production' => (val('AMAZON_ENV').toLowerCase() === 'production' ? 'production' : 'sandbox');
export const missingKeys = (): string[] => KEYS.filter(k => !val(k));
export const liveAllowed = () => environment() === 'production' && val('AMAZON_ALLOW_LIVE').toLowerCase() === 'yes';
export const sellerId = () => val('AMAZON_SELLER_ID');

export class AmazonError extends Error { constructor(msg: string, public httpStatus = 0) { super(msg); } }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── Access token (valid for an hour, kept in memory only) ──────────────────
let token: { value: string; until: number; forKey: string } | null = null;
let fetching: Promise<string> | null = null;

async function accessToken(force = false): Promise<string> {
  const missing = missingKeys();
  if (missing.length) throw new AmazonError(`Amazon keys are not set on the server yet: ${missing.join(', ')}`);
  const forKey = val('AMAZON_REFRESH_TOKEN');
  if (!force && token && token.forKey === forKey && token.until - Date.now() > 120_000) return token.value;
  if (!fetching) {
    fetching = (async () => {
      try {
        const res = await fetch(TOKEN_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: forKey, client_id: val('AMAZON_CLIENT_ID'), client_secret: val('AMAZON_CLIENT_SECRET') }).toString(),
          signal: AbortSignal.timeout(20_000),
        });
        const j: any = await res.json().catch(() => ({}));
        // Only Amazon's short error code is repeated, never the request.
        if (!res.ok || !j.access_token) throw new AmazonError(`Amazon did not accept the keys (${j.error || res.status}). Check them on Render`, res.status);
        token = { value: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000, forKey };
        return token.value;
      } finally { fetching = null; }
    })();
  }
  return fetching;
}

// ── Requests ───────────────────────────────────────────────────────────────
// Amazon limits each operation separately; calls of one operation are spaced out.
const nextSlot = new Map<string, number>();
async function pace(op: string, perSecond: number) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(op) ?? 0);
  nextSlot.set(op, at + 1000 / perSecond);
  if (at > now) await sleep(at - now);
}

interface Call { op: string; perSecond: number; method?: 'GET' | 'PATCH'; path: string; query?: Record<string, string | string[] | undefined>; body?: unknown }

/**
 * One API call. 429, 5xx and network failures are retried. That is safe for the one
 * change this module makes too: it sets an absolute quantity, so sending it twice
 * gives the same result.
 */
export async function call<T = any>(c: Call): Promise<T> {
  const qs = Object.entries(c.query ?? {}).filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${(Array.isArray(v) ? v : [v!]).map(encodeURIComponent).join(',')}`).join('&');
  const url = `${HOST[environment()]}${c.path}${qs ? `?${qs}` : ''}`;
  let last: Error | null = null;
  let forced = false, renew = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await sleep(Math.min(10_000, 700 * 2 ** attempt));
    const tok = await accessToken(renew);
    renew = false;
    await pace(c.op, c.perSecond);
    let res: Response;
    try {
      res = await fetch(url, {
        method: c.method ?? 'GET',
        headers: { 'x-amz-access-token': tok, 'User-Agent': 'iTechArena-ERP/1.0 (Language=TypeScript)', Accept: 'application/json', ...(c.body ? { 'Content-Type': 'application/json' } : {}) },
        body: c.body ? JSON.stringify(c.body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e: any) { last = new AmazonError(`Could not reach Amazon (${e?.name || 'network'})`); continue; }
    if (res.status === 429 || res.status >= 500) { last = new AmazonError(res.status === 429 ? 'Amazon asked us to slow down, try again in a few minutes' : `Amazon is having trouble (${res.status})`, res.status); continue; }
    const j: any = await res.json().catch(() => null);
    if (res.ok && j) return j as T;
    const first = j?.errors?.[0];
    const msg = [first?.message, first?.details].filter(Boolean).join(': ').slice(0, 300);
    if ((res.status === 401 || res.status === 403) && !forced) { forced = renew = true; last = new AmazonError(`Amazon refused access (${res.status}) ${msg}`, res.status); continue; }
    logger.warn({ op: c.op, status: res.status, code: first?.code }, 'Amazon call failed');
    throw new AmazonError(res.status === 403 ? `Amazon refused access (403). The app may be missing a role for this. ${msg}` : `Amazon: ${msg || `error ${res.status}`}`, res.status);
  }
  throw last ?? new AmazonError('Amazon request failed');
}

function needProduction() {
  if (environment() !== 'production') throw new AmazonError("Amazon is in test (sandbox) mode, which only returns Amazon's sample answers. Your own listings can be read once Amazon approves the app and AMAZON_ENV is set to production");
}

// ── What the sync reads ────────────────────────────────────────────────────
export async function participations() {
  const r = await call({ op: 'participations', perSecond: 1, path: '/sellers/v1/marketplaceParticipations' });
  return (r.payload ?? []).map((p: any) => ({ id: p.marketplace?.id, name: p.marketplace?.name, store: p.storeName, active: !!p.participation?.isParticipating, suspended: !!p.participation?.hasSuspendedListings }));
}

export interface Listing {
  sku: string; asin: string | null; name: string; brand: string | null; productType: string | null; barcodes: string[];
  status: string[]; price: number | null; fulfillment: { fulfillmentChannelCode?: string; quantity?: number }[];
  problems: string[]; createdDate: string | null;
}
function toListing(it: any): Listing {
  const here = (a: any[] | undefined) => (a ?? []).find(v => v.marketplaceId === MARKETPLACE_ID);
  const s = here(it.summaries);
  const offer = (it.offers ?? []).find((o: any) => o.marketplaceId === MARKETPLACE_ID && o.offerType === 'B2C');
  const attr = it.attributes ?? {};
  return {
    sku: it.sku, asin: s?.asin ?? null, name: s?.itemName ?? attr.item_name?.[0]?.value ?? it.sku, brand: attr.brand?.[0]?.value ?? null,
    productType: s?.productType ?? here(it.productTypes)?.productType ?? null,
    barcodes: (attr.externally_assigned_product_identifier ?? []).map((x: any) => String(x?.value ?? '').trim()).filter(Boolean),
    status: s?.status ?? [], price: offer?.price?.amount != null ? Number(offer.price.amount) : null,
    fulfillment: it.fulfillmentAvailability ?? [],
    problems: (it.issues ?? []).filter((i: any) => i.severity === 'ERROR').map((i: any) => String(i.message ?? '')).slice(0, 3),
    createdDate: s?.createdDate ?? null,
  };
}
const INCLUDE = ['summaries', 'attributes', 'offers', 'fulfillmentAvailability', 'issues', 'productTypes'];
const search = (query: Record<string, string | string[] | undefined>) => call({
  op: 'searchListings', perSecond: 4, path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId())}`,
  query: { marketplaceIds: MARKETPLACE_ID, includedData: INCLUDE, pageSize: '20', ...query },
});

/**
 * Every listing of the account. Amazon pages through at most 1,000 listings per search,
 * so longer catalogues are read in windows by creation date. If a window cannot move
 * forward the list is marked incomplete instead of silently cut short.
 */
export async function allListings(): Promise<{ listings: Listing[]; complete: boolean }> {
  needProduction();
  const out = new Map<string, Listing>();
  let after: string | undefined;
  for (let window = 0; window < 20; window++) {
    let pageToken: string | undefined;
    let seen = 0, total = 0;
    let newest: string | null = null;
    do {
      const r = await search({ sortBy: 'createdDate', sortOrder: 'ASC', createdAfter: after, pageToken });
      total = Number(r.numberOfResults) || 0;
      for (const it of r.items ?? []) { const l = toListing(it); out.set(l.sku, l); seen++; if (l.createdDate) newest = l.createdDate; }
      pageToken = r.pagination?.nextToken;
      if (pageToken && !(r.items ?? []).length) return { listings: [...out.values()], complete: false };
    } while (pageToken && seen < 1000);
    if (seen < 1000 && !pageToken) return { listings: [...out.values()], complete: seen >= Math.min(total, 1000) };
    if (!newest || newest === after) return { listings: [...out.values()], complete: false };
    after = newest;
  }
  return { listings: [...out.values()], complete: false };
}

/** Fresh details of particular SKUs, 20 per call. */
export async function listingsBySku(skus: string[]): Promise<Map<string, Listing>> {
  needProduction();
  const out = new Map<string, Listing>();
  // The list is comma-separated, so a SKU that contains a comma is asked for on its own.
  const plain = skus.filter(s => !s.includes(','));
  for (let i = 0; i < plain.length; i += 20) {
    const r = await search({ identifiersType: 'SKU', identifiers: plain.slice(i, i + 20) });
    for (const it of r.items ?? []) out.set(it.sku, toListing(it));
  }
  for (const sku of skus.filter(s => s.includes(','))) {
    try {
      out.set(sku, toListing(await call({ op: 'getListing', perSecond: 4, path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId())}/${encodeURIComponent(sku)}`, query: { marketplaceIds: MARKETPLACE_ID, includedData: INCLUDE } })));
    } catch (e: any) { if (e?.httpStatus !== 404) throw e; }
  }
  return out;
}

/** Seller-shipped orders of the last 30 days that are not shipped yet. No customer details are requested. */
export async function openOrders(): Promise<any[]> {
  needProduction();
  const out: any[] = [];
  const createdAfter = new Date(Date.now() - 30 * 86_400_000).toISOString();
  let paginationToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await call({ op: 'searchOrders', perSecond: 1, path: '/orders/2026-01-01/orders', query: {
      createdAfter, marketplaceIds: MARKETPLACE_ID, fulfilledBy: 'MERCHANT', fulfillmentStatuses: ['PENDING', 'UNSHIPPED', 'PARTIALLY_SHIPPED'],
      includedData: 'FULFILLMENT', maxResultsPerPage: '100', paginationToken } });
    out.push(...(r.orders ?? []));
    paginationToken = r.pagination?.nextToken;
    if (!paginationToken) return out;
  }
  // Working out stock from half the orders could sell a unit twice.
  throw new AmazonError('More than 1,000 open Amazon orders, so stock was not worked out');
}

/** Products already in Amazon's catalogue for these barcodes (up to 20). */
export async function catalogueByEan(eans: string[]): Promise<{ asin: string; name: string; brand: string | null; eans: string[] }[]> {
  needProduction();
  const out: { asin: string; name: string; brand: string | null; eans: string[] }[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await call({ op: 'catalogue', perSecond: 1.5, path: '/catalog/2022-04-01/items', query: {
      identifiersType: 'EAN', identifiers: eans, marketplaceIds: MARKETPLACE_ID, includedData: ['summaries', 'identifiers'], pageSize: '20', pageToken } });
    for (const it of r.items ?? []) {
      const s = (it.summaries ?? []).find((v: any) => v.marketplaceId === MARKETPLACE_ID);
      const ids = (it.identifiers ?? []).filter((v: any) => v.marketplaceId === MARKETPLACE_ID).flatMap((v: any) => v.identifiers ?? []);
      out.push({ asin: it.asin, name: s?.itemName ?? it.asin, brand: s?.brand ?? null, eans: ids.map((v: any) => String(v.identifier)) });
    }
    pageToken = r.pagination?.nextToken;
    if (!pageToken) break;
  }
  return out;
}

/**
 * Sets the quantity of one seller-shipped listing. With preview = true Amazon only
 * checks the change and saves nothing. "merge" leaves handling time etc. as they are.
 */
export async function setQuantity(sku: string, productType: string, quantity: number, preview: boolean): Promise<{ status: string; problems: string[] }> {
  needProduction();
  if (!preview && !liveAllowed()) throw new AmazonError('Changes to Amazon are locked on the server (AMAZON_ALLOW_LIVE)');
  if (!Number.isInteger(quantity) || quantity < 0) throw new AmazonError('Bad quantity');
  const r = await call({
    op: preview ? 'previewListing' : 'patchListing', perSecond: preview ? 0.9 : 4, method: 'PATCH',
    path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId())}/${encodeURIComponent(sku)}`,
    query: { marketplaceIds: MARKETPLACE_ID, includedData: 'issues', mode: preview ? 'VALIDATION_PREVIEW' : undefined },
    body: { productType, patches: [{ op: 'merge', path: '/attributes/fulfillment_availability', value: [{ fulfillment_channel_code: 'DEFAULT', quantity }] }] },
  });
  return { status: String(r.status ?? ''), problems: (r.issues ?? []).filter((i: any) => i.severity === 'ERROR').map((i: any) => String(i.message ?? '')) };
}
