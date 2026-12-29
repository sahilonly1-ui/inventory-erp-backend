/**
 * ERP → Shopify sync: stock and price for products the admin has linked.
 *
 * Safety model
 *  - Only confirmed links are touched. Unlinked Shopify products are never changed.
 *  - Stock: website = ERP sellable stock − units in open (unfulfilled) website orders.
 *    Written with compare-and-set + an idempotency key, so a sale on the website
 *    in the same second, or a retried request, can never produce a wrong figure.
 *  - Price: only brands with a rule, only clean (status ok) readings younger than
 *    maxAgeHours. A rise is applied; every drop is held for the admin (Price approvals).
 *  - Dry run plans and logs everything but changes nothing on Shopify.
 *  - One run at a time. Any failure is logged per product; one bad product never
 *    stops the others.
 */
import crypto from 'crypto';
import { prisma, outsideTransaction } from '../../config/prisma';
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import { STORE_KEYS } from '../pricewatch/stores';
import { gql, installedShops } from './client';
import { SHOPIFY_SCOPES, REQUIRED_SCOPES } from './oauth';
import { brandKey, compareAtFor, decidePrice, websiteMrp, websiteQuantity, usableStatus, SHOWROOM_PIN } from './rules';
import { memOf, familyKey } from './listing.rules';
import { suggest, isExact, linkLooksWrong, linkProblem, VariantLite } from './match';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

// ── Settings ───────────────────────────────────────────────────────────────
export interface Settings {
  shop: string | null;          // which installed store the sync writes to
  locationId: string | null;    // Shopify location that holds the stock
  mode: 'off' | 'live';         // off = nothing automatic; dry runs still work
  stock: boolean;
  price: boolean;
  maxAgeHours: number;
  /** Follow the store price even when the store shows the product out of stock. */
  followOutOfStock: boolean;
}
const DEFAULTS: Settings = { shop: null, locationId: null, mode: 'off', stock: true, price: true, maxAgeHours: 36, followOutOfStock: true };

export async function getSettings(): Promise<Settings> {
  const [r] = await q(`SELECT value FROM shopify_settings WHERE key='settings'`);
  return { ...DEFAULTS, ...(r?.value ?? {}) };
}
export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const cur = await getSettings();
  const next: Settings = { ...cur };
  if (patch.shop !== undefined) {
    const shops = (await installedShops()).map(s => s.shop);
    if (patch.shop !== null && !shops.includes(patch.shop)) throw new Error('That store has not installed the app');
    if (patch.shop !== cur.shop) { next.locationId = null; next.mode = 'off'; } // a new store starts switched off
    next.shop = patch.shop;
  }
  if (patch.locationId !== undefined) next.locationId = patch.locationId;
  if (patch.mode !== undefined) {
    if (!['off', 'live'].includes(patch.mode)) throw new Error('Unknown mode');
    if (patch.mode === 'live' && (!next.shop || !next.locationId)) throw new Error('Choose the store and its location first');
    next.mode = patch.mode;
  }
  if (typeof patch.stock === 'boolean') next.stock = patch.stock;
  if (typeof patch.price === 'boolean') next.price = patch.price;
  if (typeof patch.followOutOfStock === 'boolean') next.followOutOfStock = patch.followOutOfStock;
  if (patch.maxAgeHours !== undefined) {
    const n = Number(patch.maxAgeHours);
    if (!(n >= 1 && n <= 168)) throw new Error('Price age limit must be 1–168 hours');
    next.maxAgeHours = n;
  }
  await x(`INSERT INTO shopify_settings (key, value, "updatedAt") VALUES ('settings', $1::jsonb, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, "updatedAt"=now()`, JSON.stringify(next));
  return next;
}
async function setMeta(key: string, value: unknown) {
  await x(`INSERT INTO shopify_settings (key, value, "updatedAt") VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, "updatedAt"=now()`, key, JSON.stringify(value));
}
async function getMeta<T>(key: string): Promise<T | null> {
  const [r] = await q(`SELECT value FROM shopify_settings WHERE key=$1`, key);
  return (r?.value ?? null) as T | null;
}

// ── Shopify reads ──────────────────────────────────────────────────────────
export interface ShopVariant extends VariantLite {
  inventoryItemId: string; tracked: boolean; available: number | null;
  price: number | null; compareAt: number | null; shopifyProductId: string; status: string; handle?: string | null;
}

async function requireShop(): Promise<Settings & { shop: string }> {
  const s = await getSettings();
  if (!s.shop) throw new Error('No Shopify store chosen yet — install the app and pick the store on the Shopify Sync page');
  return s as Settings & { shop: string };
}

// The Link page reuses one read of the website catalogue for a few minutes, so
// linking, unlinking and switching filters don't re-download every product from
// Shopify each time. The sync itself always reads fresh (fresh: true).
let variantCache: { key: string; at: number; data: Map<string, ShopVariant> } | null = null;
const VARIANT_CACHE_MS = 10 * 60_000;
export function forgetVariantCache() { variantCache = null; }

export async function loadVariants(shop: string, locationId: string | null, opts: { fresh?: boolean; stale?: boolean } = {}): Promise<Map<string, ShopVariant>> {
  const key = `${shop}|${locationId ?? ''}`;
  if (!opts.fresh && variantCache && variantCache.key === key && Date.now() - variantCache.at < VARIANT_CACHE_MS) return variantCache.data;
  // A screen that only shows website prices takes the last copy at once and a new one is read beside it.
  if (opts.stale && variantCache && variantCache.key === key) { loadVariants(shop, locationId, { fresh: true }).catch(() => undefined); return variantCache.data; }
  // Two screens asking at once share one Shopify read.
  if (!inflight || inflight.key !== key) {
    const mine: { key: string; p: Promise<Map<string, ShopVariant>> } = { key, p: null as any };
    mine.p = readVariants(shop, locationId)
      .then(data => { variantCache = { key, at: Date.now(), data }; return data; })
      .finally(() => { if (inflight === mine) inflight = null; });
    inflight = mine;
  }
  return inflight.p;
}
let inflight: { key: string; p: Promise<Map<string, ShopVariant>> } | null = null;
// One array per catalogue read, so cached suggestions can tell the catalogue is unchanged.
const vlists = new WeakMap<Map<string, ShopVariant>, ShopVariant[]>();
function vlistOf(m: Map<string, ShopVariant>) { let a = vlists.get(m); if (!a) { a = [...m.values()]; vlists.set(m, a); } return a; }

async function readVariants(shop: string, locationId: string | null): Promise<Map<string, ShopVariant>> {
  const out = new Map<string, ShopVariant>();
  let after: string | null = null;
  for (let page = 0; page < 60; page++) {
    const d: any = await gql(shop, `query($after: String, $loc: ID!, $withLoc: Boolean!) {
      productVariants(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id sku displayName price compareAtPrice
          barcodes(first: 3) { nodes { value } }
          product { id title vendor status handle }
          inventoryItem { id tracked inventoryLevel(locationId: $loc) @include(if: $withLoc) { quantities(names: ["available"]) { quantity } } }
        }
      } }`, { after, loc: locationId ?? 'gid://shopify/Location/0', withLoc: !!locationId });
    for (const n of d.productVariants.nodes) {
      const lvl = n.inventoryItem?.inventoryLevel;
      out.set(n.id, {
        variantId: n.id, sku: n.sku ?? null, displayName: n.displayName, productTitle: n.product.title, vendor: n.product.vendor ?? null,
        barcodes: (n.barcodes?.nodes ?? []).map((b: any) => b.value),
        inventoryItemId: n.inventoryItem?.id, tracked: !!n.inventoryItem?.tracked,
        // null = not stocked at this location (no inventory level yet)
        available: lvl ? Number(lvl.quantities?.[0]?.quantity ?? 0) : null,
        price: n.price != null ? Number(n.price) : null, compareAt: n.compareAtPrice != null ? Number(n.compareAtPrice) : null,
        shopifyProductId: n.product.id, status: n.product.status, handle: n.product.handle ?? null,
      });
    }
    if (!d.productVariants.pageInfo.hasNextPage) break;
    after = d.productVariants.pageInfo.endCursor;
  }
  return out;
}

/** Units sold on the website that the ERP has not been told about yet (open, not fulfilled). */
async function openOrderUnits(shop: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let after: string | null = null;
  for (let page = 0; page < 20; page++) {
    const d: any = await gql(shop, `query($after: String) {
      orders(first: 50, after: $after, query: "status:open -fulfillment_status:fulfilled") {
        pageInfo { hasNextPage endCursor }
        nodes { cancelledAt lineItems(first: 100) { nodes { unfulfilledQuantity variant { id } } } }
      } }`, { after });
    for (const o of d.orders.nodes) {
      if (o.cancelledAt) continue;
      for (const li of o.lineItems.nodes) {
        if (!li.variant?.id || !(li.unfulfilledQuantity > 0)) continue;
        out.set(li.variant.id, (out.get(li.variant.id) ?? 0) + li.unfulfilledQuantity);
      }
    }
    if (!d.orders.pageInfo.hasNextPage) break;
    after = d.orders.pageInfo.endCursor;
  }
  return out;
}

let locCache: { shop: string; at: number; data: { id: string; name: string; isActive: boolean }[] } | null = null;
export async function locations(shop: string) {
  if (locCache && locCache.shop === shop && Date.now() - locCache.at < 30 * 60_000) return locCache.data;
  const d: any = await gql(shop, `{ locations(first: 20) { nodes { id name isActive } } }`);
  locCache = { shop, at: Date.now(), data: d.locations.nodes };
  return locCache.data;
}

// ── Status ─────────────────────────────────────────────────────────────────
export async function status() {
  const [s, shops, lastRun, lastLiveRun] = await Promise.all([getSettings(), installedShops(), getMeta('lastRun'), getMeta('lastLiveRun')]);
  const cur = shops.find(r => r.shop === s.shop);
  const need = SHOPIFY_SCOPES.split(',');
  const have = new Set(String(cur?.scope ?? '').split(',').map(t => t.trim()).filter(Boolean));
  // write_x implies read_x in Shopify
  const lacks = (sc: string) => !have.has(sc) && !(sc.startsWith('read_') && have.has('write_' + sc.slice(5)));
  const missing = cur ? REQUIRED_SCOPES.filter(lacks) : REQUIRED_SCOPES;
  const optionalMissing = cur ? need.filter(sc => !REQUIRED_SCOPES.includes(sc) && lacks(sc)) : [];
  const [[counts], [holds]] = await Promise.all([
    q(`SELECT COUNT(*)::int AS linked FROM shopify_links WHERE shop=$1`, s.shop ?? ''),
    q(`SELECT COUNT(*)::int AS n FROM shopify_price_holds WHERE status='pending'`),
  ]);
  return {
    settings: s,
    shops: shops.map(r => ({ shop: r.shop, scope: r.scope, updatedAt: r.updatedAt })),
    missingScopes: missing,
    optionalMissingScopes: optionalMissing,
    linked: counts?.linked ?? 0,
    pendingHolds: holds?.n ?? 0,
    belowCost: await belowCostCount(),
    lastRun,
    lastLiveRun,
    running: !!running,
    installUrl: s.shop ? `https://inventory-erp-backend-iplr.onrender.com/auth?shop=${s.shop}` : null,
  };
}

// ── Linking ────────────────────────────────────────────────────────────────
// Suggestions only change when the product's name/EAN/brand or the Shopify catalogue
// changes, so they are kept per product until the next catalogue read.
const sugMemo = new Map<string, { sig: string; list: VariantLite[]; sug: ReturnType<typeof suggest> }>();
function suggestCached(p: { id: string; model: string; sku: string; brand: string; ean?: string | null }, list: VariantLite[]) {
  const sig = `${p.model}|${p.sku}|${p.brand}|${p.ean ?? ''}`;
  const hit = sugMemo.get(p.id);
  if (hit && hit.sig === sig && hit.list === list) return hit.sug;
  const sug = suggest(p, list, 6);
  sugMemo.set(p.id, { sig, list, sug });
  return sug;
}

export async function candidates(opts: { fresh?: boolean } = {}) { const { variantMap: _m, shop: _s, ...rest } = await buildCandidates(opts); return rest; }

