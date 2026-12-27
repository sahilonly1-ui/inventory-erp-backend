/**
 * ERP → Amazon stock sync for the products the admin has linked.
 *
 * Safety model
 *  - Only confirmed links are touched, and only listings the shop ships itself.
 *    FBA stock is never written.
 *  - Amazon quantity = ERP sellable − units in unshipped Amazon orders − units kept back.
 *  - A run is a dry run unless asked otherwise. A real run also needs AMAZON_ENV=production
 *    and AMAZON_ALLOW_LIVE=yes on the server. There is no automatic run.
 *  - If orders or listings cannot be read, the whole run stops before anything is sent.
 *  - Prices are never changed: Amazon's price is only shown.
 */
import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import { suggest, isExact, VariantLite } from '../shopify/match';
import * as amz from './client';
import { channelOf, decideStock, openUnits, tooManyZeros, validBarcode } from './rules';

const q = (sql: string, ...p: unknown[]): Promise<any[]> => prisma.$queryRawUnsafe(sql, ...p) as Promise<any[]>;
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

// ── Settings ───────────────────────────────────────────────────────────────
export interface Settings { buffer: number }
// One unit is kept back by default: the last piece can also sell in the showroom or on the website.
const DEFAULTS: Settings = { buffer: 1 };
async function getMeta(key: string) { return (await q(`SELECT value FROM amazon_settings WHERE key=$1`, key))[0]?.value ?? null; }
async function setMeta(key: string, value: unknown) {
  await x(`INSERT INTO amazon_settings (key, value, "updatedAt") VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, "updatedAt"=now()`, key, JSON.stringify(value));
}
export const getSettings = async (): Promise<Settings> => ({ ...DEFAULTS, ...((await getMeta('settings')) ?? {}) });
export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = await getSettings();
  if (patch.buffer !== undefined) {
    const n = Number(patch.buffer);
    if (!Number.isInteger(n) || n < 0 || n > 20) throw new Error('Units kept back must be a whole number from 0 to 20');
    next.buffer = n;
  }
  await setMeta('settings', next);
  return next;
}

// ── Status ─────────────────────────────────────────────────────────────────
let running = false;
export async function status() {
  const [settings, [c], lastRun, lastTest] = await Promise.all([getSettings(), q(`SELECT COUNT(*)::int AS n FROM amazon_links`), getMeta('lastRun'), getMeta('lastTest')]);
  return { settings, environment: amz.environment(), missingKeys: amz.missingKeys(), liveAllowed: amz.liveAllowed(), linked: c?.n ?? 0, lastRun, lastTest, running };
}

/** Asks Amazon which stores the keys belong to. Changes nothing. */
export async function testConnection() {
  const environment = amz.environment();
  let r: { ok: boolean; message: string };
  try {
    const list = await amz.participations();
    const india = list.find((p: any) => p.id === amz.MARKETPLACE_ID);
    if (environment === 'sandbox') r = { ok: true, message: "Keys work. This is Amazon's test (sandbox) mode, so the answer is Amazon's sample and not your account" };
    else if (!india) r = { ok: false, message: 'Keys work, but this account does not sell on amazon.in' };
    else if (!india.active) r = { ok: false, message: `Connected to ${india.store ?? 'amazon.in'}, but selling is not active` };
    else r = { ok: true, message: `Connected to ${india.store ?? 'your store'} on amazon.in${india.suspended ? '. Amazon says some listings are suspended' : ''}` };
  } catch (e: any) { r = { ok: false, message: String(e?.message || e) }; }
  const out = { ...r, environment, at: new Date().toISOString() };
  await setMeta('lastTest', out);
  return out;
}

// ── Listings ───────────────────────────────────────────────────────────────
type Catalogue = Awaited<ReturnType<typeof amz.allListings>> & { at: number };
let cache: Catalogue | null = null;
let reading: Promise<Catalogue> | null = null;
export function forgetCache() { cache = null; }
async function catalogue(fresh = false): Promise<Catalogue> {
  if (!fresh && cache && Date.now() - cache.at < 10 * 60_000) return cache;
  if (!reading) reading = amz.allListings().then(r => (cache = { ...r, at: Date.now() })).finally(() => { reading = null; });
  return reading;
}
const merchantQty = (l: amz.Listing) => l.fulfillment.find(f => f.fulfillmentChannelCode === 'DEFAULT')?.quantity ?? null;

