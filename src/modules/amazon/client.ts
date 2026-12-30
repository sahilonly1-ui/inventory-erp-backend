/**
 * Amazon Selling Partner API access for the ERP (amazon.in seller account).
 *
 * Keys are read from the server's environment only. They are never stored in the
 * database, never sent to the browser and never logged:
 *   AMAZON_CLIENT_ID, AMAZON_CLIENT_SECRET, AMAZON_REFRESH_TOKEN, AMAZON_SELLER_ID
 *   AMAZON_ENV = sandbox (default) | production
 *   AMAZON_ALLOW_LIVE = yes        listings and shipments may be made; "listings" opens only new listings
 *                                  without it nothing can be created or changed on Amazon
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
/** New listings may be opened on their own (AMAZON_ALLOW_LIVE=listings) while shipments stay locked. */
export const listingAllowed = () => liveAllowed() || (environment() === 'production' && val('AMAZON_ALLOW_LIVE').toLowerCase() === 'listings');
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

interface Call { op: string; perSecond: number; method?: 'GET' | 'PUT' | 'POST'; once?: boolean; path: string; query?: Record<string, string | string[] | undefined>; body?: unknown }

/**
 * One API call. 429 is always retried (Amazon did nothing). 5xx and network failures are
 * retried too, except for calls marked `once`: those create or confirm something, and after
 * an unclear answer they must be looked at rather than sent a second time.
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
    } catch (e: any) {
      last = new AmazonError(`Could not reach Amazon (${e?.name || 'network'})`);
      if (c.once) throw new AmazonError('Amazon did not answer, so it is not certain whether this step went through. Check in Seller Central before trying again');
      continue;
    }
    if (c.once && res.status >= 500) throw new AmazonError(`Amazon had a problem (${res.status}), so it is not certain whether this step went through. Check in Seller Central before trying again`, res.status);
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
  if (environment() !== 'production') throw new AmazonError("Amazon is in test (sandbox) mode. This works once Amazon approves the app and AMAZON_ENV is set to production");
}
function needLive() {
  needProduction();
  if (!liveAllowed()) throw new AmazonError('Making changes on Amazon is locked on the server (AMAZON_ALLOW_LIVE)');
}

// ── Reading ────────────────────────────────────────────────────────────────
export async function participations() {
  const r = await call({ op: 'participations', perSecond: 1, path: '/sellers/v1/marketplaceParticipations' });
  return (r.payload ?? []).map((p: any) => ({ id: p.marketplace?.id, name: p.marketplace?.name, store: p.storeName, active: !!p.participation?.isParticipating, suspended: !!p.participation?.hasSuspendedListings }));
}

export interface Listing {
  sku: string; asin: string | null; name: string; brand: string | null; productType: string | null; barcodes: string[];
  status: string[]; price: number | null; fulfillment: { fulfillmentChannelCode?: string; quantity?: number }[];
  problems: string[]; createdDate: string | null; fnsku: string | null; image: string | null;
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
    createdDate: s?.createdDate ?? null, fnsku: s?.fnSku ?? null, image: s?.mainImage?.link ?? null,
  };
}
const INCLUDE = ['summaries', 'attributes', 'offers', 'fulfillmentAvailability', 'issues'];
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

/** Stock at Amazon and on its way there, per SKU. */
export async function fbaStock(): Promise<Map<string, { available: number; inbound: number; fnsku: string | null }>> {
  needProduction();
  const out = new Map<string, { available: number; inbound: number; fnsku: string | null }>();
  let nextToken: string | undefined;
  for (let page = 0; page < 200; page++) {
    const r = await call({ op: 'fbaStock', perSecond: 1.8, path: '/fba/inventory/v1/summaries', query: { details: 'true', granularityType: 'Marketplace', granularityId: MARKETPLACE_ID, marketplaceIds: MARKETPLACE_ID, nextToken } });
    for (const s of r.payload?.inventorySummaries ?? []) {
      const d = s.inventoryDetails ?? {};
      const cur = out.get(s.sellerSku) ?? { available: 0, inbound: 0, fnsku: s.fnSku ?? null };
      cur.available += Number(d.fulfillableQuantity ?? 0);
      cur.inbound += Number(d.inboundWorkingQuantity ?? 0) + Number(d.inboundShippedQuantity ?? 0) + Number(d.inboundReceivingQuantity ?? 0);
      out.set(s.sellerSku, cur);
    }
    nextToken = r.pagination?.nextToken;
    if (!nextToken) return out;
  }
  return out;
}