async function buildCandidates(opts: { fresh?: boolean } = {}) {
  const s = await requireShop();
  const t0 = Date.now();
  const [variants] = await Promise.all([loadVariants(s.shop, s.locationId, opts), storefrontUrl(s.shop).catch(() => null)]);
  const t1 = Date.now();
  const vlist = vlistOf(variants);
  // Same rule as sellableStockSql(), worked out for every product in one pass
  // (grouped) instead of two sub-queries per product.
  const products = await q(`
    WITH u AS (
      SELECT "productId",
             COUNT(*) FILTER (WHERE "imeiType" = 'NIL' AND status::text = 'IN_STOCK') AS total,
             COUNT(*) FILTER (WHERE status::text <> 'SOLD' AND ("imeiType" IN ('DEMO', 'OPEN_BOX') OR status::text IN ('DEMO', 'OPEN_BOX'))) AS held
      FROM imei_inventory WHERE "isDeleted" = false GROUP BY "productId"),
    sl AS (SELECT "productId", SUM(quantity) AS q FROM stock_levels GROUP BY "productId")
    SELECT p.id, p.model, p.sku, p.brand, p.ean, p."isDeleted" AS deleted, c.name AS category,
           (CASE WHEN COALESCE(u.total, 0) > 0 OR COALESCE(u.held, 0) > 0 THEN u.total ELSE COALESCE(sl.q, 0) END)::int AS stock,
           l."variantId" AS "linkedVariantId", l."syncStock", l."syncPrice",
           (l."verifiedVariantId" IS NOT NULL AND l."verifiedVariantId" = l."variantId") AS verified,
           e."variantId" AS "extraVariantId"
    FROM products p
    LEFT JOIN product_categories c ON c.id=p."categoryId"
    LEFT JOIN shopify_links l ON l."productId"=p.id AND l.shop=$1
    LEFT JOIN shopify_link_extras e ON e."productId"=p.id AND e.shop=$1
    LEFT JOIN u ON u."productId"=p.id
    LEFT JOIN sl ON sl."productId"=p.id
    WHERE p."isDeleted"=false OR l."productId" IS NOT NULL
    ORDER BY p.brand, p.model`, s.shop);
  const taken = new Set<string>(products.filter(p => p.linkedVariantId).map(p => String(p.linkedVariantId)));
  // Other ERP products (other EANs of the same phone) whose stock is added to a website item.
  const extrasOf = new Map<string, { productId: string; model: string; stock: number }[]>();
  for (const p of products) if (p.extraVariantId) extrasOf.set(p.extraVariantId, [...(extrasOf.get(p.extraVariantId) ?? []), { productId: p.id, model: p.model, stock: p.deleted ? 0 : Number(p.stock) }]);
  const mainOf = new Map<string, { productId: string; model: string }>(products.filter(p => p.linkedVariantId).map(p => [String(p.linkedVariantId), { productId: p.id, model: p.model }]));
  // Where a model already is on the website (a product other colours / sizes are linked to): a missing
  // size or colour can be added there as a new variant instead of a second listing.
  const famProduct = new Map<string, { shopifyProductId: string; title: string }>();
  for (const p of products) {
    const v = p.linkedVariantId ? variants.get(p.linkedVariantId) : null;
    if (v) famProduct.set(familyKey(p.brand, p.model), { shopifyProductId: v.shopifyProductId, title: v.productTitle });
  }
  const rows = products.map(p => {
    const linked = p.linkedVariantId ? variants.get(p.linkedVariantId) : null;
    const extra = !p.linkedVariantId && p.extraVariantId ? variants.get(p.extraVariantId) : null;
    const all = p.linkedVariantId || p.extraVariantId ? [] : suggestCached(p, vlist);
    const sug = all.filter(g => !taken.has(g.variantId)).slice(0, 3);
    // Its best match is already linked to another ERP product: say so (instead of "not on the website").
    const t = all.find(g => taken.has(g.variantId) && g.score >= 60);
    const takenBy = t ? products.find(o => String(o.linkedVariantId) === t.variantId) : null;
    return {
      productId: p.id, model: p.deleted ? `${p.model} (deleted in ERP)` : p.model, brand: p.brand, ean: p.ean, category: p.category, stock: p.deleted ? 0 : p.stock, deleted: !!p.deleted,
      /** This product's stock is added to another product's website item (same phone, other EAN). */
      alsoIn: p.extraVariantId && !p.linkedVariantId ? { variantId: p.extraVariantId, name: extra?.displayName ?? '(deleted on Shopify)', main: mainOf.get(p.extraVariantId) ?? null } : null,
      /** The website product of this model, when this size / colour isn't on it yet. */
      addTo: !p.linkedVariantId && !p.extraVariantId && !p.deleted ? famProduct.get(familyKey(p.brand, p.model)) ?? null : null,
      linked: p.linkedVariantId ? { variantId: p.linkedVariantId, name: linked?.displayName ?? '(deleted on Shopify)', missing: !linked, check: !!linked && !p.verified && linkLooksWrong(p.model, linked.displayName, linked.sku), verified: !!p.verified,
        // where the linked item can be opened: Shopify admin (variant page) and the store page
        adminUrl: linked ? `https://admin.shopify.com/store/${s.shop.replace(/\.myshopify\.com$/, '')}/products/${linked.shopifyProductId.split('/').pop()}/variants/${linked.variantId.split('/').pop()}` : null,
        websiteUrl: linked?.handle && storefront?.shop === s.shop ? `${storefront.url}/products/${linked.handle}?variant=${linked.variantId.split('/').pop()}` : null,
        sku: linked?.sku ?? null, barcode: linked?.barcodes?.[0] ?? null, syncStock: p.syncStock, syncPrice: p.syncPrice,
        extras: extrasOf.get(String(p.linkedVariantId)) ?? [],
        /** Website quantity is worked out from this: own stock + the extras' stock. */
        totalStock: (p.deleted ? 0 : Number(p.stock)) + (extrasOf.get(String(p.linkedVariantId)) ?? []).reduce((n, e) => n + e.stock, 0) } : null,
      suggestions: sug.map(g => ({ ...g, name: variants.get(g.variantId)!.displayName, sku: variants.get(g.variantId)!.sku, status: variants.get(g.variantId)!.status })),
      takenMatch: t && takenBy ? { variantId: t.variantId, name: variants.get(t.variantId)?.displayName ?? '', why: t.why, score: t.score, linkedTo: { productId: takenBy.id, model: takenBy.model } } : null,
    };
  });
  logger.info({ shopifyMs: t1 - t0, totalMs: Date.now() - t0, products: products.length, variants: vlist.length }, 'Shopify link candidates built');
  // Every website item for "Choose…" — linked ones say to which ERP product (they can be moved).
  const owner = new Map<string, { productId: string; model: string }>(products.filter(p => p.linkedVariantId).map(p => [String(p.linkedVariantId), { productId: p.id, model: p.model }]));
  // Also what the "Website products" view needs: its product, price, stock, Shopify page and the
  // other ERP products (other EANs) whose stock it counts.
  const adminBase = `https://admin.shopify.com/store/${s.shop.replace(/\.myshopify\.com$/, '')}/products/`;
  const unlinkedVariants = vlist.map(v => ({ variantId: v.variantId, name: v.displayName, sku: v.sku, vendor: v.vendor, status: v.status, barcode: v.barcodes?.[0] ?? null, linkedTo: owner.get(v.variantId) ?? null,
    productId: v.shopifyProductId, product: v.productTitle, price: v.price, available: v.available,
    adminUrl: `${adminBase}${v.shopifyProductId.split('/').pop()}/variants/${v.variantId.split('/').pop()}`,
    extras: (extrasOf.get(v.variantId) ?? []).map(e => ({ productId: e.productId, model: e.model })) }));
  return { products: rows, variants: unlinkedVariants, variantMap: variants, shop: s.shop, shopifyReadAt: variantCache?.at ?? Date.now() };
}

export async function link(productId: string, variantId: string, userId: string | null, move = false) {
  const s = await requireShop();
  if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(variantId)) throw new Error('Not a Shopify variant id');
  const [p] = await q(`SELECT id FROM products WHERE id=$1 AND "isDeleted"=false`, productId);
  if (!p) throw new Error('ERP product not found');
  const cached = variantCache?.data.get(variantId);
  const v = cached
    ? { id: cached.variantId, displayName: cached.displayName, product: { id: cached.shopifyProductId }, inventoryItem: { id: cached.inventoryItemId } }
    : (await gql<any>(s.shop, `query($id: ID!) { productVariant(id: $id) { id displayName product { id } inventoryItem { id } } }`, { id: variantId })).productVariant;
  if (!v) throw new Error('That variant does not exist on Shopify any more');
  const [other] = await q(`SELECT "productId" FROM shopify_links WHERE shop=$1 AND "variantId"=$2 AND "productId"<>$3`, s.shop, variantId, productId);
  const [before] = await q(`SELECT "variantId" FROM shopify_links WHERE "productId"=$1`, productId);
  if (other && !move) throw new Error('That Shopify variant is already linked to another ERP product — unlink it there first');
  // The admin chose to move it: the other ERP product loses its link (it stops syncing until linked again).
  if (other) { await x(`DELETE FROM shopify_links WHERE "productId"=$1`, other.productId); await x(`DELETE FROM shopify_price_holds WHERE "productId"=$1`, other.productId); }
  await x(`INSERT INTO shopify_links ("productId", shop, "variantId", "inventoryItemId", "shopifyProductId", "variantName", "linkedBy", "linkedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,now())
           ON CONFLICT ("productId") DO UPDATE SET shop=EXCLUDED.shop, "variantId"=EXCLUDED."variantId", "inventoryItemId"=EXCLUDED."inventoryItemId",
             "shopifyProductId"=EXCLUDED."shopifyProductId", "variantName"=EXCLUDED."variantName", "linkedBy"=EXCLUDED."linkedBy", "linkedAt"=now(),
             "verifiedVariantId"=NULL, "verifiedBy"=NULL, "verifiedAt"=NULL`,
    productId, s.shop, v.id, v.inventoryItem.id, v.product.id, v.displayName, userId);
  await x(`DELETE FROM shopify_price_holds WHERE "productId"=$1`, productId);
  await x(`DELETE FROM shopify_link_extras WHERE "productId"=$1`, productId);
  if (before?.variantId && before.variantId !== v.id) await promoteExtra(s.shop, before.variantId);
  return { ok: true, name: v.displayName };
}

// ── One website item, more than one ERP product ────────────────────────────
/**
 * The same phone can sit in the ERP under two products (two EANs — an old and a new box, a
 * second import). A website item is linked to ONE ERP product (its price follows that one);
 * the others are attached as "extras": their stock is added to the website quantity.
 */
export async function addExtra(productId: string, variantId: string, userId: string | null) {
  const s = await requireShop();
  const [p] = await q(`SELECT id, model FROM products WHERE id=$1 AND "isDeleted"=false`, productId);
  if (!p) throw new Error('ERP product not found');
  const [main] = await q(`SELECT l."productId", p.model FROM shopify_links l JOIN products p ON p.id=l."productId" WHERE l.shop=$1 AND l."variantId"=$2`, s.shop, variantId);
  if (!main) throw new Error('No ERP product is linked to that website item — link this one to it normally');
  if (main.productId === productId) throw new Error('This product is already the one linked there');
  const [mine] = await q(`SELECT "variantId" FROM shopify_links WHERE "productId"=$1`, productId);
  if (mine) {   // it was linked somewhere itself: that link goes (its extras get a new main product)
    await x(`DELETE FROM shopify_links WHERE "productId"=$1`, productId);
    await x(`DELETE FROM shopify_price_holds WHERE "productId"=$1`, productId);
    await promoteExtra(s.shop, mine.variantId);
  }
  await x(`INSERT INTO shopify_link_extras ("productId", shop, "variantId", "linkedBy", "linkedAt") VALUES ($1,$2,$3,$4,now())
           ON CONFLICT ("productId") DO UPDATE SET shop=EXCLUDED.shop, "variantId"=EXCLUDED."variantId", "linkedBy"=EXCLUDED."linkedBy", "linkedAt"=now()`,
    productId, s.shop, variantId, userId);
  stockChanged(main.productId);   // website quantity = both products' stock, pushed shortly
  return { ok: true, addedTo: main.model };
}