const productsSql = `SELECT p.id, p.model, p.sku, p.brand, p.ean, p."isDeleted" AS deleted, ${sellableStockSql('p')}::int AS stock,
    l.sku AS "linkedSku", l.name AS "linkedName", l.asin AS "linkedAsin", l."syncStock"
  FROM products p LEFT JOIN amazon_links l ON l."productId"=p.id
  WHERE p."isDeleted"=false OR l."productId" IS NOT NULL ORDER BY p.brand, p.model`;

/** ERP products with their link or the likely Amazon listing, for the Link products tab. */
export async function candidates(fresh = false) {
  const [cat, products] = await Promise.all([catalogue(fresh), q(productsSql)]);
  const bySku = new Map(cat.listings.map(l => [l.sku, l]));
  const taken = new Set(products.filter(p => p.linkedSku).map(p => String(p.linkedSku)));
  const list: VariantLite[] = cat.listings.map(l => ({ variantId: l.sku, sku: l.sku, displayName: l.name, productTitle: l.name, vendor: l.brand, barcodes: l.barcodes }));
  const view = (l: amz.Listing) => ({ sku: l.sku, asin: l.asin, name: l.name, channel: channelOf(l.fulfillment), quantity: merchantQty(l), price: l.price, buyable: l.status.includes('BUYABLE'), problems: l.problems });
  return {
    readAt: cat.at, complete: cat.complete, listings: cat.listings.map(l => ({ ...view(l), linked: taken.has(l.sku) })),
    products: products.map(p => {
      const l = p.linkedSku ? bySku.get(p.linkedSku) : null;
      return {
        productId: p.id, model: p.model, brand: p.brand, ean: p.ean, stock: p.deleted ? 0 : Number(p.stock), deleted: !!p.deleted,
        linked: p.linkedSku ? { ...(l ? view(l) : { sku: p.linkedSku, asin: p.linkedAsin, name: p.linkedName ?? p.linkedSku, channel: 'unknown', quantity: null, price: null, buyable: false, problems: [] }), missing: !l, syncStock: !!p.syncStock } : null,
        suggestions: p.linkedSku ? [] : suggest(p, list, 3, taken).map(s => ({ ...s, exact: isExact(s), ...view(bySku.get(s.variantId)!) })),
      };
    }),
  };
}

export async function link(productId: string, sku: string, userId: string | null) {
  if (!sku) throw new Error('Choose an Amazon listing');
  const [p] = await q(`SELECT id FROM products WHERE id=$1 AND "isDeleted"=false`, productId);
  if (!p) throw new Error('ERP product not found');
  const l = cache?.listings.find(i => i.sku === sku) ?? (await amz.listingsBySku([sku])).get(sku);
  if (!l) throw new Error('That SKU is not in your Amazon account');
  const [other] = await q(`SELECT p.model FROM amazon_links a JOIN products p ON p.id=a."productId" WHERE a.sku=$1 AND a."productId"<>$2`, sku, productId);
  if (other) throw new Error(`That listing is already linked to ${other.model}. Unlink it there first`);
  await x(`INSERT INTO amazon_links ("productId", sku, asin, name, "linkedBy", "linkedAt") VALUES ($1,$2,$3,$4,$5,now())
           ON CONFLICT ("productId") DO UPDATE SET sku=EXCLUDED.sku, asin=EXCLUDED.asin, name=EXCLUDED.name, "linkedBy"=EXCLUDED."linkedBy", "linkedAt"=now()`,
    productId, l.sku, l.asin, l.name, userId);
  return { ok: true };
}
export async function unlink(productId: string) { await x(`DELETE FROM amazon_links WHERE "productId"=$1`, productId); return { ok: true }; }
export async function setSyncStock(productId: string, on: boolean) { await x(`UPDATE amazon_links SET "syncStock"=$2 WHERE "productId"=$1`, productId, on); return { ok: true }; }

