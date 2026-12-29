/**
 * ERP stock next to the Amazon listings: what is listed, what is not, which brands may be
 * sold, the right Amazon page for a product, and adding our offer to that page.
 *
 *  - A product has ONE fixed Amazon listing (amazon_links). Once chosen, every shipment of
 *    that product goes to it.
 *  - A new offer is checked by Amazon first and sent only after the admin confirms.
 *  - Existing listings and their prices are never changed here.
 */
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import * as amz from './client';
import { judge, ListingIndex, parseReport } from './match';
import { memOf } from '../shopify/listing.rules';
import { baseColours } from '../shopify/listing.meta';
import { running } from './pages.service';
import { q, x, getMeta, setMeta, getSettings } from './store';

export const key = (b: string | null | undefined) => String(b ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** EAN-8, UPC-A and EAN-13 with a correct check digit. In-house codes are not looked up on Amazon. */
export function validBarcode(s: string | null | undefined): boolean {
  const t = String(s ?? '').trim();
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(t)) return false;
  const d = [...t].map(Number); const check = d.pop()!;
  return (10 - (d.reverse().reduce((n, v, i) => n + v * (i % 2 === 0 ? 3 : 1), 0) % 10)) % 10 === check;
}

// ── Your listings ──────────────────────────────────────────────────────────
interface Listing { sku: string; asin: string | null; ean: string | null; name: string; price: number | null; quantity: number | null; channel: string; status: string | null; fbaAvailable: number | null; fbaInbound: number | null; fnsku: string | null; image: string | null }

async function saveListings(rows: any[], full: boolean) {
  const [{ n: before }] = await q(`SELECT COUNT(*)::int AS n FROM amazon_listings`);
  // A cut-off file must not make hundreds of listings look unlisted.
  if (full && before > 50 && rows.length < before / 2) throw new Error(`This list has only ${rows.length} listings and the ERP already knows ${before}. It looks incomplete, so nothing was changed`);
  for (let i = 0; i < rows.length; i += 500) {
    await x(`INSERT INTO amazon_listings (sku, asin, ean, name, price, quantity, channel, status, "fbaAvailable", "fbaInbound", fnsku, image, "updatedAt")
             SELECT r.sku, r.asin, r.ean, r.name, r.price, r.quantity, r.channel, r.status, r."fbaAvailable", r."fbaInbound", r.fnsku, r.image, now()
             FROM jsonb_to_recordset($1::jsonb) AS r(sku text, asin text, ean text, name text, price numeric, quantity int, channel text, status text, "fbaAvailable" int, "fbaInbound" int, fnsku text, image text)
             ON CONFLICT (sku) DO UPDATE SET asin=COALESCE(EXCLUDED.asin, amazon_listings.asin), ean=COALESCE(EXCLUDED.ean, amazon_listings.ean), fnsku=COALESCE(EXCLUDED.fnsku, amazon_listings.fnsku), image=COALESCE(EXCLUDED.image, amazon_listings.image), name=EXCLUDED.name, price=EXCLUDED.price, quantity=EXCLUDED.quantity,
               channel=EXCLUDED.channel, status=COALESCE(EXCLUDED.status, amazon_listings.status), "fbaAvailable"=COALESCE(EXCLUDED."fbaAvailable", amazon_listings."fbaAvailable"), "fbaInbound"=COALESCE(EXCLUDED."fbaInbound", amazon_listings."fbaInbound"), "updatedAt"=now()`,
      JSON.stringify(rows.slice(i, i + 500)));
  }
  let removed = 0;
  if (full) removed = await x(`DELETE FROM amazon_listings WHERE NOT (sku = ANY($1::text[]))`, rows.map(r => r.sku));
  index = null;
  const info = { at: new Date().toISOString(), listings: rows.length, removed };
  await setMeta('listingsInfo', info);
  return info;
}

/** The file from Seller Central → Reports → Inventory reports. Works without Amazon's API. */
export async function importReport(text: string) {
  const { rows, full } = parseReport(text);
  return { ...(await saveListings(rows, full)), full };
}