export interface CatalogueItem { asin: string; name: string; brand: string | null; ean: string | null; eans: string[]; image: string | null; productType: string | null; modelNo: string | null }
/** Amazon's own search, in the order Amazon returns it. */
export async function searchCatalogue(q: { ean?: string; keywords?: string }): Promise<CatalogueItem[]> { return (await cataloguePage(q)).items; }
/** One page of results; `next` gives the following page. */
export async function cataloguePage(q: { ean?: string; keywords?: string; token?: string; brand?: string }): Promise<{ items: CatalogueItem[]; next: string | null }> {
  needProduction();
  const r = await call({ op: 'catalogue', perSecond: 1.5, path: '/catalog/2022-04-01/items', query: {
    ...(q.ean ? { identifiersType: 'EAN', identifiers: q.ean } : { keywords: String(q.keywords ?? '').replace(/,/g, ' ').trim(), brandNames: q.brand ? q.brand.replace(/,/g, ' ').trim() : undefined }),
    marketplaceIds: MARKETPLACE_ID, includedData: ['summaries', 'identifiers', 'images', 'productTypes'], pageSize: '20', pageToken: q.token } });
  const here = (a: any[] | undefined) => (a ?? []).find((v: any) => v.marketplaceId === MARKETPLACE_ID);
  const items = (r.items ?? []).filter((it: any) => here(it.summaries)?.itemClassification !== 'VARIATION_PARENT').map((it: any) => {
    const s = here(it.summaries);
    const eans = (here(it.identifiers)?.identifiers ?? []).filter((v: any) => ['EAN', 'UPC', 'GTIN'].includes(v.identifierType)).map((v: any) => String(v.identifier));
    const im = here(it.images)?.images ?? [];
    const main = im.filter((x: any) => x.variant === 'MAIN').sort((a: any, b: any) => Math.abs((a.height ?? 0) - 160) - Math.abs((b.height ?? 0) - 160))[0];
    return { asin: it.asin, name: s?.itemName ?? it.asin, brand: s?.brand ?? null, ean: eans[0] ?? null, eans, image: main?.link ?? null, productType: here(it.productTypes)?.productType ?? null, modelNo: s?.modelNumber ?? s?.partNumber ?? null };
  });
  return { items, next: r.pagination?.nextToken ?? null };
}

export interface MarketPrice {
  /** What anyone pays now, a running deal included. */
  price: number | null; offers: number; featured: boolean;
  /** Before the deal, when one is running. */
  before: number | null;
  /** A coupon to tick on the page, on top of that price. */
  coupon: { off: number; percent: number | null } | null;
}
/** Every field name Amazon sent with an offer since the last look: shows in the log if Amazon adds something new. */
export const offerFields = new Set<string>();
function noteFields(o: any, at = '', depth = 0) {
  if (!o || typeof o !== 'object' || depth > 6 || offerFields.size > 200) return;
  if (Array.isArray(o)) { for (const v of o) noteFields(v, at, depth + 1); return; }
  for (const [k, v] of Object.entries(o)) { const p = at ? `${at}.${k}` : k; if (v && typeof v === 'object') noteFields(v, p, depth + 1); else offerFields.add(k === 'promotionType' ? `${p}=${v}` : p); }
}
/** One offer: Amazon's listing price "doesn't include promotions", so a running deal and a coupon are worked in here. Exported for tests. */
export function netOffer(o: any): Pick<MarketPrice, 'price' | 'before' | 'coupon'> | null {
  const n = (v: any) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : null; };
  const list = n(o?.listingPrice?.amount);
  if (!list) return null;
  const promos: any[] = Array.isArray(o.promotions) ? o.promotions : [];
  // What one promotion takes off this price. More than half is not believed.
  const off = (p: any, from: number) => {
    const s = p?.promotionSavings ?? {}, d = s.discount ?? {}, end = n(s.discountedPrice?.amount);
    const v = n(d.amountOff?.amount) ?? (n(d.percentOff) ? (from * n(d.percentOff)!) / 100 : end && end < list ? list - end : 0);
    return v > 0 && v <= from * 0.5 ? v : 0;
  };
  // A deal applies by itself. Its final price is what counts: the listing price may already include it.
  const deals = promos.filter(p => p?.promotionType === 'DEAL').map(p => n(p.promotionSavings?.discountedPrice?.amount)).filter((v): v is number => !!v && v < list && v >= list * 0.5);
  const price = deals.length ? Math.min(...deals) : list;
  // BASKET_BUILDING needs more than one item, so it is not a price for one phone.
  const c = promos.filter(p => p?.promotionType === 'COUPON').map(p => ({ off: Math.round(off(p, price)), percent: n(p.promotionSavings?.discount?.percentOff) })).filter(v => v.off > 0).sort((a, b) => b.off - a.off)[0];
  return { price, before: price < list ? list : null, coupon: c ?? null };
}
/**
 * Amazon's own answer to "what does this page sell for now": the featured offer, otherwise the
 * lowest new offer. Up to 20 pages per call, one call every 30 seconds (Amazon's limit).
 */