export async function removeExtra(productId: string) {
  const [e] = await q(`SELECT e."variantId", l."productId" AS main FROM shopify_link_extras e LEFT JOIN shopify_links l ON l."variantId"=e."variantId" AND l.shop=e.shop WHERE e."productId"=$1`, productId);
  await x(`DELETE FROM shopify_link_extras WHERE "productId"=$1`, productId);
  if (e?.main) stockChanged(e.main);
  return { ok: true };
}

/** The main link of a website item went: the oldest extra of it becomes the linked product. */
async function promoteExtra(shop: string, variantId: string) {
  const [has] = await q(`SELECT 1 FROM shopify_links WHERE shop=$1 AND "variantId"=$2`, shop, variantId);
  if (has) return;
  const [ex] = await q(`SELECT "productId", "linkedBy" FROM shopify_link_extras WHERE shop=$1 AND "variantId"=$2 ORDER BY "linkedAt" LIMIT 1`, shop, variantId);
  if (!ex) return;
  await x(`DELETE FROM shopify_link_extras WHERE "productId"=$1`, ex.productId);
  await link(ex.productId, variantId, ex.linkedBy ?? null).catch(e => logger.warn({ err: e?.message, variantId }, 'Shopify: could not move an extra product up to the main link'));
}

/**
 * The admin looked at a "Check link" warning and the link is right: don't warn again for this
 * website variant. Linking the product to another variant brings the check back.
 */
export async function verifyLink(productId: string, userId: string | null, ok = true) {
  const n = await x(ok
    ? `UPDATE shopify_links SET "verifiedVariantId"="variantId", "verifiedBy"=$2, "verifiedAt"=now() WHERE "productId"=$1`
    : `UPDATE shopify_links SET "verifiedVariantId"=NULL, "verifiedBy"=NULL, "verifiedAt"=NULL WHERE "productId"=$1`, productId, ...(ok ? [userId] : []));
  if (!n) throw new Error('This product is not linked any more — refresh');
  return { ok: true };
}

export async function unlink(productId: string) {
  const [cur] = await q(`SELECT shop, "variantId" FROM shopify_links WHERE "productId"=$1`, productId);
  await x(`DELETE FROM shopify_links WHERE "productId"=$1`, productId);
  await x(`DELETE FROM shopify_price_holds WHERE "productId"=$1`, productId);
  if (cur) await promoteExtra(cur.shop, cur.variantId);
  return { ok: true };
}

export async function setLinkFlags(productId: string, f: { syncStock?: boolean; syncPrice?: boolean }) {
  if (typeof f.syncStock === 'boolean') await x(`UPDATE shopify_links SET "syncStock"=$2 WHERE "productId"=$1`, productId, f.syncStock);
  if (typeof f.syncPrice === 'boolean') await x(`UPDATE shopify_links SET "syncPrice"=$2 WHERE "productId"=$1`, productId, f.syncPrice);
  return { ok: true };
}

/** Links every product whose only exact match (same EAN, or same name as the website SKU) is free and unclaimed by anyone else. */
export async function linkAllExact(userId: string | null) {
  const { products, variantMap, shop } = await buildCandidates();
  const claims = new Map<string, string[]>();
  for (const p of products) {
    if (p.linked || p.alsoIn) continue;
    const ex = p.suggestions.filter(isExact);
    if (ex.length !== 1) continue; // two exact candidates (e.g. same barcode on two colours): admin decides
    claims.set(ex[0].variantId, [...(claims.get(ex[0].variantId) ?? []), p.productId]);
  }
  let linked = 0, skipped = 0;
  // Uses the variant data just read from Shopify — no call per product, so hundreds link in seconds.
  // ON CONFLICT DO NOTHING: a product or variant linked meanwhile (another tab, a second click) is left as it is.
  for (const [variantId, ids] of claims) {
    if (ids.length !== 1) { skipped += ids.length; continue; } // two ERP products claim one variant: admin decides
    const v = variantMap.get(variantId);
    if (!v?.inventoryItemId) { skipped++; continue; }
    const n = await x(`INSERT INTO shopify_links ("productId", shop, "variantId", "inventoryItemId", "shopifyProductId", "variantName", "linkedBy", "linkedAt")
                       VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT DO NOTHING`,
      ids[0], shop, variantId, v.inventoryItemId, v.shopifyProductId, v.displayName, userId);
    if (n) linked++; else skipped++;
  }
  return { linked, skipped };
}

/** Links many chosen pairs at once (admin ticked them on the Link page). One Shopify read for all. */
export async function linkMany(pairs: { productId: string; variantId: string }[], userId: string | null) {
  const s = await requireShop();
  if (!Array.isArray(pairs) || !pairs.length) throw new Error('Nothing selected');
  if (pairs.length > 2000) throw new Error('Too many at once (max 2000)');
  let variants = await loadVariants(s.shop, s.locationId);
  // Something picked that the cached catalogue doesn't have (added on Shopify meanwhile): read it fresh once.
  if (pairs.some(x => !variants.has(x.variantId))) variants = await loadVariants(s.shop, s.locationId, { fresh: true });
  const seenV = new Set<string>(), seenP = new Set<string>();
  const result = { linked: 0, skipped: 0, problems: [] as { productId: string; reason: string }[] };
  for (const { productId, variantId } of pairs) {
    const skip = (reason: string) => { result.skipped++; result.problems.push({ productId, reason }); };
    if (seenV.has(variantId)) { skip('same website product chosen for two ERP products'); continue; }
    if (seenP.has(productId)) { skip('chosen twice'); continue; }
    seenV.add(variantId); seenP.add(productId);
    const v = variants.get(variantId);
    if (!v?.inventoryItemId) { skip('website product not found'); continue; }
    const n = await x(`INSERT INTO shopify_links ("productId", shop, "variantId", "inventoryItemId", "shopifyProductId", "variantName", "linkedBy", "linkedAt")
                       SELECT $1,$2,$3,$4,$5,$6,$7,now() WHERE EXISTS (SELECT 1 FROM products WHERE id=$1 AND "isDeleted"=false)
                       ON CONFLICT DO NOTHING`,
      productId, s.shop, variantId, v.inventoryItemId, v.shopifyProductId, v.displayName, userId);
    if (n) { result.linked++; await x(`DELETE FROM shopify_link_extras WHERE "productId"=$1`, productId); } else skip('already linked (product or website item)');
  }
  return result;
}

// ── Changes made on Shopify ────────────────────────────────────────────────
/**
 * Compares each variant's price and stock with what was seen last time. A difference the ERP
 * didn't make (no applied sync/approval/listing entry for it since then) was made on Shopify:
 * a stock drop covered by a new website order is logged as "Website order", anything else as
 * "Changed on Shopify" — so History shows hand edits too. Runs on every check (also while the
 * sync is off). The first time a variant is seen it is only remembered.
 */
let detecting: Promise<number> | null = null;
export function detectShopifyChanges(shop: string, variants: Map<string, ShopVariant>) {
  if (!detecting) detecting = detectOnce(shop, variants).finally(() => { detecting = null; });
  return detecting;
}
async function detectOnce(shop: string, variants: Map<string, ShopVariant>): Promise<number> {
  const prev = new Map<string, { price: number | null; available: number | null; seenAt: Date }>((await q(
    `SELECT "variantId", price::float AS price, available, "seenAt" FROM shopify_variant_state WHERE shop=$1`, shop)).map(r => [r.variantId, r]));
  const changed: { v: ShopVariant; kind: 'price' | 'stock'; old: number | null; now: number | null; since: Date }[] = [];
  for (const v of variants.values()) {
    const p = prev.get(v.variantId);
    if (!p) continue;
    if (p.price != null && v.price != null && Math.abs(p.price - v.price) >= 0.005) changed.push({ v, kind: 'price', old: p.price, now: v.price, since: p.seenAt });
    if (p.available != null && v.available != null && p.available !== v.available) changed.push({ v, kind: 'stock', old: p.available, now: v.available, since: p.seenAt });
  }
  let logged = 0;
  if (changed.length) {
    // Changes the ERP made itself since the last look (sync, Fix, approval, listing made or rebuilt).
    const since = new Date(Math.min(...changed.map(c => c.since.getTime())) - 60_000);
    const ours = await q(`SELECT kind, "variantId", "newValue", "createdAt" FROM shopify_sync_log
                          WHERE dry=false AND status='applied' AND "createdAt" >= $1::timestamptz AND COALESCE("trigger", '') NOT IN ('shopify-manual', 'shopify-order')`, since.toISOString());
    const ourFor = (c: typeof changed[number]) => ours.some(o => new Date(o.createdAt) >= new Date(c.since.getTime() - 60_000) && (
      // ours only if the ERP set exactly the value that is there now (a hand edit after it still shows)
      (o.kind === c.kind && o.variantId === c.v.variantId && Number(o.newValue) === Number(c.now)) || (o.kind === 'listing' && o.variantId === c.v.shopifyProductId)));
    const outside = changed.filter(c => !ourFor(c));
    // New website orders since then, per variant (a stock drop they cover is a sale, not a hand edit).
    const sold = new Map<string, number>();
    if (outside.some(c => c.kind === 'stock' && (c.now ?? 0) < (c.old ?? 0))) {
      try {
        let after: string | null = null;
        for (let page = 0; page < 5; page++) {
          const d: any = await gql(shop, `query($after: String, $q: String) { orders(first: 50, after: $after, query: $q) {
            pageInfo { hasNextPage endCursor } nodes { lineItems(first: 100) { nodes { quantity variant { id } } } } } }`,
            { after, q: `created_at:>'${since.toISOString()}'` });
          for (const o of d.orders.nodes) for (const li of o.lineItems.nodes) if (li.variant?.id) sold.set(li.variant.id, (sold.get(li.variant.id) ?? 0) + (li.quantity ?? 0));
          if (!d.orders.pageInfo.hasNextPage) break;
          after = d.orders.pageInfo.endCursor;
        }
      } catch (e: any) { logger.warn({ err: e?.message }, 'Shopify orders not read for change detection'); }
    }
    const ids = outside.map(c => c.v.variantId);
    const names = new Map<string, string>(ids.length ? (await q(`SELECT l."variantId", p.model FROM shopify_links l JOIN products p ON p.id=l."productId" WHERE l."variantId" = ANY($1::text[])`, ids)).map(r => [r.variantId, r.model]) : []);
    const prodOf = new Map<string, string>(ids.length ? (await q(`SELECT "variantId", "productId" FROM shopify_links WHERE "variantId" = ANY($1::text[])`, ids)).map(r => [r.variantId, r.productId]) : []);
    for (const c of outside) {
      const drop = c.kind === 'stock' ? (c.old ?? 0) - (c.now ?? 0) : 0;
      const order = c.kind === 'stock' && drop > 0 && (sold.get(c.v.variantId) ?? 0) >= drop;
      await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry, "trigger")
               VALUES ($1,$2,$3,$4,$5,$6,$7,'applied',$8,false,$9)`,
        crypto.randomUUID(), c.kind, prodOf.get(c.v.variantId) ?? null, c.v.variantId, names.get(c.v.variantId) ?? c.v.displayName,
        String(c.old ?? ''), String(c.now ?? ''),
        order ? `sold on the website (order)` : `changed directly on Shopify, not by the ERP${prodOf.has(c.v.variantId) ? '' : ' · not linked to inventory'}`,
        order ? 'shopify-order' : 'shopify-manual');
      logged++;
    }
    if (logged) logger.info({ logged }, 'Shopify: changes made outside the ERP recorded');
  }
  // Remember what is there now. Only new and changed variants are sent (sending all of them every
  // 3 minutes was over 1 GB of the server's data a month); the rest get today's look time.
  const all = [...variants.values()].filter(v => { const p = prev.get(v.variantId); return !p || p.price !== v.price || p.available !== v.available; });
  await x(`UPDATE shopify_variant_state SET "seenAt"=now() WHERE shop=$1`, shop);
  for (let i = 0; i < all.length; i += 500) {
    const part = all.slice(i, i + 500);
    await x(`INSERT INTO shopify_variant_state ("variantId", shop, price, available, "seenAt")
             SELECT * FROM UNNEST($1::text[], $2::text[], $3::numeric[], $4::int[], $5::timestamptz[])
             ON CONFLICT ("variantId") DO UPDATE SET shop=EXCLUDED.shop, price=EXCLUDED.price, available=EXCLUDED.available, "seenAt"=EXCLUDED."seenAt"`,
      part.map(v => v.variantId), part.map(() => shop), part.map(v => v.price), part.map(v => v.available), part.map(() => new Date().toISOString()));
  }
  return logged;
}

// ── Website prices for other pages (Market Prices) ─────────────────────────
/**
 * What itecharena.com shows now for these ERP products (through their links): price, MRP,
 * stock and the page. From the cached Shopify read (at most 10 minutes old). Nothing when the
 * store isn't connected or can't be read.
 */
export async function websiteListing(productIds: string[], opts: { stale?: boolean } = {}) {
  const out = new Map<string, { variantId: string; price: number | null; compareAt: number | null; available: number | null; status: string; adminUrl: string; websiteUrl: string | null }>();
  if (!productIds.length) return out;
  const s = await getSettings();
  if (!s.shop) return out;
  const links = await q(`SELECT "productId", "variantId" FROM shopify_links WHERE shop=$1 AND "productId" = ANY($2::text[])`, s.shop, productIds);
  if (!links.length) return out;
  let variants: Map<string, ShopVariant>, base: string | null = null;
  try { [variants, base] = await Promise.all([loadVariants(s.shop, s.locationId, { stale: opts.stale }), storefrontUrl(s.shop).catch(() => null)]); }
  catch (e: any) { logger.warn({ err: e?.message }, 'Website prices not read'); return out; }
  const store = s.shop.replace(/\.myshopify\.com$/, '');
  for (const l of links) {
    const v = variants.get(l.variantId);
    if (!v) continue;
    out.set(l.productId, {
      variantId: v.variantId, price: v.price, compareAt: v.compareAt, available: v.available, status: v.status,
      adminUrl: `https://admin.shopify.com/store/${store}/products/${v.shopifyProductId.split('/').pop()}/variants/${v.variantId.split('/').pop()}`,
      websiteUrl: base && v.handle ? `${base}/products/${v.handle}?variant=${v.variantId.split('/').pop()}` : null,
    });
  }
  return out;
}