let refreshing: { startedAt: string } | null = null;
export const isRefreshing = () => !!refreshing;
/** Reads every listing and the stock at Amazon through the API. Takes a few minutes, so it runs on its own. */
export async function refreshListings() {
  if (refreshing) return { started: false };
  const missing = amz.missingKeys();
  if (missing.length || amz.environment() !== 'production') throw new Error('Amazon is not connected yet. Until then, upload the All Listings report in Setup');
  refreshing = { startedAt: new Date().toISOString() };
  void (async () => {
    try {
      const { listings, complete } = await amz.allListings();
      const stock = await amz.fbaStock().catch(e => { logger.warn({ err: e?.message }, 'Amazon: FBA stock not read'); return new Map<string, any>(); });
      const rows = listings.map(l => ({ sku: l.sku, asin: l.asin, ean: l.barcodes[0] ?? null, name: l.name, price: l.price, quantity: l.fulfillment.find(f => f.fulfillmentChannelCode === 'DEFAULT')?.quantity ?? null,
        channel: l.fulfillment.some(f => String(f.fulfillmentChannelCode).startsWith('AMAZON')) ? 'fba' : 'merchant', status: l.status.includes('BUYABLE') ? 'Active' : 'Inactive',
        fbaAvailable: stock.get(l.sku)?.available ?? (stock.size ? 0 : null), fbaInbound: stock.get(l.sku)?.inbound ?? (stock.size ? 0 : null), fnsku: l.fnsku ?? stock.get(l.sku)?.fnsku ?? null, image: l.image }));
      await saveListings(rows, complete);
      await setMeta('listingsError', null);
    } catch (e: any) { logger.warn({ err: e?.message }, 'Amazon: listings not read'); await setMeta('listingsError', String(e?.message || e)).catch(() => undefined); }
    finally { refreshing = null; }
  })();
  return { started: true };
}

let index: { ix: ListingIndex<Listing>; bySku: Map<string, Listing> } | null = null;
async function listingIndex() {
  if (!index) {
    const rows = (await q(`SELECT sku, asin, ean, name, price::float AS price, quantity, channel, status, "fbaAvailable", "fbaInbound", fnsku, image FROM amazon_listings`)) as Listing[];
    index = { ix: new ListingIndex(rows), bySku: new Map(rows.map(r => [r.sku, r])) };
  }
  return index;
}

// ── Status ─────────────────────────────────────────────────────────────────
export async function status() {
  const [pagesInfo, settings, info, error, lastTest, [c]] = await Promise.all([getMeta('pagesInfo'), getSettings(), getMeta('listingsInfo'), getMeta('listingsError'), getMeta('lastTest'), q(`SELECT COUNT(*)::int AS n FROM amazon_listings`)]);
  return { settings, environment: amz.environment(), missingKeys: amz.missingKeys(), liveAllowed: amz.liveAllowed(), listingAllowed: amz.listingAllowed(), connected: !amz.missingKeys().length && amz.environment() === 'production',
    listings: c?.n ?? 0, listingsInfo: info, listingsError: error, refreshing: !!refreshing, checkingBrands: running(), pagesInfo, lastTest };
}
export async function testConnection() {
  let r: { ok: boolean; message: string };
  try {
    const list = await amz.participations();
    const india = list.find((p: any) => p.id === amz.MARKETPLACE_ID);
    if (amz.environment() === 'sandbox') r = { ok: true, message: "Keys work. This is Amazon's test (sandbox) mode, so your own account is not read yet" };
    else if (!india) r = { ok: false, message: 'Keys work, but this account does not sell on amazon.in' };
    else r = { ok: india.active, message: india.active ? `Connected to ${india.store ?? 'your store'} on amazon.in` : `Connected to ${india.store ?? 'amazon.in'}, but selling is not active` };
  } catch (e: any) { r = { ok: false, message: String(e?.message || e) }; }
  const out = { ...r, at: new Date().toISOString() };
  await setMeta('lastTest', out);
  return out;
}

// ── ERP stock against Amazon ───────────────────────────────────────────────
const productsSql = `SELECT p.id, p.model, p.brand, p.ean, c.name AS category, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, ${sellableStockSql('p')}::int AS stock, l.sku AS "linkedSku", l.asin AS "linkedAsin", l.name AS "linkedName", sp.price::float AS "ourPrice"
  FROM products p LEFT JOIN product_categories c ON c.id=p."categoryId" LEFT JOIN amazon_links l ON l."productId"=p.id LEFT JOIN spec_prices sp ON sp."productId"=p.id WHERE p."isDeleted"=false`;