export async function marketPrices(asins: string[]): Promise<Map<string, MarketPrice>> {
  needProduction();
  const uri = '/products/pricing/2022-05-01/items/competitiveSummary';
  const r = await call({ op: 'marketPrices', perSecond: 1 / 31, method: 'POST', path: `/batches${uri}`, body: { requests: asins.slice(0, 20).map(asin => ({
    asin, marketplaceId: MARKETPLACE_ID, method: 'GET', uri, includedData: ['featuredBuyingOptions', 'lowestPricedOffers'], lowestPricedOffersInputs: [{ itemCondition: 'New', offerType: 'Consumer' }] })) } });
  const out = new Map<string, MarketPrice>();
  for (const x of r.responses ?? []) {
    if (!x?.body?.asin || Number(x.status?.statusCode ?? 200) >= 400) continue;
    const share = (o: any) => Math.max(0, ...(o.featuredOfferSegments ?? []).map((s: any) => Number(s.segmentDetails?.glanceViewWeightPercentage ?? 0)));
    const amount = (o: any) => netOffer(o)?.price ?? null;
    const featured = (x.body.featuredBuyingOptions ?? []).filter((f: any) => f.buyingOptionType === 'New').flatMap((f: any) => f.segmentedFeaturedOffers ?? []).filter((o: any) => amount(o)).sort((a: any, b: any) => share(b) - share(a));
    const low = (x.body.lowestPricedOffers ?? []).flatMap((l: any) => l.offers ?? []).filter((o: any) => amount(o) && (!o.subCondition || o.subCondition === 'New')).sort((a: any, b: any) => amount(a)! - amount(b)!);
    noteFields([x.body.featuredBuyingOptions, x.body.lowestPricedOffers]);
    const best = netOffer(featured[0]) ?? netOffer(low[0]);
    out.set(x.body.asin, { price: best?.price ?? null, before: best?.before ?? null, coupon: best?.coupon ?? null, offers: Math.max(low.length, featured.length), featured: !!featured.length });
  }
  return out;
}

export interface Permission { status: 'ok' | 'approval' | 'blocked'; message: string | null; link: string | null }
/** May this account sell a new unit on this product page? */
export async function permission(asin: string): Promise<Permission> {
  needProduction();
  const r = await call({ op: 'restrictions', perSecond: 4, path: '/listings/2021-08-01/restrictions', query: { asin, conditionType: 'new_new', sellerId: sellerId(), marketplaceIds: MARKETPLACE_ID } });
  const reasons = (r.restrictions ?? []).filter((x: any) => x.marketplaceId === MARKETPLACE_ID && (!x.conditionType || x.conditionType === 'new_new')).flatMap((x: any) => x.reasons ?? []);
  if (!reasons.length) return { status: 'ok', message: null, link: null };
  const need = reasons.every((x: any) => x.reasonCode === 'APPROVAL_REQUIRED');
  return { status: need ? 'approval' : 'blocked', message: String(reasons[0].message ?? ''), link: reasons.flatMap((x: any) => x.links ?? [])[0]?.resource ?? null };
}

// ── New offer on an existing Amazon page ───────────────────────────────────
/** Puts Amazon's own description of the refused fields in the server log, to see what it expects. */
async function logExpected(productType: string, names: string[]) {
  try {
    const d = await call({ op: 'definitions', perSecond: 1, path: `/definitions/2020-09-01/productTypes/${encodeURIComponent(productType)}`, query: { marketplaceIds: MARKETPLACE_ID, requirements: 'LISTING_OFFER_ONLY', locale: 'en_IN' } });
    const link = new URL(String(d.schema?.link?.resource ?? ''));
    if (link.protocol !== 'https:' || !/(^|\.)amazonaws\.com$/.test(link.hostname)) return;
    const s: any = await (await fetch(link, { signal: AbortSignal.timeout(20_000) })).json();
    for (const n of [...new Set(names)].slice(0, 6)) logger.info({ productType, name: n, expected: JSON.stringify(s.properties?.[n] ?? null).slice(0, 700) }, 'Amazon: what this field expects');
  } catch (e: any) { logger.warn({ err: e?.message }, 'Amazon: could not read the field description'); }
}