/**
 * Store page title of another RAM/storage than the ERP product ("… (Blue, 128 GB) (6 GB RAM)" for
 * an 8/128 product): what it is, or null when it matches or can't be told.
 */
export function otherVariant(erpModel: string, storeTitle: string | null | undefined): string | null {
  if (!storeTitle) return null;
  const a = memOf(erpModel), b = memOf(storeTitle);
  const diff: string[] = [];
  if (a.storage && b.storage && a.storage !== b.storage) diff.push(`${b.storage} GB storage`);
  if (a.ram && b.ram && a.ram !== b.ram) diff.push(`${b.ram} GB RAM`);
  return diff.length ? diff.join(', ') : null;
}

// ── Automatic linking ──────────────────────────────────────────────────────
/**
 * Products already on the website get attached to the inventory on their own: every hour
 * (and after a website listing is made) each ERP product with exactly one exact match
 * (same barcode, or website SKU = ERP name) that nobody else claims is linked. Anything
 * less certain is left for the admin on the Mismatches / Link pages. Only the ERP's own
 * link table is written — nothing changes on the website.
 */
let lastAutoLink = 0;
export async function autoLink(force = false) {
  const s = await getSettings();
  if (!s.shop) return { linked: 0, skipped: 0 };
  if (!force && Date.now() - lastAutoLink < 55 * 60_000) return { linked: 0, skipped: 0 };
  lastAutoLink = Date.now();
  const r = await linkAllExact(null);
  if (r.linked) logger.info(r, 'Shopify: products already on the website linked automatically');
  await setMeta('lastAutoLink', { ...r, at: new Date().toISOString() });
  return r;
}

// ── Mismatches ─────────────────────────────────────────────────────────────
export type MismatchType =
  | 'stock'            // linked, but the website shows a different quantity than the ERP
  | 'website_only'     // on the website with stock, not attached to any ERP product
  | 'erp_only'         // in stock in the ERP, not attached to anything on the website
  | 'variant_missing'  // linked website item was deleted on Shopify
  | 'not_tracked'      // Shopify isn't counting stock for it
  | 'not_at_location'  // not stocked at the sync location
  | 'check_link'       // linked to a website item whose name looks like a different product
  | 'price_below_cost' // website price under ERP cost
  | 'price_above_mrp'; // website price over ERP MRP

export interface Mismatch {
  type: MismatchType; productId: string | null; model: string | null; brand: string | null; category: string | null;
  variantId: string | null; shopifyProductId: string | null; websiteName: string | null; websiteStatus: string | null;
  /** The variant itself (a product title can name one colour while the row is another): option, SKU, barcode. */
  websiteVariant: string | null; websiteSku: string | null; websiteBarcode: string | null;
  erpStock: number | null; websiteQty: number | null; openOrders: number; target: number | null;
  websitePrice: number | null; mrp: number | null; cost: number | null; syncStock: boolean | null;
  detail: string;
  /** Best guess for an unattached item: the ERP product / website item it is most likely to be. */
  suggestion: { productId?: string; model?: string; variantId?: string; name?: string; score: number; why: string } | null;
}

/**
 * Everything where the website and the inventory disagree, worked out from one read of the
 * Shopify catalogue (cached 10 minutes; fresh=1 reads it again).
 */
export async function mismatches(opts: { fresh?: boolean } = {}) {
  const s = await requireShop();
  const [{ products, variantMap, shopifyReadAt }, orders] = await Promise.all([
    buildCandidates(opts),
    s.locationId ? openOrderUnits(s.shop).catch(() => new Map<string, number>()) : Promise.resolve(new Map<string, number>()),
  ]);
  const ids = products.filter(p => p.linked).map(p => p.productId);
  const prices = new Map<string, { mrp: number | null; cost: number | null }>((ids.length ? await q(
    `SELECT id, "sellingPrice"::float AS mrp, "costPrice"::float AS cost FROM products WHERE id = ANY($1::text[])`, ids) : [])
    .map(r => [r.id, { mrp: r.mrp, cost: r.cost }]));

  const out: Mismatch[] = [];
  const base = (p: any, v: ShopVariant | undefined | null): Mismatch => ({
    type: 'stock', productId: p?.productId ?? null, model: p?.model ?? null, brand: p?.brand ?? v?.vendor ?? null, category: p?.category ?? null,
    variantId: v?.variantId ?? p?.linked?.variantId ?? null, shopifyProductId: v?.shopifyProductId ?? null,
    websiteVariant: v && v.displayName.startsWith(`${v.productTitle} - `) ? v.displayName.slice(v.productTitle.length + 3) : null,
    websiteSku: v?.sku ?? null, websiteBarcode: v?.barcodes?.[0] ?? null, websiteName: v?.displayName ?? p?.linked?.name ?? null, websiteStatus: v?.status ?? null,
    erpStock: p ? p.stock : null, websiteQty: v?.available ?? null, openOrders: v ? orders.get(v.variantId) ?? 0 : 0, target: null,
    websitePrice: v?.price ?? null, mrp: p ? prices.get(p.productId)?.mrp ?? null : null, cost: p ? prices.get(p.productId)?.cost ?? null : null,
    syncStock: p?.linked ? p.linked.syncStock !== false : null, detail: '', suggestion: null,
  });

  // Who suggests which website item (for website items nobody is attached to).
  const claimedBy = new Map<string, { productId: string; model: string; score: number; why: string }>();
  for (const p of products) {
    if (p.linked || p.deleted) continue;
    for (const g of p.suggestions) {
      const cur = claimedBy.get(g.variantId);
      if (!cur || g.score > cur.score) claimedBy.set(g.variantId, { productId: p.productId, model: p.model, score: g.score, why: g.why });
    }
  }

  for (const p of products) {
    if (p.linked) {
      const v = variantMap.get(p.linked.variantId);
      const m = base(p, v);
      if (!v) { out.push({ ...m, type: 'variant_missing', detail: 'The website item it was linked to was deleted on Shopify — link it again or create the listing' }); continue; }
      const why = p.linked.verified ? null : linkProblem(p.model, v.displayName, v.sku);
      if (why) out.push({ ...m, type: 'check_link', detail: `Linked to website "${v.displayName}" — ${why}. Stock and price of the wrong variant would be changed: link the right one.` });
      if (s.locationId) {
        if (!v.tracked) out.push({ ...m, type: 'not_tracked', detail: 'Shopify is not counting stock for this item — turn on "Track quantity" or the website can oversell' });
        else if (v.available === null) out.push({ ...m, type: 'not_at_location', detail: 'Not stocked at the sync location on Shopify' });
        else {
          const total = p.linked.totalStock;
          const target = websiteQuantity(total, m.openOrders);
          const parts = p.linked.extras.length ? ` (${p.deleted ? 0 : p.stock} + ${p.linked.extras.map(e => `${e.stock} under ${e.model}`).join(' + ')})` : '';
          if (v.available !== target) out.push({ ...m, erpStock: total, type: 'stock', target,
            detail: `Website shows ${v.available}, inventory has ${total}${parts}${m.openOrders ? ` (${m.openOrders} in open website orders)` : ''} → should be ${target}${p.linked.syncStock === false ? ' · stock sync is off for this product' : ''}` });
        }
      }
      if (!p.deleted && v.price != null) {
        if (m.cost && v.price < m.cost) out.push({ ...m, type: 'price_below_cost', detail: `Website price ₹${v.price} is below cost ₹${Math.round(m.cost)}` });
        if (m.mrp && v.price > Math.round(m.mrp)) out.push({ ...m, type: 'price_above_mrp', detail: `Website price ₹${v.price} is above MRP ₹${Math.round(m.mrp)}` });
      }
    } else if (!p.deleted && p.stock > 0 && !p.alsoIn) {
      const g = p.suggestions[0];
      out.push({ ...base(p, null), type: 'erp_only', variantId: null, websiteName: null,
        detail: g ? `In stock (${p.stock}) but not attached to the website — looks like "${variantMap.get(g.variantId)?.displayName}"` : `In stock (${p.stock}) but not on the website`,
        suggestion: g ? { variantId: g.variantId, name: variantMap.get(g.variantId)?.displayName, score: g.score, why: g.why } : null });
    }
  }
  const linkedIds = new Set(products.filter(p => p.linked).map(p => p.linked!.variantId));
  for (const v of variantMap.values()) {
    if (linkedIds.has(v.variantId) || v.status !== 'ACTIVE' || !v.tracked || !(Number(v.available) > 0)) continue;
    const g = claimedBy.get(v.variantId) ?? null;
    out.push({ ...base(null, v), type: 'website_only',
      detail: `On sale on the website (${v.available} in stock) but not attached to any inventory product${g ? ` — looks like "${g.model}"` : ''}`,
      suggestion: g ? { productId: g.productId, model: g.model, score: g.score, why: g.why } : null });
  }
  const counts: Record<string, number> = {};
  for (const m of out) counts[m.type] = (counts[m.type] ?? 0) + 1;
  return { rows: out, counts, mode: s.mode, shopifyReadAt, lastAutoLink: await getMeta('lastAutoLink'), checkedAt: new Date().toISOString() };
}

/** Admin pressed "Fix": set the website quantity of these products to the inventory figure now. */
export async function fixStock(productIds: string[]) {
  if (!Array.isArray(productIds) || !productIds.length) throw new Error('Nothing selected');
  if (productIds.length > 2000) throw new Error('Too many at once (max 2000)');
  return run({ dry: false, stock: true, price: false, productIds, trigger: 'mismatch-fix' });
}