const view = (l: Listing) => ({ sku: l.sku, asin: l.asin, name: l.name, price: l.price, status: l.status, channel: l.channel, fbaAvailable: l.fbaAvailable, fbaInbound: l.fbaInbound, fnsku: l.fnsku, image: l.image });

function matchesOf(p: any, ix: ListingIndex<Listing>, taken: Map<string, string>) {
  return ix.find(p).filter(m => !taken.has(m.item.sku) || taken.get(m.item.sku) === p.id)
    // Live offers first among equally good matches.
    .sort((a, b) => Number(b.v.verdict === 'same') - Number(a.v.verdict === 'same') || Number(b.item.status === 'Active') - Number(a.item.status === 'Active'));
}

const pageView = (g: any) => (g ? { asin: g.asin, name: g.name, image: g.image, productType: g.productType, foundBy: g.foundBy, position: g.position, verdict: g.verdict, note: g.note, permission: g.permission, message: g.message, link: g.link, openedAt: g.openedAt, checkedAt: g.checkedAt, price: g.price ?? null } : null);
export async function stock() {
  const [products, brands, { ix, bySku }, info] = await Promise.all([q(`SELECT * FROM (${productsSql}) t WHERE t.stock > 0 ORDER BY t.brand, t.model`), q(`SELECT * FROM amazon_brands`), listingIndex(), getMeta('listingsInfo')]);
  const [linked, found] = await Promise.all([q(`SELECT "productId", sku FROM amazon_links`), q(`SELECT g.*, a.price::float AS price FROM amazon_pages g LEFT JOIN amazon_prices a ON a.asin=g.asin`)]);
  const pageOf = new Map(found.map(f => [f.productId, f]));
  const taken = new Map<string, string>(linked.map(l => [l.sku, l.productId]));
  const brandOf = new Map(brands.map(b => [b.brandKey, b.status]));
  return { listingsAt: info?.at ?? null, known: bySku.size > 0, products: products.map(p => {
    const base = { productId: p.id, model: p.model, brand: p.brand, ean: p.ean, category: p.category, stock: Number(p.stock), brandStatus: brandOf.get(key(p.brand)) ?? 'unknown', mrp: p.mrp ?? null, cost: p.cost ?? null, ourPrice: p.ourPrice ?? null, page: pageView(pageOf.get(p.id)) };
    if (p.linkedSku) {
      const l = bySku.get(p.linkedSku);
      return { ...base, state: 'fixed', listing: l ? view(l) : { sku: p.linkedSku, asin: p.linkedAsin, name: p.linkedName, price: null, status: bySku.size ? 'Not found' : null, channel: 'fba', fbaAvailable: null, fbaInbound: null, fnsku: null, image: null }, options: [] };
    }
    const m = matchesOf(p, ix, taken);
    const same = m.filter(r => r.v.verdict === 'same');
    return { ...base, state: same.length ? 'listed' : m.length ? 'check' : 'none', listing: same.length ? view(same[0].item) : null,
      options: m.slice(0, 6).map(r => ({ ...view(r.item), same: r.v.verdict === 'same', note: r.v.problem })) };
  }) };
}

/** Fix the listing a product always uses. */
export async function fixListing(productId: string, sku: string, userId: string | null) {
  const { bySku } = await listingIndex();
  const l = bySku.get(sku);
  if (!l) throw new Error('That SKU is not among your Amazon listings');
  const [p] = await q(`SELECT id FROM products WHERE id=$1 AND "isDeleted"=false`, productId);
  if (!p) throw new Error('ERP product not found');
  const [other] = await q(`SELECT p.model FROM amazon_links a JOIN products p ON p.id=a."productId" WHERE a.sku=$1 AND a."productId"<>$2`, sku, productId);
  if (other) throw new Error(`That listing is already used for ${other.model}`);
  await x(`INSERT INTO amazon_links ("productId", sku, asin, name, "linkedBy", "linkedAt") VALUES ($1,$2,$3,$4,$5,now())
           ON CONFLICT ("productId") DO UPDATE SET sku=EXCLUDED.sku, asin=EXCLUDED.asin, name=EXCLUDED.name, "linkedBy"=EXCLUDED."linkedBy", "linkedAt"=now()`, productId, l.sku, l.asin, l.name, userId);
  return { ok: true };
}
export async function unfix(productId: string) { await x(`DELETE FROM amazon_links WHERE "productId"=$1`, productId); return { ok: true }; }