/** The seller's own statement about batteries. It is a safety declaration, so it always comes from the admin. */
export const BATTERY = ['none', 'inside', 'separate', 'bank'] as const;
export type Battery = typeof BATTERY[number];
export interface BatteryInfo { wh: number; grams: number; count: number; cells: number }

/** What Amazon's product page already says about the battery. Missing parts stay null, nothing is guessed. */
export async function pageBattery(asin: string): Promise<{ battery: Battery | null; wh: number | null; grams: number | null; count: number | null; cells: number | null }> {
  needProduction();
  const r = await call({ op: 'catalogueItem', perSecond: 1.5, path: `/catalog/2022-04-01/items/${encodeURIComponent(asin)}`, query: { marketplaceIds: MARKETPLACE_ID, includedData: 'attributes' } });
  const a = r.attributes ?? {};
  const num = (v: any) => (v !== null && v !== undefined && v !== '' && Number(v) > 0 ? Number(v) : null);
  const energy = a.lithium_battery?.[0]?.energy_content?.[0], w = a.battery?.[0]?.weight?.[0];
  const G: Record<string, number> = { grams: 1, kilograms: 1000, milligrams: 0.001, ounces: 28.3495, pounds: 453.592 };
  const wh = energy?.unit === 'watt_hours' ? num(energy.value) : energy?.unit === 'kilowatt_hours' ? num(Number(energy.value) * 1000) : null;
  const grams = w && G[w.unit] ? num(Math.round(Number(w.value) * G[w.unit] * 100) / 100) : null;
  const pack = a.lithium_battery?.[0]?.packaging?.[0]?.value;
  const battery: Battery | null = pack === 'batteries_contained_in_equipment' ? 'inside' : pack === 'batteries_packed_with_equipment' ? 'separate' : pack === 'batteries_only' ? 'bank'
    : a.batteries_required?.[0]?.value === false && a.batteries_included?.[0]?.value !== true ? 'none' : null;
  return { battery, wh, grams, count: num(a.num_batteries?.[0]?.quantity), cells: num(a.number_of_lithium_ion_cells?.[0]?.value) };
}

/**
 * Adds our offer (FBA) to an existing product page. With preview = true Amazon only checks
 * it and saves nothing.
 */