// ── Price rules ────────────────────────────────────────────────────────────
export async function rules() {
  const [list, brands] = await Promise.all([
    q(`SELECT brand, store, "updatedAt" FROM shopify_price_rules ORDER BY brand`),
    q(`SELECT DISTINCT brand FROM products WHERE "isDeleted"=false AND brand <> '' ORDER BY brand`),
  ]);
  return { rules: list, brands: brands.map(b => b.brand), stores: STORE_KEYS };
}
export async function setRule(brand: string, store: string | null, userId: string | null) {
  const k = brandKey(brand);
  if (!k) throw new Error('Brand is required');
  if (store === null || store === '') { await x(`DELETE FROM shopify_price_rules WHERE "brandKey"=$1`, k); return { ok: true }; }
  if (!STORE_KEYS.includes(store as any)) throw new Error('Unknown store');
  await x(`INSERT INTO shopify_price_rules ("brandKey", brand, store, "updatedAt", "updatedBy") VALUES ($1,$2,$3,now(),$4)
           ON CONFLICT ("brandKey") DO UPDATE SET brand=EXCLUDED.brand, store=EXCLUDED.store, "updatedAt"=now(), "updatedBy"=EXCLUDED."updatedBy"`,
    k, brand.trim(), store, userId);
  return { ok: true };
}

// ── The sync run ───────────────────────────────────────────────────────────
interface LogRow { kind: 'stock' | 'price'; productId: string; variantId: string; name: string; oldValue: string; newValue: string; status: string; reason: string }

let running: Promise<any> | null = null;

export interface RunOptions { dry: boolean; stock?: boolean; price?: boolean; productIds?: string[]; trigger: string }

export function run(opts: RunOptions) {
  // Never two runs at once: a second request waits for the current one, then runs.
  const go = async () => runOnce(opts);
  const next = (running ?? Promise.resolve()).catch(() => undefined).then(go);
  running = next.finally(() => { if (running === next) running = null; });
  return next;
}

async function runOnce(opts: RunOptions) {
  const s = await requireShop();
  if (!s.locationId) throw new Error('Choose the Shopify location first');
  const runId = crypto.randomUUID();
  const doStock = opts.stock ?? s.stock;
  const doPrice = opts.price ?? s.price;
  const started = Date.now();

  if (opts.productIds?.length) {
    const mains = await q(`SELECT l."productId" FROM shopify_link_extras e JOIN shopify_links l ON l.shop=e.shop AND l."variantId"=e."variantId" WHERE e."productId" = ANY($1::text[])`, opts.productIds);
    if (mains.length) opts = { ...opts, productIds: [...new Set([...opts.productIds, ...mains.map(r => r.productId)])] };
  }
  const links = await q(`
    SELECT l.*, p.model, p.brand, p."isDeleted", p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost,
           ${sellableStockSql('p')}::int AS sellable,
           COALESCE(g."itemId", i.id) AS "itemId"
    FROM shopify_links l
    JOIN products p ON p.id=l."productId"
    LEFT JOIN price_watch_group_products g ON g."productId"=p.id
    LEFT JOIN price_watch_items i ON i."productId"=p.id
    WHERE l.shop=$1 ${opts.productIds?.length ? `AND l."productId" = ANY($2::text[])` : ''}`,
    ...[s.shop, ...(opts.productIds?.length ? [opts.productIds] : [])]);

  // Other EANs of the same phone attached to a website item: their stock is added to it.
  const extraRows = await q(`SELECT e."variantId", p.model, (CASE WHEN p."isDeleted" THEN 0 ELSE ${sellableStockSql('p')} END)::int AS sellable
                             FROM shopify_link_extras e JOIN products p ON p.id=e."productId" WHERE e.shop=$1`, s.shop);
  const extrasOf = new Map<string, { model: string; sellable: number }[]>();
  for (const r of extraRows) extrasOf.set(r.variantId, [...(extrasOf.get(r.variantId) ?? []), { model: r.model, sellable: Number(r.sellable) }]);
  const summary = { runId, dry: opts.dry, trigger: opts.trigger, at: new Date().toISOString(), linked: links.length,
    stockChanges: 0, priceChanges: 0, held: 0, failed: 0, skipped: 0, ms: 0, error: null as string | null };
  if (!links.length) { summary.ms = Date.now() - started; await setMeta('lastRun', summary); return summary; }

  const [variants, orders] = await Promise.all([loadVariants(s.shop, s.locationId, { fresh: true }), doStock ? openOrderUnits(s.shop) : Promise.resolve(new Map<string, number>())]);
  if (!opts.dry) await detectShopifyChanges(s.shop, variants).catch(e => logger.warn({ err: e?.message }, 'Shopify change detection failed'));
  const ruleRows = doPrice ? await q(`SELECT "brandKey", store FROM shopify_price_rules`) : [];
  const ruleOf = new Map<string, string>(ruleRows.map(r => [r.brandKey, r.store]));
  const rejected = new Map<string, number>((await q(`SELECT "productId", "proposedPrice"::float AS p FROM shopify_price_holds WHERE status='rejected'`)).map(r => [r.productId, r.p]));

  // Latest clean reading per item+store, for the items we need.
  const need = links.filter(l => l.itemId && ruleOf.has(brandKey(l.brand))).map(l => l.itemId);
  const snaps = need.length ? await q(`
    SELECT DISTINCT ON ("itemId", store) "itemId", store, status, pincode, price::float AS price, mrp::float AS mrp, "inStock", title, "fetchedAt"
    FROM price_snapshots WHERE "itemId" = ANY($1::text[]) ORDER BY "itemId", store, "fetchedAt" DESC`, [...new Set(need)]) : [];
  for (const r of snaps) r.status = usableStatus(r.store, r.status, r.pincode);
  const snapOf = (itemId: string, store: string) => snaps.find(r => r.itemId === itemId && r.store === store);

  const log: LogRow[] = [];
  const stockPlan: { link: any; v: ShopVariant; target: number }[] = [];
  const pricePlan = new Map<string, { id: string; price: string; compareAtPrice: string | null; link: any; old: number | null }[]>();
  const holds: { productId: string; current: number | null; proposed: number; store: string; reason: string; storeMrp: number | null }[] = [];
  const oosProducts: string[] = [];
  const settled: string[] = [];   // store price already equals the website price: nothing left to approve

  for (const l of links) {
    const v = variants.get(l.variantId);
    const name = l.model;
    if (!v) { log.push({ kind: 'stock', productId: l.productId, variantId: l.variantId, name, oldValue: '', newValue: '', status: 'failed', reason: 'linked variant no longer exists on Shopify — link it again' }); summary.failed++; continue; }

    if (doStock && l.syncStock) {
      const ex = extrasOf.get(l.variantId) ?? [];
      const own = l.isDeleted ? 0 : Number(l.sellable);
      const sellable = own + ex.reduce((n, e) => n + e.sellable, 0);
      const target = websiteQuantity(sellable, orders.get(v.variantId) ?? 0);
      const pending = orders.get(v.variantId) ?? 0;
      if (!v.tracked) { log.push({ kind: 'stock', productId: l.productId, variantId: v.variantId, name, oldValue: '', newValue: String(target), status: 'skipped', reason: 'Shopify is not tracking stock for this variant (turn on "Track quantity")' }); summary.skipped++; }
      else if (v.available === null) { log.push({ kind: 'stock', productId: l.productId, variantId: v.variantId, name, oldValue: '', newValue: String(target), status: 'skipped', reason: 'variant is not stocked at the chosen location' }); summary.skipped++; }
      else if (v.available !== target) {
        stockPlan.push({ link: l, v, target });
        log.push({ kind: 'stock', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.available), newValue: String(target), status: opts.dry ? 'planned' : 'pending', reason: `ERP sellable ${sellable}${ex.length ? ` (${own} + ${ex.map(e => `${e.sellable} under ${e.model}`).join(' + ')})` : ''}${pending ? `, ${pending} in open website orders` : ''}` });
      }
    }

    if (doPrice && l.syncPrice && !l.isDeleted) {
      const store = ruleOf.get(brandKey(l.brand));
      if (!store) continue; // brand has no rule: price is left alone
      if (!l.itemId) { log.push({ kind: 'price', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.price ?? ''), newValue: '', status: 'skipped', reason: 'not on Market Prices yet' }); summary.skipped++; continue; }
      const snap = snapOf(l.itemId, store);
      // The store page must be this variant: a page of another RAM/storage (wrong link, or the
      // store opened a different option) gives a wrong price — never use it.
      const other = snap ? otherVariant(l.model, snap.title) : null;
      if (other) {
        oosProducts.push(l.productId);
        log.push({ kind: 'price', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.price ?? ''), newValue: '', status: 'skipped', reason: `${store}: store page is another variant (${other}) — fix the ${store} link on Market Prices` });
        summary.skipped++; continue;
      }
      const d = decidePrice({
        current: v.price, market: snap?.price ?? null, marketStatus: snap?.status ?? null,
        marketAgeHours: snap ? (Date.now() - new Date(snap.fetchedAt).getTime()) / 3_600_000 : null,
        marketInStock: snap?.inStock ?? null, followOutOfStock: s.followOutOfStock,
        mrp: l.mrp, cost: l.cost, maxAgeHours: s.maxAgeHours,
      });
      if (d.action === 'none') { settled.push(l.productId); continue; }
      if (d.action === 'skip') {
        // Out of stock, or not the price for our pincode: a change waiting for approval is dropped too.
        if (snap?.inStock === false || snap?.status === 'no_pincode') oosProducts.push(l.productId);
        log.push({ kind: 'price', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.price ?? ''), newValue: '', status: 'skipped', reason: `${store}: ${d.reason}` });
        summary.skipped++; continue;
      }
      if (d.action === 'hold') {
        if (rejected.get(l.productId) === d.price) continue; // admin already said no to this exact price
        holds.push({ productId: l.productId, current: v.price, proposed: d.price, store, reason: d.reason, storeMrp: snap?.mrp ?? null });
        log.push({ kind: 'price', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.price ?? ''), newValue: String(d.price), status: 'held', reason: `${store}: ${d.reason}` });
        summary.held++; continue;
      }
      if (rejected.get(l.productId) === d.price) continue; // admin already said no to this exact price
      const cmp = websiteMrp(d.price, l.mrp, snap?.mrp ?? null).mrp;
      const arr = pricePlan.get(v.shopifyProductId) ?? [];
      arr.push({ id: v.variantId, price: d.price.toFixed(2), compareAtPrice: cmp === null ? null : cmp.toFixed(2), link: l, old: v.price });
      pricePlan.set(v.shopifyProductId, arr);
      log.push({ kind: 'price', productId: l.productId, variantId: v.variantId, name, oldValue: String(v.price ?? ''), newValue: String(d.price), status: opts.dry ? 'planned' : 'pending',
        reason: `follows ${store}${d.reason !== 'matched store price' ? ` · ${d.reason}` : ''}${cmp !== null && (!l.mrp || cmp !== Math.round(l.mrp)) ? ` · website MRP ₹${cmp} from ${store}` : ''}` });
    }
  }

  const mark = (kind: string, variantId: string, status: string, reason?: string) => {
    const r = log.find(e => e.kind === kind && e.variantId === variantId && e.status === 'pending');
    if (r) { r.status = status; if (reason) r.reason = `${r.reason} — ${reason}`; }
  };

  if (!opts.dry) {
    // Stock: 100 per call, compare-and-set against the figure we just read.
    for (let i = 0; i < stockPlan.length; i += 100) {
      const chunk = stockPlan.slice(i, i + 100);
      try {
        const d: any = await gql(s.shop, `mutation($input: InventorySetQuantitiesInput!) {
          inventorySetQuantities(input: $input) @idempotent(key: "${runId}-s${i}") { userErrors { code field message } } }`, {
          input: {
            name: 'available', reason: 'correction', referenceDocumentUri: `logistics://itecharena-erp/sync/${runId}`,
            quantities: chunk.map(c => ({ inventoryItemId: c.v.inventoryItemId, locationId: s.locationId, quantity: c.target, changeFromQuantity: c.v.available })),
          },
        });
        const errs = d.inventorySetQuantities.userErrors as any[];
        if (!errs.length) { chunk.forEach(c => mark('stock', c.v.variantId, 'applied')); summary.stockChanges += chunk.length; }
        else {
          // The whole call is rejected on any error, so nothing in this chunk was written.
          // Retry one by one so a single changed figure doesn't hold up the rest.
          for (const c of chunk) {
            try {
              const r: any = await gql(s.shop, `mutation($input: InventorySetQuantitiesInput!) {
                inventorySetQuantities(input: $input) @idempotent(key: "${runId}-s1-${c.v.inventoryItemId.split('/').pop()}") { userErrors { code message } } }`, {
                input: { name: 'available', reason: 'correction', referenceDocumentUri: `logistics://itecharena-erp/sync/${runId}`,
                  quantities: [{ inventoryItemId: c.v.inventoryItemId, locationId: s.locationId, quantity: c.target, changeFromQuantity: c.v.available }] },
              });
              const e1 = r.inventorySetQuantities.userErrors as any[];
              if (!e1.length) { mark('stock', c.v.variantId, 'applied'); summary.stockChanges++; }
              else { mark('stock', c.v.variantId, 'failed', e1.map(e => e.message).join('; ') + ' (will retry next run)'); summary.failed++; }
            } catch (e: any) { mark('stock', c.v.variantId, 'failed', e.message); summary.failed++; }
          }
        }
      } catch (e: any) { chunk.forEach(c => mark('stock', c.v.variantId, 'failed', e.message)); summary.failed += chunk.length; }
    }

    // Price: one call per Shopify product, all-or-nothing for its variants.
    for (const [productId, vs] of pricePlan) {
      try {
        const d: any = await gql(s.shop, `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) { userErrors { field message } } }`,
          { productId, variants: vs.map(v => ({ id: v.id, price: v.price, compareAtPrice: v.compareAtPrice })) });
        const errs = d.productVariantsBulkUpdate.userErrors as any[];
        if (!errs.length) { vs.forEach(v => mark('price', v.id, 'applied')); summary.priceChanges += vs.length; }
        else { vs.forEach(v => mark('price', v.id, 'failed', errs.map(e => e.message).join('; '))); summary.failed += vs.length; }
      } catch (e: any) { vs.forEach(v => mark('price', v.id, 'failed', e.message)); summary.failed += vs.length; }
    }

    // Holds are only stored on live runs. A product that now applies cleanly loses its hold.
    for (const h of holds) {
      await x(`INSERT INTO shopify_price_holds ("productId", "currentPrice", "proposedPrice", store, reason, status, "storeMrp", "createdAt", "firstAt")
               VALUES ($1,$2,$3,$4,$5,'pending',$6,now(),now())
               ON CONFLICT ("productId") DO UPDATE SET "currentPrice"=EXCLUDED."currentPrice", "proposedPrice"=EXCLUDED."proposedPrice",
                 store=EXCLUDED.store, reason=EXCLUDED.reason, "storeMrp"=EXCLUDED."storeMrp", "createdAt"=now(),
                 -- same price still waiting: keep when it was first proposed
                 "firstAt"=CASE WHEN shopify_price_holds.status='pending' AND shopify_price_holds."proposedPrice"=EXCLUDED."proposedPrice"
                                THEN COALESCE(shopify_price_holds."firstAt", shopify_price_holds."createdAt") ELSE now() END,
                 status='pending'`, h.productId, h.current, h.proposed, h.store, h.reason, h.storeMrp);
    }
    // A price waiting for approval whose store is now out of stock is no longer a real price: drop it.
    if (oosProducts.length) await x(`DELETE FROM shopify_price_holds WHERE status='pending' AND "productId" = ANY($1::text[])`, oosProducts);
    // The store came back to the website's price (e.g. a one-day drop ended): the waiting change is gone.
    // A rejected price is forgotten too: if the store drops to it again later, it is asked again.
    if (settled.length) await x(`DELETE FROM shopify_price_holds WHERE "productId" = ANY($1::text[])`, settled);
    const cleared = [...pricePlan.values()].flat().map(v => v.link.productId);
    if (cleared.length) await x(`DELETE FROM shopify_price_holds WHERE "productId" = ANY($1::text[])`, cleared);
  } else {
    summary.stockChanges = stockPlan.length;
    summary.priceChanges = [...pricePlan.values()].reduce((n, a) => n + a.length, 0);
  }

  for (let i = 0; i < log.length; i += 200) {
    const part = log.slice(i, i + 200);
    const vals: unknown[] = [];
    const rows = part.map((r, j) => {
      vals.push(runId, r.kind, r.productId, r.variantId, r.name, r.oldValue, r.newValue, r.status === 'pending' ? 'failed' : r.status, r.reason, opts.dry, opts.trigger);
      const b = j * 11;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11})`;
    });
    await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry, "trigger") VALUES ${rows.join(',')}`, ...vals);
  }

  summary.ms = Date.now() - started;
  await setMeta('lastRun', summary);
  if (!opts.dry) await setMeta('lastLiveRun', summary);
  if (summary.failed) logger.warn({ summary }, 'Shopify sync finished with failures');
  return summary;
}