/** The sure matches: products that have exactly one matching Amazon page. Two different pages: the admin chooses. */
export async function sureMatches(): Promise<Map<string, string>> {
  const { products } = await stock();
  const claims = new Map<string, string[]>();
  for (const p of products) {
    if (p.state !== 'listed') continue;
    const same = (p.options as any[]).filter(o => o.same);
    if (new Set(same.map(o => o.asin ?? o.sku)).size === 1) claims.set(same[0].sku, [...(claims.get(same[0].sku) ?? []), p.productId]);
  }
  return new Map([...claims].filter(([, ids]) => ids.length === 1).map(([sku, ids]) => [ids[0], sku]));
}
/** Fixes the matches the admin ticked, exactly as they were shown. One that has changed since is left out. */
export async function fixAll(userId: string | null, items: { productId: string; sku: string }[]) {
  const sure = await sureMatches();
  let fixed = 0, changed = 0;
  for (const i of items.slice(0, 3000)) if (sure.get(i.productId) === i.sku) { await fixListing(i.productId, i.sku, userId); fixed++; } else changed++;
  return { fixed, changed };
}

// ── Brands ─────────────────────────────────────────────────────────────────
export const BRAND_STATUS = ['ok', 'approval', 'blocked', 'mixed', 'unknown'];
export async function brands() {
  const { products } = await stock();
  const saved = new Map((await q(`SELECT * FROM amazon_brands`)).map(b => [b.brandKey, b]));
  const out = new Map<string, any>();
  for (const p of products) {
    const k = key(p.brand); const s = saved.get(k);
    const b = out.get(k) ?? { brand: p.brand, products: 0, units: 0, listed: 0, status: s?.status ?? 'unknown', note: s?.note ?? null, source: s?.source ?? null, checkedAt: s?.checkedAt ?? null, sampleEan: null as string | null };
    b.products++; b.units += p.stock; if (p.state === 'fixed' || p.state === 'listed') b.listed++;
    if (!b.sampleEan && validBarcode(p.ean)) b.sampleEan = p.ean;
    out.set(k, b);
  }
  return [...out.values()].sort((a, b) => b.units - a.units);
}
export async function setBrand(brand: string, st: string, note: string | null, source: 'manual' | 'amazon' = 'manual') {
  if (!key(brand)) throw new Error('Which brand?');
  if (!BRAND_STATUS.includes(st)) throw new Error('Unknown status');
  if (st === 'unknown') await x(`DELETE FROM amazon_brands WHERE "brandKey"=$1`, key(brand));
  else await x(`INSERT INTO amazon_brands ("brandKey", status, note, source, "checkedAt") VALUES ($1,$2,$3,$4,now())
                ON CONFLICT ("brandKey") DO UPDATE SET status=EXCLUDED.status, note=EXCLUDED.note, source=EXCLUDED.source, "checkedAt"=now()`, key(brand), st, note ? String(note).slice(0, 300) : null, source);
  return { ok: true };
}

// ── Finding the right Amazon page for a product ────────────────────────────
const searchText = (model: string, brand: string) => (model.toLowerCase().includes(brand.toLowerCase()) ? model : `${brand} ${model}`).replace(/[()|,]/g, ' ').replace(/\s+/g, ' ').trim();

const memLabel = (name: string) => { const m = memOf(name); return m.storage ? (m.ram ? `${m.ram} GB + ${m.storage} GB` : `${m.storage} GB`) : null; };
/** The same words without the parts sellers write in many ways (colour, "5G", extras). */
const shortText = (model: string, brand: string) => searchText(model.replace(/\([^()]*\)/g, ' ').replace(/\b[45]g\b/gi, ' '), brand);