/** Links products that have exactly one exact match which no other product also claims. */
export async function linkExact(userId: string | null) {
  const { products } = await candidates();
  const claims = new Map<string, string[]>();
  for (const p of products) {
    if (p.linked || p.deleted) continue;
    const ex = p.suggestions.filter(s => s.exact);
    if (ex.length === 1) claims.set(ex[0].sku, [...(claims.get(ex[0].sku) ?? []), p.productId]);
  }
  let linked = 0;
  for (const [sku, ids] of claims) if (ids.length === 1) { await link(ids[0], sku, userId); linked++; }
  return { linked };
}

// ── In stock, not on Amazon ────────────────────────────────────────────────
export async function notListed() {
  const rows = await q(`SELECT * FROM (${productsSql}) t WHERE t."linkedSku" IS NULL AND t.stock > 0 AND t.deleted=false`);
  return rows.map(p => ({ productId: p.id, model: p.model, brand: p.brand, ean: p.ean, stock: Number(p.stock), barcodeOk: validBarcode(p.ean) }));
}
/** Is the product already in Amazon's catalogue? Then it can be offered on that page. Read only. */
export async function checkCatalogue(productIds: string[]) {
  const ids = [...new Set(productIds)].slice(0, 20);
  if (!ids.length) throw new Error('Choose some products first');
  const rows = await q(`SELECT id, ean FROM products WHERE id = ANY($1::text[])`, ids);
  const ok = rows.filter(r => validBarcode(r.ean));
  // Amazon may return an EAN with leading zeros, so they are ignored when comparing.
  const bare = (s: string) => String(s).trim().replace(/^0+/, '');
  const found = ok.length ? await amz.catalogueByEan([...new Set(ok.map(r => String(r.ean).trim()))]) : [];
  return rows.map(r => ({ productId: r.id, checked: ok.includes(r), matches: ok.includes(r) ? found.filter(f => f.eans.some(e => bare(e) === bare(r.ean))).map(f => ({ asin: f.asin, name: f.name, brand: f.brand })) : [] }));
}

// ── Run ────────────────────────────────────────────────────────────────────
export interface RunOptions { dry: boolean; check?: boolean; confirmZeros?: boolean; userId: string | null }
interface Row { productId: string; sku: string; name: string; oldValue: number | null; newValue: number | null; status: string; reason: string; productType?: string | null }
const CHECK_MAX = 20;   // Amazon checks about one change per second

export async function run(o: RunOptions) {
  if (running) throw new Error('A run is already going, wait for it to finish');
  if (!o.dry && !amz.liveAllowed()) throw new Error('Real updates are locked on the server. Only dry runs are possible until AMAZON_ALLOW_LIVE is set');
  running = true;
  try { return await runOnce(o); } finally { running = false; }
}