export async function runLog(runId?: string, limit = 500) {
  if (runId) return q(`SELECT * FROM shopify_sync_log WHERE "runId"=$1 ORDER BY kind, name LIMIT $2`, runId, limit);
  return q(`SELECT * FROM shopify_sync_log WHERE status <> 'skipped' ORDER BY "createdAt" DESC LIMIT $1`, limit);
}

/**
 * Everything the sync actually did on the website (no dry runs, no "skipped"), newest first:
 * stock and price changes, failures, held prices, listings made. Paged by time.
 */
export async function history(f: { kind?: string; status?: string; who?: string; q?: string; from?: string; to?: string; before?: string; beforeId?: string; limit?: number }) {
  // Only what really reached the website (held prices live on Price approvals); failures on request.
  const where: string[] = [`dry = false`, f.status === 'failed' ? `status = 'failed'` : `status = 'applied'`];
  const p: unknown[] = [];
  const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
  if (f.kind && ['stock', 'price', 'listing'].includes(f.kind)) add(`kind = ?`, f.kind);
  if (f.q?.trim()) add(`name ILIKE ?`, `%${f.q.trim()}%`);
  if (f.who === 'manual') where.push(`"trigger" = 'shopify-manual'`);
  else if (f.who === 'order') where.push(`"trigger" = 'shopify-order'`);
  else if (f.who === 'erp') where.push(`COALESCE("trigger", '') NOT IN ('shopify-manual', 'shopify-order')`);
  if (f.from && !isNaN(Date.parse(f.from))) add(`"createdAt" >= ?::timestamptz`, f.from);
  if (f.to && !isNaN(Date.parse(f.to))) add(`"createdAt" < ?::timestamptz`, f.to);
  // "Load more" continues after the last row shown (rows of one run share a timestamp, so the id breaks ties).
  if (f.before && !isNaN(Date.parse(f.before))) {
    p.push(f.before, f.beforeId ?? '');
    where.push(`("createdAt", id) < ($${p.length - 1}::timestamptz, $${p.length})`);
  }
  const limit = Math.min(500, Math.max(1, Number(f.limit) || 200));
  const rows = await q(`SELECT id, "runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, "trigger", "createdAt"
                        FROM shopify_sync_log WHERE ${where.join(' AND ')} ORDER BY "createdAt" DESC, id DESC LIMIT ${limit + 1}`, ...p);
  const today = await q(`SELECT kind, status, COUNT(*)::int AS n FROM shopify_sync_log
                         WHERE dry = false AND status IN ('applied', 'failed') AND "createdAt" >= date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'
                         GROUP BY kind, status`);
  const page = rows.slice(0, limit);
  return { rows: await withLinks(page), more: rows.length > limit, today };
}

/** The storefront address (itecharena.com), read once. */
let storefront: { shop: string; url: string } | null = null;
async function storefrontUrl(shop: string) {
  if (storefront?.shop === shop) return storefront.url;
  try {
    const d: any = await gql(shop, `{ shop { primaryDomain { url } } }`);
    storefront = { shop, url: String(d.shop.primaryDomain.url).replace(/\/$/, '') };
  } catch { storefront = { shop, url: `https://${shop}` }; }
  return storefront.url;
}

/**
 * Adds to history rows the page that changed on the website and, for prices, the store
 * (Flipkart, brand site…) the price was taken from with its page.
 */
async function withLinks(rows: any[]) {
  if (!rows.length) return rows;
  const s = await getSettings();
  let variants: Map<string, ShopVariant> | null = null;
  let base = '';
  if (s.shop) {
    try { [variants, base] = await Promise.all([loadVariants(s.shop, s.locationId), storefrontUrl(s.shop)]); }
    catch (e: any) { logger.warn({ err: e?.message }, 'History: website pages not read'); }
  }
  const byProduct = new Map<string, string>();      // Shopify product id → handle (listing rows carry the product id)
  for (const v of variants?.values() ?? []) if (v.handle) byProduct.set(v.shopifyProductId, v.handle);
  const pids = [...new Set(rows.filter(r => r.kind === 'price' && r.productId).map(r => r.productId))];
  const src = pids.length ? await q(`
    SELECT p.id, p.brand, COALESCE(g."itemId", i.id) AS "itemId"
    FROM products p LEFT JOIN price_watch_group_products g ON g."productId"=p.id LEFT JOIN price_watch_items i ON i."productId"=p.id
    WHERE p.id = ANY($1::text[])`, pids) : [];
  const rules = new Map<string, string>((await q(`SELECT "brandKey", store FROM shopify_price_rules`)).map(r => [r.brandKey, r.store]));
  const itemIds = [...new Set(src.map(r => r.itemId).filter(Boolean))];
  const urls = itemIds.length ? await q(`SELECT "itemId", store, url FROM price_watch_links WHERE "itemId" = ANY($1::text[]) AND url IS NOT NULL`, itemIds) : [];
  return rows.map(r => {
    const v = r.variantId ? variants?.get(r.variantId) : null;
    const handle = v?.handle ?? (r.kind === 'listing' ? byProduct.get(r.variantId) : null);
    // The product in Shopify admin (variant page when known) — where the change can be checked or undone.
    const adminBase = s.shop ? `https://admin.shopify.com/store/${s.shop.replace(/\.myshopify\.com$/, '')}/products` : null;
    const pid = v?.shopifyProductId ?? (r.kind === 'listing' && String(r.variantId ?? '').includes('/Product/') ? r.variantId : null);
    const out: any = { ...r,
      websiteUrl: base && handle ? `${base}/products/${handle}${v ? `?variant=${v.variantId.split('/').pop()}` : ''}` : null,
      adminUrl: adminBase && pid ? `${adminBase}/${String(pid).split('/').pop()}${v ? `/variants/${v.variantId.split('/').pop()}` : ''}` : null };
    if (r.kind === 'price' && r.productId) {
      const p = src.find(x => x.id === r.productId);
      const store = (String(r.reason ?? '').match(/(?:follows |^)(amazon|flipkart|reliance|croma|official)\b/i)?.[1]?.toLowerCase()) ?? (p ? rules.get(brandKey(p.brand)) : null) ?? null;
      out.sourceStore = store;
      out.sourceUrl = store && p?.itemId ? urls.find(u => u.itemId === p.itemId && u.store === store)?.url ?? null : null;
    }
    return out;
  });
}