/**
 * Amazon's pages for a product. by = "ean": the barcode only, "name": the words only. Without it the
 * barcode is tried first, and the name only when the barcode finds no page that fits.
 */
export async function findPages(productId: string, o: { words?: string; by?: 'ean' | 'name'; token?: string; noPermission?: boolean } = {}) {
  const [p] = await q(`SELECT * FROM (${productsSql}) t WHERE t.id=$1`, productId);
  if (!p) throw new Error('ERP product not found');
  const typed = String(o.words ?? '').trim();
  const text = typed || searchText(p.model, p.brand);
  const ean = validBarcode(p.ean) ? String(p.ean).trim() : null;
  const byEan = ean && !typed && !o.token && o.by !== 'name' ? await amz.searchCatalogue({ ean }) : [];
  const eanAsins = new Set(byEan.map(c => c.asin));
  const look = (c: amz.CatalogueItem) => judge(p, { name: c.name, brand: c.brand, ean: eanAsins.has(c.asin) ? p.ean : c.ean });
  const fits = byEan.filter(c => look(c).verdict === 'same');
  // Several pages carry the barcode: Amazon's search order decides between them, so the name is searched as well.
  const wantName = o.by === 'name' || !!typed || !!o.token || (o.by !== 'ean' && fits.length !== 1);
  let byName: amz.CatalogueItem[] = [], next: string | null = null;
  if (wantName) {
    ({ items: byName, next } = await amz.cataloguePage({ keywords: text, token: o.token }));
    const short = shortText(p.model, p.brand);
    if (!typed && !o.token && !fits.length && short !== text && !byName.some(c => look(c).verdict === 'same')) {
      const more = await amz.searchCatalogue({ keywords: short });
      byName = [...byName, ...more.filter(m => !byName.some(c => c.asin === m.asin))];
    }
  }
  // Amazon's own order is kept: the page Amazon shows first is offered first.
  const all = [...byName, ...byEan.filter(c => !byName.some(n => n.asin === c.asin))];
  const rows = all.map((c, i) => {
    const v = look(c);
    return { asin: c.asin, name: c.name, brand: c.brand, image: c.image, productType: c.productType, position: byName.includes(c) && !o.token ? i + 1 : null, barcode: eanAsins.has(c.asin), memory: memLabel(c.name), colour: baseColours(c.name)[0] ?? null,
      verdict: v.verdict, note: v.problem, permission: null as amz.Permission | null };
  });
  // Whether we may sell there matters only for listing; Market Prices only needs the page (noPermission).
  if (!o.noPermission) for (const r of rows.filter(r => r.verdict !== 'no').slice(0, 6)) r.permission = await amz.permission(r.asin).catch(() => null);
  const good = rows.filter(r => r.verdict === 'same' && r.permission?.status === 'ok');
  const best = good.find(r => r.barcode) ?? good[0] ?? null;
  // Same product first, then the ones to check, the rest last. Within a group the barcode, then Amazon's order.
  const order = { same: 0, maybe: 1, no: 2 };
  return { product: { productId: p.id, model: p.model, brand: p.brand, ean: p.ean, stock: Number(p.stock), mrp: p.mrp }, searched: text, by: byName.length || !byEan.length ? (byEan.length ? 'both' : 'name') : 'ean', eanFound: byEan.length, eanUsable: !!ean, next,
    suggested: best?.asin ?? null, results: rows.sort((a, b) => order[a.verdict] - order[b.verdict] || Number(b.barcode) - Number(a.barcode)) };
}

// ── Adding our offer ───────────────────────────────────────────────────────
/** The shop's own SKU style: the product name, at most 40 characters. */
export async function skuFor(model: string, asin: string): Promise<string> {
  const base = model.replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  const { bySku } = await listingIndex();
  if (!bySku.has(base)) return base;
  for (let i = 0; i < 20; i++) { const s = `${base.slice(0, 40 - asin.length - 1 - (i ? 3 : 0)).trim()} ${asin}${i ? `-${i}` : ''}`; if (!bySku.has(s)) return s; }
  throw new Error('Could not make a new SKU for this product');
}