async function runOnce(o: RunOptions) {
  const started = Date.now();
  const runId = crypto.randomUUID();
  const { buffer } = await getSettings();
  const readLinks = () => q(`SELECT l.*, p.model, p."isDeleted", ${sellableStockSql('p')}::int AS sellable FROM amazon_links l JOIN products p ON p.id=l."productId" ORDER BY p.model`);
  const first = await readLinks();
  if (!first.length) throw new Error('Link some products first');
  // Read first, all of it. Any failure ends the run here with nothing sent.
  const [listings, orders] = [await amz.listingsBySku(first.map(l => l.sku)), openUnits(await amz.openOrders())];
  // Reading Amazon can take a minute: take the ERP figures again now, so they are the newest of all.
  const links = await readLinks();

  const rows: Row[] = [];
  for (const l of links) {
    const row: Row = { productId: l.productId, sku: l.sku, name: l.model, oldValue: null, newValue: null, status: 'skipped', reason: '' };
    const a = listings.get(l.sku);
    if (!l.syncStock) continue;
    rows.push(row);
    if (!a) { row.status = 'failed'; row.reason = 'This SKU is not in your Amazon account any more. Link it again'; continue; }
    const sellable = l.isDeleted ? 0 : Number(l.sellable);
    const open = orders.get(l.sku) ?? 0;
    row.oldValue = merchantQty(a);
    const d = decideStock({ erpSellable: sellable, openOrders: open, buffer, channel: channelOf(a.fulfillment), current: row.oldValue });
    if (d.action === 'none') { row.status = 'same'; row.newValue = row.oldValue; row.reason = 'Already correct'; continue; }
    if (d.action === 'skip') { row.reason = d.reason; continue; }
    if (!a.productType) { row.reason = 'Amazon gave no product type for this listing'; continue; }
    row.newValue = d.target; row.status = 'planned'; row.productType = a.productType;
    row.reason = `ERP ${sellable}${l.isDeleted ? ' (deleted in ERP)' : ''}${open ? `, ${open} in open Amazon orders` : ''}${buffer ? `, ${buffer} kept back` : ''}`;
  }
  const plan = rows.filter(r => r.status === 'planned');

  const zeros = tooManyZeros(plan.map(r => ({ from: r.oldValue, to: r.newValue! })), rows.length);
  if (!o.dry && zeros && !o.confirmZeros) throw new Error('This would take many listings off sale at once, so nothing was sent. Check the dry run, then confirm');

  if (o.dry && o.check) {
    for (const r of plan.slice(0, CHECK_MAX)) {
      try {
        const v = await amz.setQuantity(r.sku, r.productType!, r.newValue!, true);
        r.reason += v.status === 'VALID' ? ' · Amazon would accept it' : ` · Amazon would refuse it: ${v.problems[0] ?? v.status}`;
        if (v.status !== 'VALID') r.status = 'refused';
      } catch (e: any) { r.reason += ` · could not be checked: ${e?.message}`; }
    }
  }
  if (!o.dry) {
    for (const r of plan) {
      try {
        const v = await amz.setQuantity(r.sku, r.productType!, r.newValue!, false);
        // ACCEPTED means Amazon will process it, which can take a few minutes.
        r.status = v.status === 'ACCEPTED' ? 'sent' : 'failed';
        if (r.status === 'failed') r.reason += ` · ${v.problems[0] ?? v.status}`;
      } catch (e: any) { r.status = 'failed'; r.reason += ` · ${e?.message}`; }
    }
    forgetCache();
  }

  if (rows.length) {
    await x(`INSERT INTO amazon_sync_log ("runId", "productId", sku, name, "oldValue", "newValue", status, reason, dry, "createdBy")
             SELECT $1, r."productId", r.sku, r.name, r."oldValue", r."newValue", r.status, r.reason, $3, $4
             FROM jsonb_to_recordset($2::jsonb) AS r("productId" text, sku text, name text, "oldValue" int, "newValue" int, status text, reason text)
             WHERE r.status <> 'same'`, runId, JSON.stringify(rows), o.dry, o.userId);
    await x(`DELETE FROM amazon_sync_log WHERE "createdAt" < now() - interval '90 days'`);
  }
  const n = (s: string) => rows.filter(r => r.status === s).length;
  const summary = { runId, dry: o.dry, at: new Date().toISOString(), linked: rows.length, planned: n('planned'), sent: n('sent'), same: n('same'), skipped: n('skipped'), failed: n('failed') + n('refused'), manyZeros: zeros, ms: Date.now() - started };
  await setMeta('lastRun', summary);
  logger.info(summary, 'Amazon stock run finished');
  return { ...summary, rows: rows.map(({ productType: _p, ...r }) => r) };
}

export async function history(limit = 300) {
  return q(`SELECT id, "runId", sku, name, "oldValue", "newValue", status, reason, dry, "createdAt" FROM amazon_sync_log ORDER BY "createdAt" DESC, name LIMIT $1`, Math.min(1000, Math.max(1, Math.floor(limit) || 300)));
}