// ── Holds ──────────────────────────────────────────────────────────────────
export async function listHolds() {
  let rows = await q(`SELECT h."productId", h.store, h.reason, h.status, h."createdAt", COALESCE(h."firstAt", h."createdAt") AS "firstAt", h."currentPrice"::float AS "currentPrice", h."proposedPrice"::float AS "proposedPrice",
                   p.model, p.brand, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, l."variantId", h."storeMrp"::float AS "storeMrp",
                   (SELECT wl.url FROM price_watch_links wl WHERE wl.store=h.store AND wl.url IS NOT NULL
                      AND wl."itemId" = COALESCE((SELECT g."itemId" FROM price_watch_group_products g WHERE g."productId"=p.id LIMIT 1),
                                                 (SELECT i.id FROM price_watch_items i WHERE i."productId"=p.id LIMIT 1)) LIMIT 1) AS "sourceUrl",
                   (SELECT ps.title FROM price_snapshots ps WHERE ps.store=h.store
                      AND ps."itemId" = COALESCE((SELECT g."itemId" FROM price_watch_group_products g WHERE g."productId"=p.id LIMIT 1),
                                                 (SELECT i.id FROM price_watch_items i WHERE i."productId"=p.id LIMIT 1))
                      ORDER BY ps."fetchedAt" DESC LIMIT 1) AS "storeTitle"
            FROM shopify_price_holds h JOIN products p ON p.id=h."productId" LEFT JOIN shopify_links l ON l."productId"=h."productId"
            WHERE h.status='pending' ORDER BY h."createdAt" DESC`);
  // When the store was last read and what it said (the waiting price may be out of date).
  for (const r of rows) {
    const [snap] = await q(`SELECT price::float AS price, "inStock", "fetchedAt" FROM price_snapshots WHERE store=$1 AND "itemId" = COALESCE(
                              (SELECT "itemId" FROM price_watch_group_products WHERE "productId"=$2 LIMIT 1), (SELECT id FROM price_watch_items WHERE "productId"=$2 LIMIT 1))
                            ORDER BY "fetchedAt" DESC LIMIT 1`, r.store, r.productId);
    r.storeFetchedAt = snap?.fetchedAt ?? null; r.storePriceNow = snap?.price ?? null; r.storeInStock = snap?.inStock ?? null;
  }
  // A newer store reading already equals the website price the change was proposed from:
  // there is nothing to approve any more, so it leaves the list (and the table).
  const settled = rows.filter(r => r.storePriceNow != null && r.currentPrice != null && r.storeFetchedAt
    && Math.round(r.storePriceNow) === Math.round(r.currentPrice) && new Date(r.storeFetchedAt) > new Date(r.createdAt));
  if (settled.length) {
    await x(`DELETE FROM shopify_price_holds WHERE status='pending' AND "productId" = ANY($1::text[])`, settled.map(r => r.productId));
    rows = rows.filter(r => !settled.includes(r));
  }
  // The page on itecharena.com whose price would change.
  const s = await getSettings();
  if (!rows.length || !s.shop) return rows;
  try {
    const [variants, base] = await Promise.all([loadVariants(s.shop, s.locationId), storefrontUrl(s.shop)]);
    return rows.map(r => { const v = r.variantId ? variants.get(r.variantId) : null; return { ...r, websiteUrl: v?.handle ? `${base}/products/${v.handle}?variant=${v.variantId.split('/').pop()}` : null }; });
  } catch { return rows; }
}

/**
 * Refresh of Price approvals: asks the scraper to read these products' stores again (the showroom
 * PC does it within seconds), and re-checks every waiting price now with the newest readings —
 * changed prices replace the old ones, gone ones disappear. Readings arriving later re-check
 * on their own (recheckItem).
 */
export async function refreshHolds() {
  await requireShop();
  const pending = await q(`SELECT h."productId", COALESCE(g."itemId", i.id) AS "itemId" FROM shopify_price_holds h
                           LEFT JOIN price_watch_group_products g ON g."productId"=h."productId" LEFT JOIN price_watch_items i ON i."productId"=h."productId"
                           WHERE h.status='pending'`);
  if (!pending.length) return { products: 0, requested: 0, run: null };
  const items = [...new Set(pending.map(p => p.itemId).filter(Boolean))];
  let requested = 0;
  if (items.length) {
    try { const r = await (await import('../pricewatch/pricewatch.service')).requestMany(items as string[], false); requested = r.queued; }
    catch (e: any) { logger.warn({ err: e?.message }, 'Store re-read not requested'); }
  }
  const r = await run({ dry: false, stock: false, price: true, productIds: pending.map(p => p.productId), trigger: 'approvals-refresh' });
  return { products: pending.length, requested, run: r };
}

/** A new store reading arrived: if a product of this item is waiting for approval, check it again. */
export async function recheckItem(itemId: string) {
  const ids = (await q(`SELECT h."productId" FROM shopify_price_holds h
                        WHERE h.status='pending' AND h."productId" IN (SELECT "productId" FROM price_watch_group_products WHERE "itemId"=$1
                                                                       UNION SELECT "productId" FROM price_watch_items WHERE id=$1 AND "productId" IS NOT NULL)`, itemId)).map(r => r.productId);
  if (!ids.length) return;
  const s = await getSettings();
  if (s.mode !== 'live') return;
  await run({ dry: false, stock: false, price: true, productIds: ids, trigger: 'store-reread' }).catch(e => logger.warn({ err: e?.message }, 'Approval re-check failed'));
}

/** Approve or reject many held prices at once; each one is done on its own, a failure doesn't stop the rest. */
export async function holdsBulk(productIds: string[], action: 'approve' | 'reject') {
  if (!Array.isArray(productIds) || !productIds.length) throw new Error('Nothing selected');
  if (productIds.length > 500) throw new Error('Too many at once (max 500)');
  const out = { done: 0, failed: [] as { productId: string; reason: string }[] };
  for (const id of [...new Set(productIds)]) {
    try { if (action === 'approve') await approveHold(id); else await rejectHold(id); out.done++; }
    catch (e: any) { out.failed.push({ productId: id, reason: e?.message || 'failed' }); }
  }
  return out;
}

export async function approveHold(productId: string) {
  const s = await requireShop();
  const [h] = await q(`SELECT h."currentPrice"::float AS "currentPrice", h."proposedPrice"::float AS proposed, h."storeMrp"::float AS "storeMrp", h.store, h."createdAt", p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, l."variantId", l."shopifyProductId", p.model
                       FROM shopify_price_holds h JOIN products p ON p.id=h."productId" JOIN shopify_links l ON l."productId"=h."productId"
                       WHERE h."productId"=$1 AND h.status='pending'`, productId);
  if (!h) throw new Error('Nothing waiting for this product');
  if (!(h.proposed >= 1)) throw new Error('Proposed price is not valid');
  // Never approve an out-of-date price: the store must still show it, read recently.
  const [snap] = await q(`SELECT price::float AS price, status, pincode, "inStock", "fetchedAt" FROM price_snapshots WHERE store=$1 AND "itemId" = COALESCE(
                            (SELECT "itemId" FROM price_watch_group_products WHERE "productId"=$2 LIMIT 1), (SELECT id FROM price_watch_items WHERE "productId"=$2 LIMIT 1))
                          ORDER BY "fetchedAt" DESC LIMIT 1`, h.store, productId);
  if (snap && usableStatus(h.store, snap.status, snap.pincode) === 'no_pincode')
    throw new Error(`This Flipkart price is not confirmed for pincode ${SHOWROOM_PIN} — press Refresh to read it again`);
  if (snap && snap.price != null && Math.round(snap.price) !== Math.round(h.proposed))
    throw new Error(`The ${h.store} price changed since (now ₹${Math.round(snap.price)}) — press Refresh`);
  if (snap?.inStock === false && (!s.followOutOfStock || Number(h.proposed) < Number(h.currentPrice))) throw new Error(`${h.store} now shows it out of stock — a lower price from an out-of-stock store is not used. Press Refresh`);
  const ageH = snap ? (Date.now() - new Date(snap.fetchedAt).getTime()) / 3_600_000 : Infinity;
  if (ageH > s.maxAgeHours) throw new Error(`The ${h.store} price was read ${Number.isFinite(ageH) ? Math.round(ageH) + ' h' : 'too long'} ago — press Refresh to read it again`);
  // Price above the ERP MRP (the brand raised it): the website MRP follows the store page's MRP.
  const wm = websiteMrp(h.proposed, h.mrp, h.storeMrp);
  const cmp = wm.mrp;
  const d: any = await gql(s.shop, `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) { userErrors { field message } } }`,
    { productId: h.shopifyProductId, variants: [{ id: h.variantId, price: h.proposed.toFixed(2), compareAtPrice: cmp === null ? null : cmp.toFixed(2) }] });
  const errs = d.productVariantsBulkUpdate.userErrors as any[];
  if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
  await x(`DELETE FROM shopify_price_holds WHERE "productId"=$1`, productId);
  if (h.cost && h.proposed < h.cost) await okBelowCost(productId, h.proposed, h.cost, null);   // approved below cost: not asked a second time
  await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry)
           VALUES ($1,'price',$2,$3,$4,$5,$6,'applied',$7,false)`, crypto.randomUUID(), productId, h.variantId, h.model, String(h.currentPrice ?? ''), String(h.proposed),
    `approved by admin${wm.from === 'store' ? ` · website MRP set to ₹${wm.mrp} from ${h.store}` : ''} · follows ${h.store}`);
  return { ok: true, mrp: wm.mrp, mrpFrom: wm.from };
}

export async function rejectHold(productId: string) {
  await x(`UPDATE shopify_price_holds SET status='rejected' WHERE "productId"=$1`, productId);
  return { ok: true };
}

// ── On sale below cost ─────────────────────────────────────────────────────
/**
 * Products in stock on the website at less than their ERP cost — whoever set that price. They show on
 * Price approvals until the admin says the price is fine (remembered for that price and cost) or sets
 * another one. Nothing is changed or taken off sale by itself.
 */
export async function belowCost() {
  const s = await requireShop();
  const [variants, base] = await Promise.all([loadVariants(s.shop, s.locationId, { stale: true }), storefrontUrl(s.shop).catch(() => null)]);
  const links = await q(`
    SELECT l."productId", l."variantId", p.model, p.brand, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, k.price::float AS "okPrice", k.cost::float AS "okCost",
           r.store, ps.status, ps.pincode, ps.price::float AS "storePrice", ps."inStock" AS "storeInStock", ps."fetchedAt", ps.url AS "storeUrl"
    FROM shopify_links l JOIN products p ON p.id=l."productId"
    LEFT JOIN shopify_below_cost_ok k ON k."productId"=p.id
    LEFT JOIN shopify_price_rules r ON r."brandKey"=lower(trim(p.brand))
    LEFT JOIN LATERAL (SELECT status, pincode, price, "inStock", "fetchedAt", url FROM price_snapshots WHERE store=r.store AND "itemId" = COALESCE(
      (SELECT "itemId" FROM price_watch_group_products WHERE "productId"=p.id LIMIT 1), (SELECT id FROM price_watch_items WHERE "productId"=p.id LIMIT 1))
      ORDER BY "fetchedAt" DESC LIMIT 1) ps ON true
    WHERE l.shop=$1 AND p."isDeleted"=false AND p."costPrice" > 0`, s.shop);
  const out: any[] = [];
  for (const l of links) {
    const v = variants.get(l.variantId);
    if (!v || v.status !== 'ACTIVE' || !(Number(v.available) > 0) || v.price == null || !(v.price < l.cost)) continue;
    if (l.okPrice != null && v.price >= l.okPrice && l.cost <= l.okCost) continue;   // the admin said this is fine
    const storePrice = l.storePrice && usableStatus(l.store, l.status, l.pincode) === 'ok' && l.storeInStock !== false ? Math.round(l.storePrice) : null;
    const cost = Math.ceil(l.cost);
    out.push({ productId: l.productId, model: l.model, brand: l.brand, price: v.price, cost: l.cost, mrp: l.mrp, qty: v.available, store: l.store ?? null, storePrice, storeUrl: l.storeUrl ?? null,
      // Filled in for "Change price": the brand's store price when it covers the cost, else the cost.
      suggest: Math.max(cost, storePrice ?? 0),
      websiteUrl: v.handle && base ? `${base}/products/${v.handle}?variant=${v.variantId.split('/').pop()}` : null });
  }
  belowCostMemo = out.length;
  return out.sort((a, b) => (b.cost - b.price) * b.qty - (a.cost - a.price) * a.qty);
}
let belowCostMemo = 0, belowCostAt = 0;
/** For the tab's number: worked out beside the status answer, which never waits for it more than a moment. */
async function belowCostCount(): Promise<number> {
  if (Date.now() - belowCostAt > 60_000) {
    belowCostAt = Date.now();
    await Promise.race([belowCost().catch(() => undefined), new Promise(r => setTimeout(r, 1500))]);
  }
  return belowCostMemo;
}
async function okBelowCost(productId: string, price: number, cost: number, by: string | null) {
  await x(`INSERT INTO shopify_below_cost_ok ("productId", price, cost, "okAt", "okBy") VALUES ($1,$2,$3,now(),$4)
           ON CONFLICT ("productId") DO UPDATE SET price=EXCLUDED.price, cost=EXCLUDED.cost, "okAt"=now(), "okBy"=EXCLUDED."okBy"`, productId, price, cost, by);
}
/** Approve = this price below cost is fine. `price` is the one the admin saw: a changed price isn't approved unseen. */
export async function belowCostKeep(items: { productId: string; price: number }[], by: string | null) {
  const rows = await belowCost();
  const out = { done: 0, failed: [] as { productId: string; reason: string }[] };
  for (const i of items) {
    const r = rows.find(x => x.productId === i.productId);
    if (!r) { out.failed.push({ productId: i.productId, reason: 'no longer below cost' }); continue; }
    if (Math.round(r.price) !== Math.round(i.price)) { out.failed.push({ productId: i.productId, reason: `the website price is ₹${r.price} now — look again` }); continue; }
    await okBelowCost(i.productId, r.price, r.cost, by); out.done++;
  }
  belowCostAt = 0;
  return out;
}
/** Reject = put this website price instead (at or above cost). */
export async function belowCostSet(items: { productId: string; price: number }[]) {
  const s = await requireShop();
  const out = { done: 0, failed: [] as { productId: string; reason: string }[] };
  for (const i of items) {
    try {
      const price = Math.round(Number(i.price));
      const [l] = await q(`SELECT l."variantId", l."shopifyProductId", p.model, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost FROM shopify_links l JOIN products p ON p.id=l."productId" WHERE l.shop=$1 AND l."productId"=$2`, s.shop, i.productId);
      if (!l) throw new Error('not linked to the website');
      if (!(price >= 1)) throw new Error('price is not valid');
      if (l.cost && price < l.cost) throw new Error(`₹${price} is still below cost ₹${Math.round(l.cost)}`);
      const v = (await loadVariants(s.shop, s.locationId)).get(l.variantId);
      const cmp = websiteMrp(price, l.mrp, null).mrp;
      const d: any = await gql(s.shop, `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) { userErrors { field message } } }`,
        { productId: l.shopifyProductId, variants: [{ id: l.variantId, price: price.toFixed(2), compareAtPrice: cmp === null ? null : cmp.toFixed(2) }] });
      const errs = d.productVariantsBulkUpdate.userErrors as any[];
      if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
      await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry)
               VALUES ($1,'price',$2,$3,$4,$5,$6,'applied',$7,false)`, crypto.randomUUID(), i.productId, l.variantId, l.model, String(v?.price ?? ''), String(price), `was below cost ₹${Math.round(l.cost)} · price set by admin`);
      await x(`DELETE FROM shopify_below_cost_ok WHERE "productId"=$1`, i.productId);
      if (v) v.price = price;   // the screen shows it at once
      out.done++;
    } catch (e: any) { out.failed.push({ productId: i.productId, reason: e?.message || 'failed' }); }
  }
  belowCostAt = 0;
  return out;
}