export async function putOffer(o: { sku: string; asin: string; price: number; mrp: number | null; battery: Battery; info: BatteryInfo | null; productType: string | null; channelCode: string }, preview: boolean): Promise<{ status: string; problems: string[] }> {
  needProduction();
  if (!preview && !listingAllowed()) throw new AmazonError('Making listings on Amazon is locked on the server (AMAZON_ALLOW_LIVE)');
  const m = { marketplace_id: MARKETPLACE_ID };
  const r = await call({
    op: preview ? 'previewOffer' : 'putOffer', perSecond: preview ? 0.9 : 4, method: 'PUT',   // same SKU, same result: safe to retry
    path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId())}/${encodeURIComponent(o.sku)}`,
    query: { marketplaceIds: MARKETPLACE_ID, includedData: 'issues', mode: preview ? 'VALIDATION_PREVIEW' : undefined },
    body: { productType: o.productType || 'PRODUCT', requirements: 'LISTING_OFFER_ONLY', attributes: {
      condition_type: [{ value: 'new_new', ...m }],
      merchant_suggested_asin: [{ value: o.asin, ...m }],
      // The India store wants the MRP inside the offer.
      purchasable_offer: [{ currency: 'INR', audience: 'ALL', our_price: [{ schedule: [{ value_with_tax: o.price }] }], ...(o.mrp ? { maximum_retail_price: [{ schedule: [{ value_with_tax: o.mrp }] }] } : {}), ...m }],
      fulfillment_availability: [{ fulfillment_channel_code: o.channelCode }],
      // Lithium batteries fall under the transport rules for dangerous goods, also inside a device.
      supplier_declared_dg_hz_regulation: [{ value: o.battery === 'none' ? 'not_applicable' : 'transportation', ...m }],
      batteries_required: [{ value: o.battery !== 'none', ...m }],
      batteries_included: [{ value: o.battery !== 'none', ...m }],
      ...(o.battery === 'none' || !o.info ? {} : {
        includes_rechargable_battery: [{ value: true, ...m }],   // Amazon's own spelling
        battery: [{ cell_composition: [{ value: 'lithium_ion' }], weight: [{ value: o.info.grams, unit: 'grams' }], ...m }],
        num_batteries: [{ quantity: o.info.count, type: 'nonstandard_battery', ...m }],
        number_of_lithium_ion_cells: [{ value: o.info.cells, ...m }],
        lithium_battery: [{ energy_content: [{ value: o.info.wh, unit: 'watt_hours' }], packaging: [{ value: o.battery === 'inside' ? 'batteries_contained_in_equipment' : o.battery === 'separate' ? 'batteries_packed_with_equipment' : 'batteries_only' }], ...m }],
        // UN3481: lithium-ion in or with a device. UN3480: batteries on their own, which includes power banks.
        hazmat: [{ aspect: 'united_nations_regulatory_id', value: o.battery === 'bank' ? 'UN3480' : 'UN3481', ...m }],
      }),
    } },
  });
  if (r.issues?.length) logger.info({ asin: o.asin, productType: o.productType, issues: r.issues.slice(0, 10).map((i: any) => ({ code: i.code, message: i.message, severity: i.severity, names: i.attributeNames })) }, 'Amazon: notes on the offer');
  const wrong = (r.issues ?? []).filter((i: any) => i.severity === 'ERROR').flatMap((i: any) => i.attributeNames ?? []);
  if (preview && wrong.length) void logExpected(o.productType || 'PRODUCT', wrong);
  return { status: String(r.status ?? ''), problems: (r.issues ?? []).filter((i: any) => i.severity === 'ERROR').map((i: any) => String(i.message ?? '')) };
}

// ── FBA inbound (Amazon's India steps) ─────────────────────────────────────
const IN = '/inbound/fba/2024-03-20';
const plan = (id: string) => `${IN}/inboundPlans/${encodeURIComponent(id)}`;
const ship = (p: string, s: string) => `${plan(p)}/shipments/${encodeURIComponent(s)}`;
const get = (op: string, path: string, query?: any) => { needProduction(); return call({ op, perSecond: 1.8, path, query }); };
const post = (op: string, path: string, body: unknown = {}) => { needLive(); return call({ op, perSecond: 1.8, method: 'POST', path, body, once: true }); };

export interface InItem { msku: string; quantity: number; labelOwner: string; prepOwner: string }
export const inbound = {
  operation: (id: string) => get('operation', `${IN}/operations/${encodeURIComponent(id)}`),
  createPlan: (name: string, sourceAddress: unknown, items: InItem[]) => post('createPlan', `${IN}/inboundPlans`, { name, destinationMarketplaces: [MARKETPLACE_ID], sourceAddress, items }),
  /** India only: the whole plan goes to the warehouse chosen in the ERP. */
  generatePlacement: (p: string, warehouseId: string, items: InItem[]) => post('generatePlacement', `${plan(p)}/placementOptions`, { customPlacement: [{ warehouseId, items }] }),
  placements: (p: string) => get('placements', `${plan(p)}/placementOptions`, { pageSize: '20' }),
  shipment: (p: string, s: string) => get('shipment', ship(p, s)),
  setPacking: (p: string, packageGroupings: unknown[]) => post('setPacking', `${plan(p)}/packingInformation`, { packageGroupings }),
  confirmPlacement: (p: string, o: string) => post('confirmPlacement', `${plan(p)}/placementOptions/${encodeURIComponent(o)}/confirmation`),
  generateTransport: (p: string, placementOptionId: string, configs: unknown[]) => post('generateTransport', `${plan(p)}/transportationOptions`, { placementOptionId, shipmentTransportationConfigurations: configs }),
  transports: (p: string, placementOptionId: string, shipmentId: string) => get('transports', `${plan(p)}/transportationOptions`, { pageSize: '20', placementOptionId, shipmentId }),
  confirmTransport: (p: string, transportationSelections: unknown[]) => post('confirmTransport', `${plan(p)}/transportationOptions/confirmation`, { transportationSelections }),
  generateSlots: (p: string, s: string) => post('generateSlots', `${ship(p, s)}/selfShipAppointmentSlots`),
  slots: (p: string, s: string) => get('slots', `${ship(p, s)}/selfShipAppointmentSlots`, { pageSize: '100' }),
  book: (p: string, s: string, slotId: string, reasonComment?: string) => post('book', `${ship(p, s)}/selfShipAppointmentSlots/${encodeURIComponent(slotId)}/schedule`, reasonComment ? { reasonComment } : {}),
  cancelPlan: (p: string) => { needLive(); return call({ op: 'cancelPlan', perSecond: 1.8, method: 'PUT', path: `${plan(p)}/cancellation`, once: true }); },
};