export async function offer(b: { productId: string; asin: string; price: number; productType?: string | null; send: boolean; belowCost?: boolean; battery?: string | null; batteryInfo?: any }, userId: string | null) {
  const [p] = await q(`SELECT * FROM (${productsSql}) t WHERE t.id=$1`, b.productId);
  if (!p) throw new Error('ERP product not found');
  if (!/^[A-Z0-9]{10}$/.test(b.asin)) throw new Error('Choose an Amazon page first');
  const price = Math.round(Number(b.price) * 100) / 100;
  if (!(price >= 1)) throw new Error('Enter the selling price');
  if (p.mrp > 0 && price > p.mrp) throw new Error(`Price is above the MRP in the ERP (₹${p.mrp})`);
  const { bySku } = await listingIndex();
  const mine = [...bySku.values()].find(l => l.asin === b.asin);
  if (mine) throw new Error(`You already have a listing on this page (SKU "${mine.sku}"). Use "Choose listing" instead of making a second one`);
  const low = p.cost > 0 && price < p.cost;
  if (b.send && low && !b.belowCost) throw new Error(`Price is below cost (₹${p.cost}). Confirm that this is right`);
  const perm = await amz.permission(b.asin);
  if (perm.status !== 'ok') throw new Error(`Amazon does not let you sell here yet: ${perm.message ?? 'approval needed'}`);
  const battery = amz.BATTERY.find(v => v === b.battery);
  if (!battery) throw new Error('Say whether this product has a battery');
  let info: amz.BatteryInfo | null = null;
  if (battery !== 'none') {
    const i = b.batteryInfo ?? {};
    info = { wh: Number(i.wh), grams: Number(i.grams), count: Number(i.count), cells: Number(i.cells) };
    if (!(info.wh > 0 && info.wh <= 1000 && info.grams > 0 && info.grams <= 20000)) throw new Error('Fill in the watt-hours and the weight of the battery');
    // Real lithium-ion gives at most about 0.3 Wh per gram. More than that means a wrong number, often on Amazon's own page.
    if (info.wh / info.grams > 0.4) throw new Error(`${info.wh} watt-hours cannot come from a battery of ${info.grams} g. Check both numbers with the box`);
    if (![info.count, info.cells].every(n => Number.isInteger(n) && n >= 1 && n <= 100)) throw new Error('Fill in how many batteries and cells there are');
  }
  const sku = await skuFor(p.model, b.asin);
  const o = { sku, asin: b.asin, price, mrp: Number(p.mrp) > 0 ? Number(p.mrp) : null, battery, info, productType: /^[A-Z0-9_]{2,60}$/.test(b.productType ?? '') ? b.productType! : null, channelCode: 'AMAZON_IN' };
  if (!o.mrp) throw new Error('Amazon India needs the MRP. Fill it in Product Master first');
  const check = await amz.putOffer(o, true);
  if (check.status !== 'VALID') return { sent: false, valid: false, sku, belowCost: low, problems: check.problems.length ? check.problems : [`Amazon answered ${check.status || 'nothing'}`] };
  if (!b.send) return { sent: false, valid: true, sku, belowCost: low, problems: [] };
  const r = await amz.putOffer(o, false);
  if (r.status !== 'ACCEPTED') return { sent: false, valid: false, sku, belowCost: low, problems: r.problems.length ? r.problems : [`Amazon answered ${r.status || 'nothing'}`] };
  await x(`INSERT INTO amazon_listings (sku, asin, ean, name, price, channel, status) VALUES ($1,$2,$3,$4,$5,'fba','New') ON CONFLICT (sku) DO NOTHING`, sku, b.asin, p.ean, p.model, price);
  index = null;
  await fixListing(b.productId, sku, userId);
  await x(`INSERT INTO amazon_sync_log ("runId", "productId", sku, name, status, reason, dry, "createdBy") VALUES (gen_random_uuid()::text,$1,$2,$3,'listed',$4,false,$5)`, b.productId, sku, p.model, `New offer on ${b.asin} at ₹${price}, battery: ${battery}${info ? ` ${info.wh} Wh, ${info.grams} g, ${info.count} battery, ${info.cells} cells` : ''}`, userId);
  logger.info({ sku, asin: b.asin }, 'Amazon: new offer sent');
  return { sent: true, valid: true, sku, belowCost: low, problems: [] };
}