// ── Automatic runs ─────────────────────────────────────────────────────────
const dirty = new Set<string>();
let dirtyAll = false;
let dirtyTimer: NodeJS.Timeout | null = null;

function schedulePush() {
  if (dirtyTimer) return;
  // Often called from inside a Stock In/Out transaction: the timer must not inherit it
  // ("Transaction already closed" — the instant sync then failed and waited for the 3-minute run).
  dirtyTimer = outsideTransaction(() => setTimeout(async () => {
    dirtyTimer = null;
    const all = dirtyAll; const ids = [...dirty];
    dirtyAll = false; dirty.clear();
    try {
      const s = await getSettings();
      if (s.mode !== 'live' || !s.stock || !s.shop || !s.locationId) return;
      await run({ dry: false, stock: true, price: false, productIds: all ? undefined : ids, trigger: 'stock-change' });
    } catch (e: any) { logger.error({ err: e?.message }, 'Shopify instant stock sync failed'); }
  }, 15_000));
}

/** A stock movement in the ERP: push that product to Shopify within ~15 seconds. */
export function stockChanged(productId: string) { dirty.add(productId); schedulePush(); }

/** Something that can move stock succeeded (Stock In/Out, IMEI edits, imports…): re-check every linked product within ~15 s. */
export function stockMaybeChanged() { dirtyAll = true; schedulePush(); }

/** Called by the scheduler. Full stock check every tick, prices every 30 minutes. */
let lastPriceRun = 0;
export async function tick() {
  // Attaching website products to the inventory only writes the ERP's link table: runs even while the sync is off.
  await autoLink().catch(e => logger.warn({ err: e?.message }, 'Shopify auto-link failed'));
  const s = await getSettings();
  // While the sync is off, still notice changes made on Shopify (History shows them).
  if (s.shop && s.mode !== 'live') {
    await loadVariants(s.shop, s.locationId, { fresh: true }).then(v => detectShopifyChanges(s.shop!, v))
      .catch(e => logger.warn({ err: e?.message }, 'Shopify change detection failed'));
  }
  if (s.mode !== 'live' || !s.shop || !s.locationId) return;
  const doPrice = s.price && Date.now() - lastPriceRun > 29 * 60_000;
  if (doPrice) lastPriceRun = Date.now();
  await run({ dry: false, stock: s.stock, price: doPrice, trigger: 'schedule' });
  await x(`DELETE FROM shopify_sync_log WHERE "createdAt" < now() - interval '90 days'`);
}

// ── The whole chain of one ERP product ─────────────────────────────────────
/**
 * Everything that decides what the website shows for one ERP product, in order:
 * ERP product (+ other EANs adding stock) → website item → Market Prices entry (the group of its
 * colours) → the brand's price rule store → that store's page and its last reading → what the
 * next sync does with the price. Each link can be changed from the Link products page.
 */
export async function chain(productId: string) {
  const s = await requireShop();
  const [p] = await q(`SELECT p.id, p.model, p.brand, p.ean, p."isDeleted", p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost,
                              ${sellableStockSql('p')}::int AS stock, COALESCE(g."itemId", i.id) AS "itemId"
                       FROM products p LEFT JOIN price_watch_group_products g ON g."productId"=p.id LEFT JOIN price_watch_items i ON i."productId"=p.id
                       WHERE p.id=$1 LIMIT 1`, productId);
  if (!p) throw new Error('ERP product not found');
  const [l] = await q(`SELECT * FROM shopify_links WHERE "productId"=$1`, productId);
  const [asExtra] = await q(`SELECT e."variantId", m.model AS "mainModel", m.id AS "mainId" FROM shopify_link_extras e
                             LEFT JOIN shopify_links ml ON ml.shop=e.shop AND ml."variantId"=e."variantId" LEFT JOIN products m ON m.id=ml."productId" WHERE e."productId"=$1`, productId);
  const variantId = l?.variantId ?? asExtra?.variantId ?? null;
  const extras = variantId ? await q(`SELECT p.id, p.model, p.ean, (CASE WHEN p."isDeleted" THEN 0 ELSE ${sellableStockSql('p')} END)::int AS stock
                                      FROM shopify_link_extras e JOIN products p ON p.id=e."productId" WHERE e.shop=$1 AND e."variantId"=$2`, s.shop, variantId) : [];
  const [variants, base] = await Promise.all([loadVariants(s.shop, s.locationId), storefrontUrl(s.shop).catch(() => null)]);
  const v = variantId ? variants.get(variantId) : null;
  const store = s.shop.replace(/\.myshopify\.com$/, '');
  const website = variantId ? {
    variantId, name: v?.displayName ?? '(no longer on Shopify — link it again)', missing: !v,
    price: v?.price ?? null, compareAt: v?.compareAt ?? null, available: v?.available ?? null, status: v?.status ?? null,
    sku: v?.sku ?? null, barcode: v?.barcodes?.[0] ?? null,
    adminUrl: v ? `https://admin.shopify.com/store/${store}/products/${v.shopifyProductId.split('/').pop()}/variants/${v.variantId.split('/').pop()}` : null,
    websiteUrl: v && base && v.handle ? `${base}/products/${v.handle}?variant=${v.variantId.split('/').pop()}` : null,
    linkedAt: l?.linkedAt ?? null, verified: !!l && l.verifiedVariantId === l.variantId,
    syncStock: l?.syncStock ?? null, syncPrice: l?.syncPrice ?? null,
  } : null;

  // Market Prices entry: the group this product's colours share (made from the product name).
  const item = p.itemId ? (await q(`SELECT i.id, i.name, i.active, i.dismissed FROM price_watch_items i WHERE i.id=$1`, p.itemId))[0] ?? null : null;
  const members = item ? await q(`SELECT p.id, p.model, (p.id=$2) AS me FROM price_watch_group_products g JOIN products p ON p.id=g."productId" WHERE g."itemId"=$1 ORDER BY p.model`, item.id, productId) : [];
  const [rule] = await q(`SELECT store, brand FROM shopify_price_rules WHERE "brandKey"=$1`, brandKey(p.brand));
  const pages = item ? await q(`SELECT store, url, "notListed" FROM price_watch_links WHERE "itemId"=$1 ORDER BY store`, item.id) : [];
  const [snap] = item && rule ? await q(`SELECT status, pincode, price::float AS price, mrp::float AS mrp, "inStock", title, "fetchedAt", url FROM price_snapshots
                                         WHERE "itemId"=$1 AND store=$2 ORDER BY "fetchedAt" DESC LIMIT 1`, item.id, rule.store) : [];
  const [hold] = await q(`SELECT "proposedPrice"::float AS price, status, reason FROM shopify_price_holds WHERE "productId"=$1`, productId);

  // What the next sync does with the price — the same checks the sync makes.
  let next: { action: string; text: string };
  if (!l) next = { action: 'none', text: asExtra ? `This product only adds stock to the website item; its price follows ${asExtra.mainModel ?? 'the linked product'}.` : 'Not linked to the website — nothing is changed.' };
  else if (p.isDeleted) next = { action: 'none', text: 'Deleted in the ERP — price left alone.' };
  else if (!l.syncPrice) next = { action: 'none', text: 'Price sync is off for this product — the website price is left alone.' };
  else if (!s.price) next = { action: 'none', text: 'Price sync is switched off in Settings.' };
  else if (!rule) next = { action: 'none', text: `${p.brand || 'This brand'} has no price rule — the website price is left alone. Pick a store below.` };
  else if (!item) next = { action: 'none', text: 'Not on Market Prices yet — no store price to follow.' };
  else if (!v) next = { action: 'none', text: 'The website item is gone — link the product again.' };
  else {
    const other = snap ? otherVariant(p.model, snap.title) : null;
    if (other) next = { action: 'skip', text: `The ${rule.store} page shows another variant (${other}) — fix the ${rule.store} page below.` };
    else {
      const d = decidePrice({
        current: v.price, market: snap?.price ?? null, marketStatus: snap ? usableStatus(rule.store, snap.status, snap.pincode) : null,
        marketAgeHours: snap ? (Date.now() - new Date(snap.fetchedAt).getTime()) / 3_600_000 : null, marketInStock: snap?.inStock ?? null, followOutOfStock: s.followOutOfStock,
        mrp: p.mrp, cost: p.cost, maxAgeHours: s.maxAgeHours,
      });
      next = d.action === 'none' ? { action: 'none', text: `Website already at the ${rule.store} price.` }
        : d.action === 'skip' ? { action: 'skip', text: `Left alone: ${d.reason}.` }
        : d.action === 'hold' ? { action: 'hold', text: `Waits for your OK (Price approvals): ₹${Math.round(d.price!)} — ${d.reason}.` }
        : { action: 'set', text: `Next sync sets the website to ₹${Math.round(d.price!)} (${d.reason}).` };
    }
  }
  return {
    erp: { id: p.id, model: p.model, brand: p.brand, ean: p.ean, mrp: p.mrp, cost: p.cost, stock: Number(p.stock), deleted: !!p.isDeleted },
    asExtra: asExtra ? { variantId: asExtra.variantId, mainId: asExtra.mainId, mainModel: asExtra.mainModel } : null,
    extras: extras.map(e => ({ id: e.id, model: e.model, ean: e.ean, stock: Number(e.stock) })),
    websiteStockTarget: l ? websiteQuantity((p.isDeleted ? 0 : Number(p.stock)) + extras.reduce((n, e) => n + Number(e.stock), 0), 0) : null,
    website, item: item ? { ...item, members } : null,
    rule: rule ? { store: rule.store } : null, stores: STORE_KEYS,
    pages, reading: snap ?? null, hold: hold ?? null, next, maxAgeHours: s.maxAgeHours,
  };
}
