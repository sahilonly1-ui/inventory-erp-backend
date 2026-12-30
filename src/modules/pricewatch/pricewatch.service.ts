import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { BadRequestError, NotFoundError } from '../../common/errors';
import { current as currentBankOffers, waiting as waitingBankOffers, offersFor, type BankOffer } from './amazonOffers';
import { STORES, STORE_KEYS, storePaused, amazonFromApi, StoreKey, storeDef, officialDomains, normaliseStoreUrl, normaliseAdminUrl, searchUrl, resolveLink, isShortLink, storeOfUrl, urlIdentity, soldVia } from './stores';
import { sellableStockSql } from '../../common/sellableStock';
import { notListedRetryHours, leadingNotListed } from './notListed';
import { variantName, variantKey } from './variant';
import { SHOWROOM_PIN } from '../shopify/rules';
import { makeListVersions } from './listVersions';
import { gzip, gunzipSync } from 'zlib';
import { promisify } from 'util';
const gzipAsync = promisify(gzip);

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

// ── Settings ────────────────────────────────────────────────────────────────

export interface Settings {
  autoSyncInStock: boolean;      // watch every product that has stock
  autoSyncCategories: string[];  // limit the sync to these categories (empty = all)
  autoSyncBrands: string[];      // …and to these brands (empty = all)
  includeOutOfStock: boolean;    // also watch products of those brands/categories with no stock
  recentDays: number;            // …and products added/changed in the Product Master within this many days
  defaultIntervalMins: number;   // an item is due for the agent after this
  priorityIntervalMins: number;  // …and starred items after this
  stores: StoreKey[];
  batchSize: number;             // products handed to the browser agent per run
}
// The brands and categories iTechArena tracks by default (editable in Settings).
// The brand list that used to ship as the default. Every brand not on it — Ai+, HMD, Tecno, Realme,
// Vivo, Redmi … — was silently never watched, however much of it was in stock. The default is now
// every brand; a saved list that is still exactly this old default is treated as never chosen.
export const LEGACY_DEFAULT_BRANDS = ['Amazon', 'Apple', 'Boat', 'Carvaan', 'Google', 'JBL', 'Marshall', 'Motorola', 'Noise', 'Nothing', 'OnePlus', 'OPPO', 'Samsung'];
export const DEFAULT_CATEGORIES = ['Amazon & TV Stick', 'EarBuds', 'Headphones', 'LED TV', 'Party Speaker', 'Smartphone', 'SmartWatch', 'Soundbars', 'Speaker', 'Tabs'];

const DEFAULTS: Settings = {
  autoSyncInStock: true,
  autoSyncCategories: DEFAULT_CATEGORIES,
  autoSyncBrands: [],              // every brand
  includeOutOfStock: false,
  // Products added or changed in the Product Master within this many days are watched
  // even with no stock — to see where they can be bought (0 = off).
  recentDays: 90,
  defaultIntervalMins: 360,
  priorityIntervalMins: 60,
  stores: [...STORE_KEYS],
  batchSize: 5,
};

const sameNames = (a: string[], b: string[]) => {
  const A = new Set(a.map(x => String(x).trim().toLowerCase())), B = new Set(b.map(x => x.toLowerCase()));
  return A.size === B.size && [...A].every(x => B.has(x));
};

export async function getSettings(): Promise<Settings> {
  const rows = await q<{ value: any }>(`SELECT value FROM price_watch_settings WHERE key='main'`);
  const saved = { ...(rows[0]?.value ?? {}) };
  // Settings saved before brand filtering existed: start from the default lists.
  if (saved.autoSyncBrands === undefined) { delete saved.autoSyncCategories; }
  // A list nobody chose — the old shipped default, saved unchanged — means "all brands".
  if (Array.isArray(saved.autoSyncBrands) && sameNames(saved.autoSyncBrands, LEGACY_DEFAULT_BRANDS)) saved.autoSyncBrands = [];
  return { ...DEFAULTS, ...saved };
}
/** Every brand and category in the Product Master, for the Settings pickers. */
export async function settingsOptions() {
  const [brands, cats] = await Promise.all([
    q<{ b: string }>(`SELECT DISTINCT ON (lower(brand)) brand AS b FROM products WHERE "isDeleted"=false AND brand IS NOT NULL AND brand<>'' ORDER BY lower(brand), brand`),
    q<{ c: string }>(`SELECT name AS c FROM product_categories ORDER BY 1`),
  ]);
  return { brands: brands.map(r => r.b), categories: cats.map(r => r.c) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const cur = await getSettings();
  const next: Settings = { ...cur, ...patch };
  next.stores = (next.stores ?? []).filter(s => STORE_KEYS.includes(s));
  next.autoSyncBrands = [...new Set((next.autoSyncBrands ?? []).map(String).map(x => x.trim()).filter(Boolean))];
  next.autoSyncCategories = [...new Set((next.autoSyncCategories ?? []).map(String).map(x => x.trim()).filter(Boolean))];
  next.defaultIntervalMins = Math.max(30, Math.round(next.defaultIntervalMins));
  next.priorityIntervalMins = Math.max(15, Math.round(next.priorityIntervalMins));
  next.batchSize = Math.min(25, Math.max(1, Math.round(next.batchSize)));
  next.recentDays = Math.min(730, Math.max(0, Math.round(Number(next.recentDays) || 0)));
  await x(
    `INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES('main',$1::jsonb,now())
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=now()`,
    JSON.stringify(next),
  );
  notWatchedMemo = null; notWatchedCatMemo = null;   // the "not watched" lists follow the new settings at once
  return next;
}

// ── ERP sync ────────────────────────────────────────────────────────────────
// Products with stock become watch items automatically; when stock runs out
// an auto item is paused (not deleted — its history stays), and it resumes when
// stock comes back. Items the admin added by hand are never touched.

export async function syncFromInventory(): Promise<{ added: number; paused: number; resumed: number; merged: number }> {
  const s = await getSettings();

  // A product is "in scope" when its brand and category are on the lists
  // (case-insensitive; an empty list means any) and, unless out-of-stock
  // products are included, it has sellable stock (Stock Report rule).
  const stockOf = `COALESCE(${sellableStockSql('p')}, 0)`;
  const params = [s.autoSyncBrands.map(b => b.toLowerCase()), s.autoSyncCategories.map(c => c.toLowerCase()), s.includeOutOfStock, !!s.autoSyncInStock, Math.max(0, Math.round(Number(s.recentDays ?? 90)) || 0)];
  // In-scope products, plus every product an item already points at (so a hand-added
  // product is grouped with its other colours too). One query, everything in memory.
  const prods = await q<{ id: string; model: string; brand: string | null; stock: number; inScope: boolean }>(`
    WITH base AS (
      SELECT p.id, p.model, p.brand, ${stockOf}::int AS stock,
        ($5::int > 0 AND GREATEST(p."updatedAt", p."createdAt") > now() - make_interval(days => $5::int)) AS recent,
        ($4::boolean
          AND (cardinality($1::text[])=0 OR lower(p.brand) = ANY($1::text[]))
          AND (cardinality($2::text[])=0 OR lower(c.name) = ANY($2::text[]))) AS listed
      FROM products p LEFT JOIN product_categories c ON c.id=p."categoryId"
      WHERE p."isDeleted"=false
        AND (EXISTS (SELECT 1 FROM price_watch_items i WHERE i."productId"=p.id)
          OR ($4::boolean
            AND (cardinality($1::text[])=0 OR lower(p.brand) = ANY($1::text[]))
            AND (cardinality($2::text[])=0 OR lower(c.name) = ANY($2::text[]))))
    )
    SELECT id, model, brand, stock, (listed AND ($3::boolean OR stock > 0 OR recent)) AS "inScope" FROM base`, ...params);
  const items = await q<{ id: string; productId: string | null; groupKey: string | null; name: string; brand: string | null; source: string; priority: boolean; active: boolean; dismissed: boolean }>(
    `SELECT id, "productId", "groupKey", name, brand, source, priority, active, dismissed FROM price_watch_items`);
  const mapRows = await q<{ itemId: string; productId: string }>(`SELECT "itemId", "productId" FROM price_watch_group_products`);

  // Group products by brand + colour-free name.
  type G = { key: string; name: string; brand: string | null; products: typeof prods; inScope: boolean };
  const groups = new Map<string, G>();
  for (const p of prods) {
    const key = variantKey(p.brand, p.model);
    let g = groups.get(key);
    if (!g) { g = { key, name: variantName(p.model), brand: p.brand, products: [], inScope: false }; groups.set(key, g); }
    g.products.push(p);
    if (p.inScope) g.inScope = true;
  }
  const itemByKey = new Map(items.filter(i => i.groupKey).map(i => [i.groupKey!, i]));
  const itemsByProduct = new Map<string, typeof items>();
  for (const i of items) if (i.productId) itemsByProduct.set(i.productId, [...(itemsByProduct.get(i.productId) ?? []), i]);

  const toInsert: { key: string; name: string; brand: string | null; rep: string }[] = [];
  const toRename: { id: string; key: string; name: string; brand: string | null }[] = [];
  const merges: { loser: string; keeper: string }[] = [];
  const raise: { id: string; priority: boolean; manual: boolean }[] = [];
  const keeperOf = new Map<string, string>();         // group key → item id (existing only)

  for (const g of groups.values()) {
    // Only groups that are in scope or already watched become / stay items.
    const related = new Map<string, (typeof items)[number]>();
    const byKey = itemByKey.get(g.key); if (byKey) related.set(byKey.id, byKey);
    for (const p of g.products) for (const i of itemsByProduct.get(p.id) ?? []) related.set(i.id, i);
    if (!related.size && !g.inScope) continue;
    const rep = [...g.products].sort((a, b) => b.stock - a.stock)[0];
    if (!related.size) { toInsert.push({ key: g.key, name: g.name, brand: g.brand, rep: rep.id }); continue; }
    // Keeper: the item already holding this key, else a visible one, else a starred/hand-added one.
    const cands = [...related.values()].sort((a, b) =>
      Number(b.groupKey === g.key) - Number(a.groupKey === g.key) || Number(a.dismissed) - Number(b.dismissed)
      || Number(b.priority) - Number(a.priority) || Number(b.source === 'manual') - Number(a.source === 'manual'));
    const keeper = cands[0];
    keeperOf.set(g.key, keeper.id);
    if (keeper.groupKey !== g.key || keeper.name !== g.name || keeper.brand !== g.brand) toRename.push({ id: keeper.id, key: g.key, name: g.name, brand: g.brand });
    const losers = cands.slice(1);
    for (const l of losers) merges.push({ loser: l.id, keeper: keeper.id });
    if (losers.some(l => l.priority && !keeper.priority) || losers.some(l => l.source === 'manual' && keeper.source !== 'manual') || (keeper.dismissed && losers.some(l => !l.dismissed))) {
      raise.push({ id: keeper.id, priority: keeper.priority || losers.some(l => l.priority), manual: keeper.source === 'manual' || losers.some(l => l.source === 'manual') });
    }
  }

  // 1. Merge items of the same variant into one: history and pages move to the keeper.
  if (merges.length) {
    const L = merges.map(m => m.loser), K = merges.map(m => m.keeper);
    await x(`UPDATE price_snapshots s SET "itemId"=m.keeper FROM unnest($1::text[], $2::text[]) AS m(loser, keeper) WHERE s."itemId"=m.loser`, L, K);
    // A page the admin set on any colour wins over one found automatically.
    await x(`INSERT INTO price_watch_links("itemId",store,url,"lockedByUser","notListed","discoveredAt","updatedAt")
             SELECT DISTINCT ON (m.keeper, l.store) m.keeper, l.store, l.url, l."lockedByUser", l."notListed", l."discoveredAt", now()
             FROM price_watch_links l JOIN unnest($1::text[], $2::text[]) AS m(loser, keeper) ON l."itemId"=m.loser
             ORDER BY m.keeper, l.store, l."lockedByUser" DESC, (l.url IS NOT NULL) DESC, l."updatedAt" DESC
             ON CONFLICT("itemId",store) DO UPDATE SET url=EXCLUDED.url, "lockedByUser"=EXCLUDED."lockedByUser", "notListed"=EXCLUDED."notListed", "updatedAt"=now()
             WHERE price_watch_links."lockedByUser"=false AND (EXCLUDED."lockedByUser" OR price_watch_links.url IS NULL)`, L, K);
    await x(`DELETE FROM price_watch_items WHERE id = ANY($1::text[])`, L);
  }
  if (raise.length) {
    await x(`UPDATE price_watch_items i SET priority=r.priority, source=CASE WHEN r.manual THEN 'manual' ELSE i.source END, dismissed=false, "updatedAt"=now()
             FROM unnest($1::text[], $2::boolean[], $3::boolean[]) AS r(id, priority, manual) WHERE i.id=r.id`,
      raise.map(r => r.id), raise.map(r => r.priority), raise.map(r => r.manual));
  }
  // 2. Keepers take the variant name (no colour).
  if (toRename.length) {
    await x(`UPDATE price_watch_items i SET "groupKey"=r.key, name=r.name, brand=r.brand, "updatedAt"=now()
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS r(id, key, name, brand) WHERE i.id=r.id`,
      toRename.map(r => r.id), toRename.map(r => r.key), toRename.map(r => r.name), toRename.map(r => r.brand));
  }
  // 3. New variants in stock.
  let added = 0;
  if (toInsert.length) {
    const rows = await q<{ id: string; groupKey: string }>(
      `INSERT INTO price_watch_items("productId", "groupKey", name, brand, source)
       SELECT r.rep, r.key, r.name, r.brand, 'auto' FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS r(key, name, brand, rep)
       ON CONFLICT DO NOTHING RETURNING id, "groupKey"`,
      toInsert.map(r => r.key), toInsert.map(r => r.name), toInsert.map(r => r.brand), toInsert.map(r => r.rep));
    added = rows.length;
    for (const r of rows) keeperOf.set(r.groupKey, r.id);
  }
  // 4. Which products (colours) belong to which item — rewritten only when it changed.
  const want = new Map<string, string>();
  for (const g of groups.values()) { const id = keeperOf.get(g.key); if (id) for (const p of g.products) want.set(p.id, id); }
  const have = new Map(mapRows.map(r => [r.productId, r.itemId]));
  const changed = [...want].filter(([pid, iid]) => have.get(pid) !== iid);
  if (changed.length) {
    await x(`INSERT INTO price_watch_group_products("productId","itemId") SELECT * FROM unnest($1::text[], $2::text[])
             ON CONFLICT("productId") DO UPDATE SET "itemId"=EXCLUDED."itemId"`, changed.map(c => c[0]), changed.map(c => c[1]));
  }
  // 5. Auto items follow stock: paused when no colour of the variant is in scope, resumed when one is.
  const inScopeIds = [...groups.values()].filter(g => g.inScope).map(g => keeperOf.get(g.key)).filter(Boolean) as string[];
  const live = new Set(inScopeIds);
  const after = items.filter(i => !merges.some(m => m.loser === i.id));
  const pauseIds = after.filter(i => i.source === 'auto' && i.active && !i.priority && i.productId && !live.has(i.id)).map(i => i.id);
  const resumeIds = after.filter(i => i.source === 'auto' && !i.active && !i.dismissed && live.has(i.id)).map(i => i.id);
  if (pauseIds.length) await x(`UPDATE price_watch_items SET active=false, requested=false, "updatedAt"=now() WHERE id = ANY($1::text[])`, pauseIds);
  if (resumeIds.length) await x(`UPDATE price_watch_items SET active=true, "updatedAt"=now() WHERE id = ANY($1::text[])`, resumeIds);
  if (merges.length || added) logger.info({ merged: merges.length, added, paused: pauseIds.length, resumed: resumeIds.length }, 'price-watch: synced by variant');
  return { added, paused: pauseIds.length, resumed: resumeIds.length, merged: merges.length };
}

// ── Reading ─────────────────────────────────────────────────────────────────

// The list is costly (every store's latest reading of every product, the website prices), so
// the screen is never made to wait for it if a copy exists:
//  - a copy is kept in memory and answered at once; when older than LIST_FRESH_MS a new one is
//    made beside it (up to LIST_STALE_MS old; past that the screen waits for a new one). The
//    answer says when its copy was made, so the screen asks again soon after an old one;
//  - while someone has looked at Market Prices in the last half hour, the copy is renewed every
//    minute in the background, so the next visit is fresh and instant;
//  - the last copy is also saved in the database and read back after a restart (Render restarts
//    on every deploy), so the first visit after a deploy is instant too.
// A change made through Market Prices marks the copy dirty: the next read waits for a new one, so
// the change shows at once.
const LIST_FRESH_MS = 15_000, LIST_STALE_MS = 12 * 3_600_000, KEEP_WARM_MS = 30 * 60_000;
let listCache: { at: number; data: any[] } | null = null;
let listDirty = false;
let listInflight: Promise<any[]> | null = null;
let lastListAsk = 0, lastSaved = 0;
export function forgetList() { listDirty = true; }
/** When the list last answered was made (ms), so the screen can ask again soon after an old copy. */
export function listBuiltAt() { return listCache?.at ?? Date.now(); }
function rebuildList() {
  if (!listInflight) {
    listDirty = false;
    const mine = buildItems().then(d => {
      if (listInflight === mine) { listCache = { at: Date.now(), data: d }; noteVersions(d); }
      saveListCopy(d).catch(() => undefined);
      return d;
    }).finally(() => { if (listInflight === mine) listInflight = null; });
    listInflight = mine;
  }
  return listInflight;
}
export async function listItems(): Promise<any[]> {
  lastListAsk = Date.now();
  if (!listCache) await loadListCopy().catch(() => undefined);
  const age = listCache ? Date.now() - listCache.at : Infinity;
  if (listDirty && listInflight) await listInflight.catch(() => undefined);   // a build already under way may predate the change
  if (listDirty || !listCache || age >= LIST_STALE_MS) return rebuildList();
  if (age >= LIST_FRESH_MS) rebuildList().catch(() => undefined);
  return listCache.data;
}
const versions = makeListVersions();
let numbered: any[] | null = null;   // the list the version numbers are about
function noteVersions(d: any[]) { versions.note(d); numbered = d; }
/** The list for a screen: whole, or only what changed since the version it has (listVersions.ts). */
export async function listFor(since: string | null) {
  const items = await listItems();
  // Not the build that was numbered (a newer one has just replaced it): sent whole, without a number.
  return items === numbered ? versions.since(items, since) : { items, version: null };
}

/** Saved at most every 30 minutes, compressed: it only has to be there after a restart. */
async function saveListCopy(d: any[]) {
  if (Date.now() - lastSaved < 30 * 60_000) return;
  lastSaved = Date.now();
  await x(`CREATE TABLE IF NOT EXISTS price_watch_list_copy (id int PRIMARY KEY, at timestamptz NOT NULL, data text NOT NULL)`);
  await x(`INSERT INTO price_watch_list_copy (id, at, data) VALUES (1, now(), $1) ON CONFLICT (id) DO UPDATE SET at=now(), data=EXCLUDED.data`, 'gz:' + (await gzipAsync(JSON.stringify(d))).toString('base64'));
}
let copyTried = false;
async function loadListCopy() {
  if (copyTried) return;
  copyTried = true;
  const r = await q(`SELECT at, data FROM price_watch_list_copy WHERE id=1`).catch(() => []);
  if (!r[0] || listCache) return;
  const text = r[0].data.startsWith('gz:') ? gunzipSync(Buffer.from(r[0].data.slice(3), 'base64')).toString('utf8') : r[0].data;
  listCache = { at: new Date(r[0].at).getTime(), data: JSON.parse(text) };
  noteVersions(listCache.data);
}
/** Start-up: read the saved copy, then make a new one; afterwards keep it warm while in use. */
export async function warmList() {
  await loadListCopy().catch(() => undefined);
  await rebuildList().catch(() => undefined);
  setInterval(() => {
    if (Date.now() - lastListAsk > KEEP_WARM_MS) return;
    if (listCache && Date.now() - listCache.at < 45_000) return;
    rebuildList().catch(() => undefined);
  }, 60_000).unref?.();
}

async function buildItems() {
  const t0 = Date.now();
  try { return await buildItemsNow(); } finally { logger.info({ ms: Date.now() - t0, ...phase }, 'price-watch: list built'); }
}
const phase: Record<string, number> = {};
async function buildItemsNow() {
  maybeSync().catch(() => undefined);   // the 30-minute catalogue sync runs beside, never in the way of the screen
  // The entries first (a quick read), so the slower reads below can all run at the same time.
  const ids = (await q(`SELECT id FROM price_watch_items WHERE dismissed=false`)).map((r: any) => r.id as string);
  if (!ids.length) return [];
  const itemsP = q(`
    SELECT i.*, p.ean, p."sellingPrice"::float AS "ourPrice",
           COALESCE((SELECT MIN(sp2.price) FROM price_watch_group_products g2 JOIN spec_prices sp2 ON sp2."productId"=g2."productId" WHERE g2."itemId"=i.id), sp.price)::float AS "specPrice",
           c.name AS category,
           COALESCE((SELECT SUM(${sellableStockSql('p2')}) FROM price_watch_group_products g2 JOIN products p2 ON p2.id=g2."productId" WHERE g2."itemId"=i.id),
                    ${sellableStockSql('p')}, 0)::int AS stock,
           (SELECT COUNT(*)::int FROM price_watch_group_products g3 WHERE g3."itemId"=i.id) AS colours
    FROM price_watch_items i
    LEFT JOIN products p ON p.id=i."productId"
    LEFT JOIN product_categories c ON c.id=p."categoryId"
    LEFT JOIN spec_prices sp ON sp."productId"=i."productId"
    WHERE i.id = ANY($1::text[])
    ORDER BY i.priority DESC, i.active DESC, i.name`, ids);
  // The ERP products behind each entry (every colour of a group), for the website price.
  const membersP = q(`SELECT "itemId", "productId" FROM price_watch_group_products WHERE "itemId" = ANY($1::text[])`, ids);
  // Latest reading (and latest good one) of every product × store: one index lookup each,
  // instead of sorting the whole 90-day history.
  const COLS = `id, "itemId", store, url, status, price, mrp, "inStock", title, offers, "effectivePrice", "bestOffer", "priceText", notes, method, "fetchedAt"`;
  const lastOf = () => q(`SELECT s.* FROM unnest($1::text[]) AS it(id) CROSS JOIN unnest($2::text[]) AS st(store)
      CROSS JOIN LATERAL (SELECT ${COLS} FROM price_snapshots ps WHERE ps."itemId"=it.id AND ps.store=st.store
                          ORDER BY ps."fetchedAt" DESC LIMIT 1) s`, ids, STORE_KEYS);
  // The last good reading is wanted only where the latest one is not usable (an error, not
  // listed…): looked up for those pairs alone, after the latest readings, instead of for every
  // product × store (that search walks back past every failed reading and was most of the wait).
  const lastGoodOf = async (latestRows: any[]) => {
    const need = latestRows.filter(r => !['ok', 'suspect'].includes(r.status));
    if (!need.length) return [];
    return q(`SELECT s.* FROM unnest($1::text[], $2::text[]) AS pr(id, store)
      CROSS JOIN LATERAL (SELECT ${COLS} FROM price_snapshots ps WHERE ps."itemId"=pr.id AND ps.store=pr.store AND ps.status IN ('ok','suspect')
                          ORDER BY ps."fetchedAt" DESC LIMIT 1) s`, need.map(r => r.itemId), need.map(r => r.store));
  };
  // Website prices: from the Shopify copy when there is one. A cold read of the whole catalogue
  // (after a restart) takes several seconds; the list is not held up longer than 4 s for it —
  // it is built without website prices and built again as soon as they arrive.
  const productsOf = new Map<string, string[]>();
  const membersReady = Promise.all([itemsP, membersP]).then(([items, members]) => {
    for (const m of members as any[]) productsOf.set(m.itemId, [...(productsOf.get(m.itemId) ?? []), m.productId]);
    for (const i of items as any[]) if (!productsOf.has(i.id) && i.productId) productsOf.set(i.id, [i.productId]);
  });
  const webP = membersReady.then(() => import('../shopify/sync.service'))
    .then(m => m.websiteListing([...new Set([...productsOf.values()].flat())], { stale: true })).catch(() => new Map<string, any>());
  const webOrLater = membersReady.catch(() => undefined).then(() => Promise.race([webP, new Promise<null>(r => setTimeout(() => r(null), 4000))])).then(w => {
    if (w) return w;
    webP.then(() => { listDirty = true; rebuildList().catch(() => undefined); }).catch(() => undefined);
    return new Map<string, any>();
  });
  const timed = (k: string, p: Promise<any>): Promise<any> => { const t = Date.now(); return p.then(v => { phase[k] = Date.now() - t; return v; }); };
  const [items, web, [latest, good], links] = await Promise.all([
    timed('items', itemsP),
    timed('web', webOrLater),
    timed('latest', lastOf()).then(async l => [l, await timed('good', lastGoodOf(l))] as [any[], any[]]),
    timed('links', q(`SELECT * FROM price_watch_links WHERE "itemId" = ANY($1::text[])`, ids)),
  ]);
  const bankOffers = amazonFromApi() ? await currentBankOffers().catch(() => []) : [];
  const byKey = (rows: any[]) => new Map<string, any>(rows.map(r => [`${r.itemId}|${r.store}`, r]));
  const latestOf = byKey(latest), goodOf = byKey(good), linkOf = byKey(links);
  const num = (v: any) => (v === null || v === undefined ? null : Number(v));
  // Best offer worked out again from the stored offers, so a change in how offers are
  // ranked shows at once (not only after the next scan).
  const clean = (s: any) => {
    if (!s) return s;
    const out = { ...s, price: num(s.price), mrp: num(s.mrp), effectivePrice: num(s.effectivePrice) };
    const all = Array.isArray(s.offers) ? s.offers.filter((o: any) => typeof o?.value === 'number') : [];
    out.offers = (Array.isArray(s.offers) ? s.offers : []).filter((o: any) => !emiOnly(o));
    if (all.length && out.price) {
      const b = bestOfferOf(all);
      out.bestOffer = b ? offerLabel(b) : null;
      out.effectivePrice = b ? out.price - b.value : null;
    }
    return out;
  };

  return items.map(i => {
    const stores: Record<string, any> = {};
    for (const k of STORE_KEYS) {
      // Not read any more: an old price must not look current or win "best deal". The link is kept.
      const api = k === 'amazon' && amazonFromApi();
      if (storePaused(k) && !api) { stores[k] = { link: linkOf.get(`${i.id}|${k}`) ?? null, latest: null, lastGood: null }; continue; }
      const l = linkOf.get(`${i.id}|${k}`);
      // From before Amazon's API took over: an old scraped price is not shown as if it were new.
      const ours = (r: any) => (api && r?.method !== 'amazon-api' ? undefined : r);
      // Amazon's bank offers come from the admin's list as it is today, not from when the price was read.
      const withBank = (r: any) => (api && r ? { ...r, ...bankPart(r.price == null ? null : Number(r.price), bankOffers, i, couponsOf(r.offers)) } : r);
      const last = withBank(ours(latestOf.get(`${i.id}|${k}`)));
      const g = withBank(ours(goodOf.get(`${i.id}|${k}`)));
      // The last good reading is only shown when the latest one isn't usable: not sent twice otherwise (keeps the list small).
      const latestUsable = last && ['ok', 'suspect'].includes(last.status);
      stores[k] = { link: l ?? null, latest: clean(last) ?? null, lastGood: latestUsable ? null : clean(g) ?? null };
    }
    // Ai+: the brand site's Buy button opens Flipkart, so it is in stock when Flipkart is.
    const via = soldVia(i.brand);
    const vs = via ? stores[via]?.latest : null;
    if (via && vs && ['ok', 'suspect'].includes(vs.status) && typeof vs.inStock === 'boolean') {
      for (const s of [stores.official?.latest, stores.official?.lastGood]) if (s) { s.inStock = vs.inStock; s.stockVia = via; }
    }
    // itecharena.com: price now (lowest of its colours), MRP, stock, and the page.
    const ws = (productsOf.get(i.id) ?? []).map(id => web.get(id)).filter(Boolean) as any[];
    const priced = ws.filter(w => w.price != null).sort((a, b) => a.price - b.price);
    const website = ws.length ? {
      price: priced[0]?.price ?? null, maxPrice: priced.length ? priced[priced.length - 1].price : null,
      compareAt: priced[0]?.compareAt ?? null, linked: ws.length,
      inStock: ws.some(w => (w.available ?? 0) > 0), active: ws.some(w => w.status === 'ACTIVE'),
      websiteUrl: (priced[0] ?? ws[0]).websiteUrl, adminUrl: (priced[0] ?? ws[0]).adminUrl,
    } : null;
    return { ...i, stores, website };
  });
}

/**
 * Price drops that matter: the product is cheaper now than the market low at the start
 * of the period (24 h / 3 / 7 / 30 days ago).
 *
 *  - Market low then: the cheapest in-stock price on any store, each store's last clean
 *    reading in the 7 days before the period began.
 *  - Market low now: the cheapest in-stock price on any store today. A store that sells
 *    at the same price as another is not a drop (nothing got cheaper for a buyer).
 *  - The store setting today's low must have been watched before the period began, or
 *    have been dearer when first found, so a newly found cheap link is not taken for a cut.
 *  - A product watched for less time than the period is compared from a day after its
 *    first reading (so "90 days" means "since we started watching it").
 *
 * This compares where the price was with where it is, so a store that wobbles
 * (₹12,999 → ₹13,999 → ₹12,999) after a real cut still shows the cut — the old version
 * only looked at each store's last change and missed it when that change was upward.
 */
// Each product's first clean reading, which never changes: read once and refreshed now and then,
// because working it out scans every snapshot.
let firstSeen: { at: number; ids: string[]; times: Date[] } | null = null;
let firstSeenLoading: Promise<NonNullable<typeof firstSeen>> | null = null;
function loadFirstReadings() {
  firstSeenLoading ??= q(`SELECT "itemId", MIN("fetchedAt") AS f FROM price_snapshots WHERE status='ok' AND price IS NOT NULL GROUP BY "itemId"`)
    .then(r => (firstSeen = { at: Date.now(), ids: r.map((x: any) => x.itemId), times: r.map((x: any) => new Date(x.f)) }))
    .finally(() => { firstSeenLoading = null; });
  return firstSeenLoading;
}
/** Read at start-up; afterwards a stale copy is used while a fresh one loads in the background. */
export async function firstReadings() {
  if (!firstSeen) return loadFirstReadings();
  if (Date.now() - firstSeen.at > 3 * 3_600_000) void loadFirstReadings().catch(() => undefined);
  return firstSeen;
}

export async function priceDrops(days = 1) {
  const d = Math.min(90, Math.max(1, Math.round(days)));
  const t0 = new Date(Date.now() - d * 86_400_000);
  const fs = await firstReadings();
  const rows = await q(`
    WITH it0 AS (
      -- the period starts at "days ago", or a day after this product's first reading when it is
      -- watched for less time than that ("90 days" = since tracking began)
      SELECT f."itemId", GREATEST($1::timestamptz, f.first + interval '1 day') AS t0
      FROM unnest($2::text[], $3::timestamptz[]) AS f("itemId", first)
    ),
    cur AS (
      SELECT DISTINCT ON ("itemId", store) "itemId", store, status, price::float AS price, url, "inStock",
             "effectivePrice"::float AS "effectivePrice", "bestOffer", "fetchedAt"
      FROM price_snapshots WHERE status IN ('ok','suspect') AND "fetchedAt" > now() - interval '5 days'
      ORDER BY "itemId", store, "fetchedAt" DESC
    ),
    live AS (SELECT * FROM cur WHERE status='ok' AND price IS NOT NULL AND "inStock" IS DISTINCT FROM false),
    ref AS (
      SELECT DISTINCT ON (s."itemId", s.store) s."itemId", s.store, s.price::float AS price, s."inStock", s."fetchedAt"
      FROM price_snapshots s JOIN it0 ON it0."itemId"=s."itemId"
      WHERE s.status='ok' AND s.price IS NOT NULL AND s."fetchedAt" <= it0.t0 AND s."fetchedAt" > it0.t0 - interval '7 days'
      ORDER BY s."itemId", s.store, s."fetchedAt" DESC
    ),
    reflow AS (
      SELECT DISTINCT ON ("itemId") "itemId", store, price, "fetchedAt" FROM ref
      WHERE "inStock" IS DISTINCT FROM false ORDER BY "itemId", price, "fetchedAt" DESC
    ),
    cand AS (
      -- A store counts when it was watched before the period, or when it was dearer than today
      -- when first found (it fell while watched). A link found already at a low price is no cut.
      SELECT l.*, it0.t0,
             (EXISTS (SELECT 1 FROM price_snapshots h WHERE h."itemId"=l."itemId" AND h.store=l.store AND h.status='ok'
                        AND h."fetchedAt" <= it0.t0 AND h."fetchedAt" > it0.t0 - interval '30 days')
              OR (SELECT f.price::float FROM price_snapshots f WHERE f."itemId"=l."itemId" AND f.store=l.store AND f.status='ok' AND f.price IS NOT NULL
                    ORDER BY f."fetchedAt" LIMIT 1) > l.price + 0.5) AS known
      FROM live l JOIN it0 ON it0."itemId"=l."itemId"
    ),
    low AS (
      -- today's cheapest store; at a tie, one that counts
      SELECT DISTINCT ON ("itemId") * FROM cand ORDER BY "itemId", price, known DESC
    )
    SELECT i.id AS "itemId", i.name, i.brand, n.store, n.price AS "now", r.price AS was, r.store AS "wasStore", r."fetchedAt" AS "prevAt",
           rs.price AS "storeWas",
           COALESCE(pc.name, (SELECT c2.name FROM price_watch_group_products g4 JOIN products p4 ON p4.id=g4."productId"
                                JOIN product_categories c2 ON c2.id=p4."categoryId" WHERE g4."itemId"=i.id LIMIT 1)) AS category,
           pi."sellingPrice"::float AS mrp,
           n.url, n."inStock", n."effectivePrice", n."bestOffer", n."fetchedAt",
           -- since when this store has been at today's price or lower, without going above it
           (SELECT MIN(s2."fetchedAt") FROM price_snapshots s2
             WHERE s2."itemId"=n."itemId" AND s2.store=n.store AND s2.status='ok' AND s2.price IS NOT NULL
               AND s2."fetchedAt" > GREATEST(n.t0, COALESCE((SELECT MAX(s3."fetchedAt") FROM price_snapshots s3
                     WHERE s3."itemId"=n."itemId" AND s3.store=n.store AND s3.status='ok' AND s3.price::float > n.price + 0.5
                       AND s3."fetchedAt" > n.t0), n.t0))) AS "droppedAt",
           COALESCE((SELECT SUM(${sellableStockSql('p2')}) FROM price_watch_group_products g2 JOIN products p2 ON p2.id=g2."productId" WHERE g2."itemId"=i.id),
                    (SELECT ${sellableStockSql('p')} FROM products p WHERE p.id=i."productId"), 0)::int AS stock,
           (SELECT COALESCE(json_agg(json_build_object('store', o.store, 'price', o.price)), '[]'::json)
              FROM live o WHERE o."itemId"=n."itemId" AND o.store<>n.store) AS others
    FROM low n
    JOIN reflow r ON r."itemId"=n."itemId"
    LEFT JOIN ref rs ON rs."itemId"=n."itemId" AND rs.store=n.store
    JOIN price_watch_items i ON i.id=n."itemId" AND i.dismissed=false
    LEFT JOIN products pi ON pi.id=i."productId"
    LEFT JOIN product_categories pc ON pc.id=pi."categoryId"
    WHERE n.known
      AND r.price - n.price >= GREATEST(20, r.price * 0.01)
      AND n.price > r.price * 0.4                -- a fall of more than 60% is a misread, not a deal
    LIMIT 3000`, t0, fs.ids, fs.times);

  type P = { store: string; price: number };
  return (rows as any[]).map(r => {
    const now = Number(r.now), was = Number(r.was);
    const others: P[] = ((r.others ?? []) as P[]).map(o => ({ store: o.store, price: Number(o.price) })).sort((a, b) => a.price - b.price);
    return {
      itemId: r.itemId, name: r.name, brand: r.brand, category: r.category, mrp: r.mrp == null ? null : Number(r.mrp),
      store: r.store, now, was, wasStore: r.wasStore, storeWas: r.storeWas == null ? null : Number(r.storeWas),
      drop: was - now, pct: Math.round(((was - now) / was) * 1000) / 10,
      droppedAt: r.droppedAt ?? r.fetchedAt, prevAt: r.prevAt, url: r.url, inStock: r.inStock,
      // (readings from before EMI offers were left out may still carry one)
      effectivePrice: r.effectivePrice == null || / · EMI$/.test(r.bestOffer ?? '') ? null : Number(r.effectivePrice),
      bestOffer: / · EMI$/.test(r.bestOffer ?? '') ? null : r.bestOffer, stock: Number(r.stock),
      matchedBy: others.filter(o => Math.round(o.price) === Math.round(now)).map(o => o.store),
      nextBest: others.find(o => o.price > now) ?? null,
    };
  }).sort((a, b) => b.pct - a.pct);
}

export async function history(itemId: string, days = 30) {
  const rows = await q(
    `SELECT store, price::float, "effectivePrice"::float, status, "fetchedAt" FROM price_snapshots
     WHERE "itemId"=$1 AND "fetchedAt" > now() - make_interval(days => $2::int) AND status IN ('ok','suspect')
     ORDER BY "fetchedAt"`, itemId, Math.round(days));
  return rows;
}

// ── Writing ─────────────────────────────────────────────────────────────────

export async function addItem(body: { productId?: string; name?: string; brand?: string; variant?: string; priority?: boolean }) {
  if (body.productId) {
    const p = await prisma.product.findFirst({ where: { id: body.productId, isDeleted: false } });
    if (!p) throw new NotFoundError('Product not found');
    // Another colour of this variant is already watched: that entry covers it.
    const existing = (await q(`SELECT i.* FROM price_watch_items i WHERE i."groupKey"=$1`, variantKey(p.brand, p.model)))[0];
    if (existing) {
      await x(`UPDATE price_watch_items SET dismissed=false, active=true, priority=(priority OR $2), "updatedAt"=now() WHERE id=$1`, existing.id, !!body.priority);
      await x(`INSERT INTO price_watch_group_products("productId","itemId") VALUES($1,$2) ON CONFLICT("productId") DO UPDATE SET "itemId"=EXCLUDED."itemId"`, p.id, existing.id);
      await requestRefresh(existing.id);
      return existing;
    }
    const rows = await q(
      `INSERT INTO price_watch_items("productId",name,brand,variant,source,priority)
       VALUES($1,$2,$3,$4,'manual',$5)
       ON CONFLICT ("productId") WHERE "productId" IS NOT NULL
       DO UPDATE SET dismissed=false, active=true, variant=COALESCE(EXCLUDED.variant, price_watch_items.variant), "updatedAt"=now()
       RETURNING *`, p.id, variantName(p.model), p.brand, body.variant || null, !!body.priority);
    await x(`UPDATE price_watch_items SET "groupKey"=$2 WHERE id=$1`, rows[0].id, variantKey(p.brand, p.model));
    await x(`INSERT INTO price_watch_group_products("productId","itemId") VALUES($1,$2) ON CONFLICT("productId") DO UPDATE SET "itemId"=EXCLUDED."itemId"`, p.id, rows[0].id);
    await requestRefresh(rows[0].id);
    return rows[0];
  }
  const name = body.name?.trim();
  if (!name) throw new BadRequestError('Product name is required');
  const rows = await q(
    `INSERT INTO price_watch_items(name,brand,variant,source,priority) VALUES($1,$2,$3,'manual',$4) RETURNING *`,
    name, body.brand?.trim() || null, body.variant?.trim() || null, !!body.priority);
  await requestRefresh(rows[0].id);
  return rows[0];
}

export async function updateItem(id: string, b: { active?: boolean; priority?: boolean; variant?: string | null; name?: string; brand?: string | null }) {
  const sets: string[] = []; const p: unknown[] = [];
  const add = (col: string, v: unknown) => { p.push(v); sets.push(`"${col}"=$${p.length}`); };
  if (b.active !== undefined) add('active', !!b.active);
  if (b.priority !== undefined) add('priority', !!b.priority);
  if (b.variant !== undefined) add('variant', b.variant?.trim() || null);
  if (b.name !== undefined && b.name.trim()) add('name', b.name.trim());
  if (b.brand !== undefined) add('brand', b.brand?.trim() || null);
  if (!sets.length) return;
  p.push(id);
  await x(`UPDATE price_watch_items SET ${sets.join(',')}, "updatedAt"=now() WHERE id=$${p.length}`, ...p);
  // A changed variant/name means the stored pages may be the wrong ones.
  if (b.variant !== undefined || b.name !== undefined) {
    await requestRefresh(id, true);
  }
}

export async function removeItem(id: string) {
  const rows = await q(`SELECT source FROM price_watch_items WHERE id=$1`, id);
  if (!rows.length) throw new NotFoundError('Item not found');
  // An auto item would just come back on the next sync, so it is hidden instead.
  if (rows[0].source === 'auto') await x(`UPDATE price_watch_items SET dismissed=true, active=false WHERE id=$1`, id);
  else await x(`DELETE FROM price_watch_items WHERE id=$1`, id);
}

export async function setLink(itemId: string, store: StoreKey, url: string | null, notListed = false) {
  const item = (await q(`SELECT brand FROM price_watch_items WHERE id=$1`, itemId))[0];
  if (!item) throw new NotFoundError('Item not found');
  if (!storeDef(store)) throw new BadRequestError('Unknown store');
  let clean: string | null = null;
  if (url) {
    let full = url.trim();
    if (!/^https?:\/\//i.test(full)) full = 'https://' + full;
    // Share links (amzn.in/d/…, dl.flipkart.com/s/…) are followed to the real page.
    if (isShortLink(full)) full = await resolveLink(full);
    // An Amazon link pasted under Flipkart (or similar) is saved under the store it belongs to.
    const owner = storeOfUrl(full);
    if (owner && owner !== store) store = owner;
    clean = normaliseAdminUrl(store, full, item.brand);
    if (!clean) {
      throw new BadRequestError(isShortLink(full)
        ? `Couldn't open that share link from the server. Open it in your browser and paste the full ${storeDef(store)!.label} page address instead.`
        : `That link isn't a ${storeDef(store)!.label} page. Paste the product page link from ${storeDef(store)!.label}.`);
    }
  }
  // url=null & notListed=false → forget it and let discovery search again.
  const locked = !!clean || notListed;
  await x(
    `INSERT INTO price_watch_links("itemId",store,url,"lockedByUser","notListed","discoveredAt","updatedAt")
     VALUES($1,$2,$3,$4,$5,now(),now())
     ON CONFLICT("itemId",store) DO UPDATE SET url=EXCLUDED.url,"lockedByUser"=EXCLUDED."lockedByUser","notListed"=EXCLUDED."notListed","discoveredAt"=now(),"updatedAt"=now()`,
    itemId, store, clean, locked, notListed);
  if (!clean && !notListed) await x(`DELETE FROM price_watch_links WHERE "itemId"=$1 AND store=$2`, itemId, store);
  if (!notListed) await requestRefresh(itemId);
}

// ── Browser agent hand-off ──────────────────────────────────────────────────
// Prices are read by Claude in Chrome on the admin's own computer: a real
// browser on an Indian connection, so stores don't block it and JavaScript
// prices/offer popups render. It opens /market-prices/agent in the ERP, takes
// the jobs listed there, visits each store and posts what it saw back here.
// No paid API or scraping service is involved.

// How long a store is left alone after "not listed" depends on how many checks in a row said so (notListed.ts).

/**
 * "Remove link": the page shown for a store is the wrong product. It is forgotten with
 * every price read from it, never picked again for this product, and the store is
 * searched once more — if nothing right turns up, the store shows no price instead of
 * a wrong one.
 */
export async function removeLink(itemId: string, store: StoreKey) {
  const item = (await q(`SELECT id FROM price_watch_items WHERE id=$1`, itemId))[0];
  if (!item) throw new NotFoundError('Item not found');
  const urls = new Set<string>();
  for (const r of await q<{ url: string | null }>(`SELECT url FROM price_watch_links WHERE "itemId"=$1 AND store=$2`, itemId, store)) if (r.url) urls.add(r.url);
  for (const r of await q<{ url: string | null }>(
    `SELECT DISTINCT ON (store) url FROM price_snapshots WHERE "itemId"=$1 AND store=$2 AND url IS NOT NULL ORDER BY store, "fetchedAt" DESC`, itemId, store)) if (r.url) urls.add(r.url);
  for (const u of urls) {
    await x(`INSERT INTO price_watch_rejected("itemId",store,url) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, itemId, store, u);
    await x(`DELETE FROM price_snapshots WHERE "itemId"=$1 AND store=$2 AND url=$3`, itemId, store, u);
  }
  await x(`DELETE FROM price_watch_links WHERE "itemId"=$1 AND store=$2`, itemId, store);
  await requestRefresh(itemId);
  return { removed: [...urls] };
}

export async function requestRefresh(id: string, rediscover = false) {
  if (rediscover) await x(`DELETE FROM price_watch_links WHERE "itemId"=$1 AND "lockedByUser"=false`, id);
  await x(`UPDATE price_watch_items SET requested=true WHERE id=$1`, id);
  amazonToo([id]);
}
/** Amazon is asked through its API at the same time as the scraper reads the other stores. */
const amazonToo = (ids: string[]) => { if (amazonFromApi()) import('../amazon/prices.service').then(m => m.refresh(ids)).catch(() => undefined); };

/**
 * Queue exactly these products for the agent (the ones the admin has filtered
 * on screen). replace=true first clears any older queue, so the run checks
 * this set and nothing else.
 */
export async function requestMany(ids: string[], replace = true) {
  const clean = [...new Set((ids ?? []).filter(i => typeof i === 'string'))].slice(0, 1000);
  if (!clean.length) throw new BadRequestError('No products selected');
  if (replace) await x(`UPDATE price_watch_items SET requested=false WHERE requested=true`);
  const n = await x(
    `UPDATE price_watch_items SET requested=true WHERE id = ANY($1::text[]) AND active=true AND dismissed=false`, clean);
  amazonToo(clean);
  // The showroom PC scraper picks queued items up within seconds by itself;
  // only start the (slower) GitHub run when it is offline.
  if (localWorkerOnline()) return { queued: Number(n), dispatched: true, via: 'local' };
  const dispatched = await dispatchScraper(true);
  return { queued: Number(n), dispatched, via: 'cloud' };
}

// ── Showroom PC scraper heartbeat ───────────────────────────────────────────
// Every poll and every saved result from the always-on scraper marks it alive.
let localSeen = 0;
export function markLocalWorker() { localSeen = Date.now(); }
export function localWorkerOnline() { return Date.now() - localSeen < 90_000; }

let runCache: { at: number; data: any } | null = null;
/** Latest scraper run on GitHub (status, start time, link), cached for 15 s. */
export async function runStatus() {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) return { configured: false };
  if (runCache && Date.now() - runCache.at < 15_000) return runCache.data;
  const repo = process.env.GITHUB_SCRAPER_REPO || 'sahilonly1-ui/inventory-erp-backend';
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/price-scraper.yml/runs?per_page=1`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'itecharena-erp' },
    });
    const j: any = await r.json();
    const run = j?.workflow_runs?.[0];
    const data = {
      configured: r.ok, error: r.ok ? undefined : (j?.message || `GitHub ${r.status}`),
      run: run ? { number: run.run_number, status: run.status, conclusion: run.conclusion, startedAt: run.run_started_at || run.created_at, updatedAt: run.updated_at, url: run.html_url } : null,
    };
    runCache = { at: Date.now(), data };
    return data;
  } catch (e: any) {
    return { configured: true, error: e?.message || 'GitHub unreachable' };
  }
}

/**
 * Starts the GitHub Actions scraper right away (instead of waiting for its
 * schedule). Optional: needs GITHUB_DISPATCH_TOKEN on Render — a fine-grained
 * token with "Actions: read and write" on the backend repo. Never throws.
 */
export const dispatchScraper = (queuedOnly: boolean) => dispatchWorkflow('price-scraper.yml', { queued_only: queuedOnly ? '1' : '0' });
export async function dispatchWorkflow(file: string, inputs: Record<string, string> = {}): Promise<boolean> {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) return false;
  const repo = process.env.GITHUB_SCRAPER_REPO || 'sahilonly1-ui/inventory-erp-backend';
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'itecharena-erp' },
      body: JSON.stringify({ ref: 'main', inputs }),
    });
    if (!r.ok) logger.warn({ status: r.status, body: (await r.text()).slice(0, 200) }, 'price-watch: scraper dispatch failed');
    runCache = null;
    // GitHub sometimes answers 5xx although the run was created — treat as started
    // (the run status line on the page shows whether it really is running).
    return r.ok || r.status >= 500;
  } catch (e: any) {
    logger.warn({ err: e?.message }, 'price-watch: scraper dispatch failed');
    return false;
  }
}

/** The next batch for the agent: requested first, then starred/stalest due items. */
export async function agentJobs(opts: { itemId?: string; limit?: number; requestedOnly?: boolean; maxLimit?: number } = {}) {
  const s = await getSettings();
  await maybeSync();
  const limit = Math.min(opts.maxLimit ?? 25, Math.max(1, opts.limit ?? s.batchSize));
  const items = opts.itemId
    ? await q(`SELECT i.*, p.ean FROM price_watch_items i LEFT JOIN products p ON p.id=i."productId" WHERE i.id=$1`, opts.itemId)
    : opts.requestedOnly
    ? await q(
      `SELECT i.*, p.ean FROM price_watch_items i LEFT JOIN products p ON p.id=i."productId"
       WHERE i.requested AND i.active AND NOT i.dismissed
       ORDER BY i.priority DESC, i.name LIMIT $1::int`, limit)
    : await q(
      `SELECT i.*, p.ean FROM price_watch_items i LEFT JOIN products p ON p.id=i."productId"
       WHERE i.active=true AND i.dismissed=false AND (
         i.requested OR i."lastRefreshedAt" IS NULL OR
         i."lastRefreshedAt" < now() - make_interval(mins => (CASE WHEN i.priority THEN $1::int ELSE $2::int END)))
       ORDER BY i.requested DESC, i.priority DESC,
                -- a product that has never produced a price is looked at before one that is merely due again
                (NOT EXISTS (SELECT 1 FROM price_snapshots g WHERE g."itemId"=i.id AND g.status IN ('ok','suspect'))) DESC,
                i."lastRefreshedAt" NULLS FIRST LIMIT $3::int`,
      s.priorityIntervalMins, s.defaultIntervalMins, limit);
  if (!items.length) return [];
  const links = await q(`SELECT * FROM price_watch_links WHERE "itemId" = ANY($1::text[])`, items.map(i => i.id));
  // The latest few results per store, to tell a store that has said "not listed"
  // once (maybe a bad search) from one that has said so repeatedly.
  const recent = await q<{ itemId: string; store: string; recent: string[] }>(
    `SELECT "itemId", store, (array_agg(status ORDER BY "fetchedAt" DESC))[1:3] AS recent
     FROM price_snapshots WHERE "itemId" = ANY($1::text[]) AND "fetchedAt" > now() - interval '30 days'
     GROUP BY "itemId", store`, items.map(i => i.id));
  const recentBy = new Map<string, string[]>(recent.map(r => [`${r.itemId}|${r.store}`, r.recent ?? []] as [string, string[]]));
  const rejected = await q<{ itemId: string; store: string; url: string }>(`SELECT "itemId", store, url FROM price_watch_rejected WHERE "itemId" = ANY($1::text[])`, items.map(i => i.id));
  return items.map(i => {
    const query = [i.name, i.variant].filter(Boolean).join(' ');
    const stores = STORES
      .filter(st => s.stores.includes(st.key) && !storePaused(st.key))
      .filter(st => st.key !== 'official' || officialDomains(i.brand).length || links.some(l => l.itemId === i.id && l.store === 'official' && l.url))
      .map(st => {
        const l = links.find(r => r.itemId === i.id && r.store === st.key);
        if (l?.notListed && l.lockedByUser) return null; // admin said: not sold here
        // Searched recently and not sold there — skip for a few days instead of
        // searching again every run ("Re-find pages" clears this immediately).
        // A product refreshed by hand ("requested") is searched on every store again.
        const streak = leadingNotListed(recentBy.get(`${i.id}|${st.key}`) ?? []);
        // (Searched again on every run now: a listing that wasn't found last time
        // often turns up the next time. Only the admin's own "not sold here" is skipped.)
        void streak; void notListedRetryHours;
        return {
          store: st.key, label: st.label,
          url: l?.url ?? null,
          locked: !!l?.lockedByUser,   // pasted by the admin — never second-guessed
          searchUrl: l?.url ? null : searchUrl(st.key, query, i.brand),
          officialSite: st.key === 'official' ? officialDomains(i.brand)[0] ?? null : undefined,
          rejected: rejected.filter(r => r.itemId === i.id && r.store === st.key).map(r => r.url).slice(0, 20),
        };
      }).filter(Boolean);
    return { itemId: i.id, name: i.name, brand: i.brand, variant: i.variant, ean: i.ean, stores };
  });
}

export interface AgentOffer {
  bank?: string | null; cardType?: string | null; offerType?: string; mode?: string | null;
  amount?: number | null; percent?: number | null; maxDiscount?: number | null; minTxn?: number | null; summary?: string;
}
export interface AgentResult {
  store: string; url?: string | null; status?: string; price?: number | null; mrp?: number | null;
  inStock?: boolean | null; title?: string | null; priceText?: string | null; offers?: AgentOffer[]; note?: string | null; offerRaw?: string | null;
  /** Delivery pincode the price was read for (Flipkart). */
  pincode?: string | null;
}

const OFFER_TYPES = ['instant_discount', 'cashback', 'no_cost_emi', 'exchange', 'coupon', 'other'];
const numOrNull = (v: unknown) => { const n = Number(String(v ?? '').replace(/[₹,\s]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };

function offerValue(o: AgentOffer, price: number): number {
  if (!['instant_discount', 'cashback'].includes(o.offerType ?? '')) return 0;
  if (o.minTxn && price < o.minTxn) return 0;
  let v = o.amount ?? (o.percent ? (price * o.percent) / 100 : 0);
  if (o.maxDiscount) v = Math.min(v, o.maxDiscount);
  return Math.max(0, Math.round(v));
}

/** Given only on EMI. The owner wants full-payment offers only (Dec 2026): these are neither counted nor shown. */
export const emiOnly = (o: { offerType?: string | null; mode?: string | null }) => o?.offerType === 'no_cost_emi' || /^(no cost )?emi$/i.test(String(o?.mode ?? '').trim());
/** Coupons Amazon's API gave with a stored price. */
const couponsOf = (offers: any): any[] => (Array.isArray(offers) ? offers : []).filter((o: any) => o?.offerType === 'coupon' && o.value > 0);

/**
 * The offer shown under a store's price: the best instant bank-card discount (or a coupon
 * anyone can use) on full payment. Wallet / co-brand cashback (Amazon Pay ICICI, NeuCoins,
 * Flipkart Axis cashback), UPI and pay-later offers count only when there is no such
 * discount. EMI-only offers never count.
 */
export function offerTier(o: { offerType?: string | null; mode?: string | null; bank?: string | null; cardType?: string | null }): number {
  const card = /card/i.test(String(o.cardType ?? '')) || (!o.cardType && !!o.bank && !/upi|pay later|wallet/i.test(String(o.bank)));
  if (o.offerType === 'coupon') return 1;
  if (o.offerType === 'instant_discount' && card) return 1;
  if (o.offerType === 'cashback' && card) return 2;
  return 3;
}
export const offerLabel = (b: { value: number; offerType?: string | null; bank?: string | null; cardType?: string | null; mode?: string | null }) =>
  [`₹${b.value.toLocaleString('en-IN')} ${b.offerType === 'cashback' ? 'cashback' : 'off'}`, b.bank, b.cardType, b.mode].filter(Boolean).join(' · ');
export function bestOfferOf<T extends { offerType?: string | null; mode?: string | null; bank?: string | null; cardType?: string | null; value: number }>(offers: T[]): T | undefined {
  return offers.filter(o => !emiOnly(o) && o.value > 0)
    .sort((a, b) => offerTier(a) - offerTier(b) || b.value - a.value)[0];
}

/** The admin's Amazon bank offers worked out on one price: the same parts a scraped price carries. */
export function bankPart(price: number | null, all: BankOffer[], item: { id: string; brand?: string | null; category?: string | null }, coupons: any[] = []) {
  const offers = !price ? [] : [...coupons, ...offersFor(all, item).map(o => {
    const c: AgentOffer = { bank: o.bank, cardType: o.cardType, offerType: o.offerType, mode: o.mode, amount: o.amount, percent: o.percent, maxDiscount: o.maxDiscount, minTxn: o.minTxn, summary: o.summary };
    const value = offerValue(c, price) + Math.max(0, ...(o.tiers ?? []).filter(t => price >= t.min).map(t => t.off));
    return { ...c, endsOn: o.endsOn, value: value > price * 0.5 ? 0 : value };
  })];
  const best = bestOfferOf(offers);
  return { offers, bestOffer: best ? offerLabel(best) : null, effectivePrice: best && price ? price - best.value : null };
}

/** Checks one store result. Exported for tests. */
export function verify(r: AgentResult, expected: number | null, brand: string | null, erpMrp: number | null = null, adminUrl = false) {
  const store = r.store as StoreKey;
  const notes: string[] = [];
  const url = r.url ? (adminUrl ? normaliseAdminUrl(store, r.url, brand) : normaliseStoreUrl(store, r.url, brand)) : null;
  if (r.url && !url) notes.push('URL is not a product page on this store — ignored');
  const st = String(r.status ?? 'ok').toLowerCase();
  if (st === 'not_listed') return { status: 'not_listed', url: null, notes };
  const price = numOrNull(r.price);
  if (!price) return { status: st === 'blocked' ? 'blocked' : 'not_found', url, notes: [...notes, r.note || 'No price reported'] };
  if (!url) return { status: 'unverified', url: null, price, notes: [...notes, 'No valid product URL, so the price was not trusted'] };
  // "₹99,99,999" is what a store shows for a product not on sale yet.
  if (price >= 1_000_000 || /^9{6,}$/.test(String(Math.round(price)))) return { status: 'not_found', url, notes: [...notes, `Placeholder price ₹${Math.round(price).toLocaleString('en-IN')} — not on sale here yet`] };

  let status: 'ok' | 'suspect' = st === 'suspect' ? 'suspect' : 'ok';
  // Plausibility: against the ERP's MRP when known (selling above MRP, or below
  // 30% of it, is not a real listing); otherwise against the last good price.
  if (erpMrp && erpMrp > 0) {
    if (price > erpMrp * 1.15 || price < erpMrp * 0.3) { status = 'suspect'; notes.push(`Unusual vs MRP ₹${Math.round(erpMrp).toLocaleString('en-IN')}`); }
  } else if (expected && expected > 0 && (price < expected * 0.5 || price > expected * 1.8)) {
    status = 'suspect'; notes.push(`Far from last price ~₹${Math.round(expected).toLocaleString('en-IN')}`);
  }
  if (r.priceText && !String(r.priceText).replace(/[,\s]/g, '').includes(String(Math.round(price)))) {
    status = 'suspect'; notes.push(`Price text "${r.priceText}" doesn't match ₹${price}`);
  }
  // Flipkart without the showroom's pincode shows the cheapest seller anywhere in India: not a price
  // a customer here gets, so it is flagged and never used as best deal or for the website.
  const pincode = r.pincode ? String(r.pincode).slice(0, 10) : null;
  if (store === 'flipkart' && pincode !== SHOWROOM_PIN) { status = 'suspect'; notes.push(`Price not confirmed for pincode ${SHOWROOM_PIN} — may be a seller who does not deliver here`); }
  const mrp0 = numOrNull(r.mrp);
  const mrp = mrp0 && mrp0 >= price ? mrp0 : null;

  const offers = (Array.isArray(r.offers) ? r.offers : []).slice(0, 25).map(o => {
    const clean: AgentOffer = {
      bank: o.bank ? String(o.bank).slice(0, 60) : null,
      cardType: o.cardType ? String(o.cardType).slice(0, 40) : null,
      offerType: OFFER_TYPES.includes(String(o.offerType)) ? String(o.offerType) : 'other',
      mode: o.mode ? String(o.mode).slice(0, 40) : null,
      amount: numOrNull(o.amount), percent: numOrNull(o.percent), maxDiscount: numOrNull(o.maxDiscount), minTxn: numOrNull(o.minTxn),
      summary: String(o.summary ?? '').slice(0, 300),
    };
    // A "discount" bigger than half the price is a misread, not an offer.
    const value = offerValue(clean, price);
    return { ...clean, value: value > price * 0.5 ? 0 : value };
  }).filter(o => o.summary || o.bank);

  // "Best deal" is what a customer pays on a full (non-EMI) payment. EMI-only savings are
  // stored with the reading but never set the effective price.
  const best = bestOfferOf(offers);
  const effectivePrice = best && best.value > 0 ? price - best.value : null;
  // "₹1,500 off · HDFC Bank · Credit Card · Full swipe" — what the saving is, then on what.
  const bestOffer = best && best.value > 0 ? offerLabel(best) : null;
  if (r.note) notes.push(String(r.note).slice(0, /^Stock from:/.test(String(r.note)) ? 1100 : 300));
  return {
    status, url, price, mrp, offers, effectivePrice, bestOffer, notes, pincode,
    inStock: typeof r.inStock === 'boolean' ? r.inStock : null,
    title: r.title ? String(r.title).slice(0, 300) : null,
    priceText: r.priceText ? String(r.priceText).slice(0, 80) : null,
    offerRaw: r.offerRaw ? String(r.offerRaw).slice(0, 6000) : null,
  };
}

export async function agentSubmit(itemId: string, results: AgentResult[], method = 'chrome-agent') {
  const item = (await q(
    `SELECT i.*, p."sellingPrice"::float AS "ourPrice" FROM price_watch_items i LEFT JOIN products p ON p.id=i."productId" WHERE i.id=$1`, itemId))[0];
  if (!item) throw new NotFoundError('Item not found');
  if (!Array.isArray(results)) throw new BadRequestError('results must be a list');
  const prevGood = await q(
    `SELECT DISTINCT ON (store) store, price::float FROM price_snapshots WHERE "itemId"=$1 AND status='ok' ORDER BY store, "fetchedAt" DESC`, itemId);
  const links = await q(`SELECT * FROM price_watch_links WHERE "itemId"=$1`, itemId);
  const rejected = await q<{ store: string; url: string }>(`SELECT store, url FROM price_watch_rejected WHERE "itemId"=$1`, itemId);

  const saved: { store: string; status: string; notes: string[] }[] = [];
  for (const r of results) {
    if (!storeDef(r.store)) continue;
    const link = links.find(l => l.store === r.store);
    const expected = prevGood.find(p => p.store === r.store)?.price ?? null;
    const v: any = verify(r, expected, item.brand, item.ourPrice ?? null, !!link?.lockedByUser);
    // A page the admin removed as wrong (an older scraper may still send it): no price.
    if (v.url && rejected.some(u => u.store === r.store && urlIdentity(r.store as StoreKey, u.url) === urlIdentity(r.store as StoreKey, v.url))) {
      Object.assign(v, { status: 'not_found', url: null, price: null, offers: [], effectivePrice: null, bestOffer: null, notes: ['Only the page you removed as wrong was found — searching again next run'] });
    }

    // Flipkart refused the pincode question this time, but the same page was read for our pincode in
    // the last day: that confirmed reading stays the latest one instead of being covered by a doubtful one.
    if (r.store === 'flipkart' && v.price && v.pincode !== SHOWROOM_PIN) {
      const [sure] = await q(`SELECT 1 AS y FROM price_snapshots WHERE "itemId"=$1 AND store='flipkart' AND pincode=$2 AND url IS NOT DISTINCT FROM $3 AND "fetchedAt" > now() - interval '24 hours' LIMIT 1`,
        itemId, SHOWROOM_PIN, v.url ?? link?.url ?? null);
      if (sure) { saved.push({ store: r.store, status: 'kept', notes: ['Not confirmed for the pincode this time — the last confirmed price is kept'] }); continue; }
    }

    // Amazon often has one page per colour, and one colour can be "currently unavailable"
    // while another sells. A page found automatically that says unavailable is forgotten,
    // so the next run searches again and can land on a colour that is in stock.
    if (r.store === 'amazon' && !link?.lockedByUser && v.status === 'not_found' && /not sold on amazon right now/i.test(String(r.note ?? ''))) {
      await x(`DELETE FROM price_watch_links WHERE "itemId"=$1 AND store='amazon' AND "lockedByUser"=false`, itemId);
      v.url = null;
    }
    if (!link?.lockedByUser && link?.url && v.status === 'not_found') {
      const prev = (await q(`SELECT status FROM price_snapshots WHERE "itemId"=$1 AND store=$2 ORDER BY "fetchedAt" DESC LIMIT 1`, itemId, r.store))[0];
      if (prev && prev.status !== 'ok' && prev.status !== 'suspect') {
        await x(`DELETE FROM price_watch_links WHERE "itemId"=$1 AND store=$2 AND "lockedByUser"=false`, itemId, r.store);
        v.url = null;
      }
    }
    // Remember the page for next time — never over a URL the admin set.
    if (!link?.lockedByUser && (v.url || v.status === 'not_listed')) {
      await x(
        `INSERT INTO price_watch_links("itemId",store,url,"notListed","discoveredAt","updatedAt") VALUES($1,$2,$3,$4,now(),now())
         ON CONFLICT("itemId",store) DO UPDATE SET url=EXCLUDED.url,"notListed"=EXCLUDED."notListed","discoveredAt"=now(),"updatedAt"=now()
         WHERE price_watch_links."lockedByUser"=false`,
        itemId, r.store, v.url ?? null, v.status === 'not_listed');
    }
    {
      await x(
        `INSERT INTO price_snapshots("itemId",store,url,status,price,mrp,"inStock",title,offers,"effectivePrice","bestOffer","priceText",notes,method,"offerRaw",pincode)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16)`,
        itemId, r.store, v.url ?? link?.url ?? null, v.status, v.price ?? null, v.mrp ?? null, v.inStock ?? null, v.title ?? null,
        JSON.stringify(v.offers ?? []), v.effectivePrice ?? null, v.bestOffer ?? null, v.priceText ?? null, (v.notes ?? []).join(' · ') || null, method,
        (v as any).offerRaw ?? null, (v as any).pincode ?? null);
    }
    saved.push({ store: r.store, status: v.status, notes: v.notes });
  }
  await x(`UPDATE price_watch_items SET "lastRefreshedAt"=now(), requested=false WHERE id=$1`, itemId);
  await x(`INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES('lastAgentRun',$1::jsonb,now())
           ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=now()`, JSON.stringify({ at: new Date().toISOString() }));
  return { saved };
}

/** One reading of one store from somewhere else than the scraper: the scraper's own queue and times stay as they are. */
export async function saveReading(itemId: string, r: AgentResult, method: string) {
  const [item] = await q<any>(`SELECT i.id, i.brand, p."sellingPrice"::float AS "ourPrice", c.name AS category FROM price_watch_items i LEFT JOIN products p ON p.id=i."productId" LEFT JOIN product_categories c ON c.id=p."categoryId" WHERE i.id=$1`, itemId);
  if (!item) return;
  const [link] = await q(`SELECT * FROM price_watch_links WHERE "itemId"=$1 AND store=$2`, itemId, r.store);
  const [prev] = await q(`SELECT price::float FROM price_snapshots WHERE "itemId"=$1 AND store=$2 AND status='ok' ORDER BY "fetchedAt" DESC LIMIT 1`, itemId, r.store);
  const v: any = verify(r, prev?.price ?? null, item.brand, item.ourPrice ?? null, !!link?.lockedByUser);
  if (v.url && (await q(`SELECT 1 AS y FROM price_watch_rejected WHERE "itemId"=$1 AND store=$2 AND url=$3 LIMIT 1`, itemId, r.store, v.url)).length) return;
  if (!link?.lockedByUser && v.url) await x(
    `INSERT INTO price_watch_links("itemId",store,url,"notListed","discoveredAt","updatedAt") VALUES($1,$2,$3,false,now(),now())
     ON CONFLICT("itemId",store) DO UPDATE SET url=EXCLUDED.url,"notListed"=false,"updatedAt"=now() WHERE price_watch_links."lockedByUser"=false`, itemId, r.store, v.url);
  // Kept with the reading as well: price history and price drops show the offers of that day.
  const b = r.store === 'amazon' ? bankPart(v.price ?? null, await currentBankOffers().catch(() => []), item, v.price ? couponsOf(r.offers) : []) : { offers: [], bestOffer: null, effectivePrice: null };
  await x(`INSERT INTO price_snapshots("itemId",store,url,status,price,mrp,"inStock",title,offers,notes,method,"effectivePrice","bestOffer") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$11::jsonb,$9,$10,$12,$13)`,
    itemId, r.store, v.url ?? link?.url ?? null, v.status, v.price ?? null, v.mrp ?? null, v.inStock ?? r.inStock ?? null, v.title ?? r.title ?? null, (v.notes ?? []).join(' · ') || null, method,
    JSON.stringify(b.offers), b.effectivePrice, b.bestOffer);
}

/**
 * Brands with sellable stock, in the watched categories, that the brand list leaves out —
 * so a brand missing from Market Prices is visible on the page instead of just absent.
 */
// Brands in stock that Market Prices doesn't watch: a count over every product's stock, so it
// is worked out at most every 10 minutes (and after a settings change) instead of on every load.
let notWatchedMemo: { at: number; data: { brand: string; products: number }[] } | null = null;
let notWatchedInflight: Promise<{ brand: string; products: number }[]> | null = null;
async function notWatchedCached() {
  if (notWatchedMemo && Date.now() - notWatchedMemo.at < 10 * 60_000) return notWatchedMemo.data;
  notWatchedInflight ??= notWatchedBrands().then(d => { notWatchedMemo = { at: Date.now(), data: d }; return d; })
    .catch(() => notWatchedMemo?.data ?? []).finally(() => { notWatchedInflight = null; });
  return notWatchedMemo ? notWatchedMemo.data : notWatchedInflight;   // an older answer at once, a new one beside it
}
export async function notWatchedBrands(): Promise<{ brand: string; products: number }[]> {
  const s = await getSettings();
  if (!s.autoSyncInStock || !s.autoSyncBrands.length) return [];
  const rows = await q<{ brand: string; products: number }>(
    `SELECT p.brand AS brand, COUNT(*)::int AS products
     FROM products p LEFT JOIN product_categories c ON c.id=p."categoryId"
     WHERE p."isDeleted"=false AND p.brand IS NOT NULL AND p.brand <> ''
       AND NOT (lower(p.brand) = ANY($1::text[]))
       AND (cardinality($2::text[])=0 OR lower(c.name) = ANY($2::text[]))
       AND ${sellableStockSql('p')} > 0
     GROUP BY p.brand ORDER BY COUNT(*) DESC, p.brand`,
    s.autoSyncBrands.map(b => b.toLowerCase()), s.autoSyncCategories.map(c => c.toLowerCase()));
  return rows;
}

/** In-stock products that no watch item covers because their category is not on the list:
 *  category, how many products, and a few of their names — shown on Market Prices with a
 *  one-tap "Watch" so an Air Purifier in stock is never silently left out. */
export async function notWatchedCategories(): Promise<{ category: string; products: number; examples: string[] }[]> {
  const s = await getSettings();
  if (!s.autoSyncInStock || !s.autoSyncCategories.length) return [];
  return q<{ category: string; products: number; examples: string[] }>(
    `SELECT COALESCE(NULLIF(c.name, ''), 'No category') AS category, COUNT(*)::int AS products,
            (array_agg(p.model ORDER BY ${sellableStockSql('p')} DESC))[1:4] AS examples
     FROM products p LEFT JOIN product_categories c ON c.id=p."categoryId"
     WHERE p."isDeleted"=false
       AND NOT (lower(COALESCE(c.name, '')) = ANY($1::text[]))
       AND (cardinality($2::text[])=0 OR lower(p.brand) = ANY($2::text[]))
       AND ${sellableStockSql('p')} > 0
       AND NOT EXISTS (SELECT 1 FROM price_watch_group_products g JOIN price_watch_items i ON i.id=g."itemId" WHERE g."productId"=p.id AND i.active AND NOT i.dismissed)
       AND NOT EXISTS (SELECT 1 FROM price_watch_items i WHERE i."productId"=p.id AND i.active AND NOT i.dismissed)
     GROUP BY 1 ORDER BY COUNT(*) DESC, 1`,
    s.autoSyncCategories.map(c => c.toLowerCase()), s.autoSyncBrands.map(b => b.toLowerCase()));
}
let notWatchedCatMemo: { at: number; data: { category: string; products: number; examples: string[] }[] } | null = null;
let notWatchedCatInflight: Promise<{ category: string; products: number; examples: string[] }[]> | null = null;
async function notWatchedCatCached() {
  if (notWatchedCatMemo && Date.now() - notWatchedCatMemo.at < 10 * 60_000) return notWatchedCatMemo.data;
  notWatchedCatInflight ??= notWatchedCategories().then(d => { notWatchedCatMemo = { at: Date.now(), data: d }; return d; })
    .catch(e => { console.error('[pricewatch] notWatchedCategories', e?.message); return notWatchedCatMemo?.data ?? []; })
    .finally(() => { notWatchedCatInflight = null; });
  return notWatchedCatMemo ? notWatchedCatMemo.data : notWatchedCatInflight;
}

export async function status() {
  const [r] = await q(`SELECT
      (SELECT value->>'at' FROM price_watch_settings WHERE key='lastAgentRun') AS "lastAgentRun",
      ${process.env.GITHUB_DISPATCH_TOKEN ? 'true' : 'false'} AS "instantRun",
      ${localWorkerOnline() ? 'true' : 'false'} AS "localOnline",
      ${localSeen ? `'${new Date(localSeen).toISOString()}'` : 'NULL'} AS "localSeen",
      (SELECT COUNT(*)::int FROM price_watch_items WHERE requested AND active AND NOT dismissed) AS requested`);
  const [brands, cats, offersToOk] = await Promise.all([notWatchedCached(), notWatchedCatCached(), waitingBankOffers().catch(() => 0)]);
  return { ...r, offersToOk, notWatchedBrands: brands, notWatchedCategories: cats };
}

// ── Housekeeping (sync with stock, prune old snapshots) ─────────────────────

let lastSync = 0, lastCleanup = 0;
/**
 * Once: forget the "not sold on this store" verdicts recorded before a verdict needed a page
 * that was really read. Many of them were a blank page or an unloaded sitemap, repeated run
 * after run — and a store that has said "not listed" three times running is now left alone for
 * three days, so that old, wrong history would have kept those stores unchecked. Verdicts the
 * admin set by hand are kept. A marker row makes sure this happens only once.
 */
let resetDone = false;
async function resetOldNotListed() {
  if (resetDone) return;
  resetDone = true;
  const marker = await q(`SELECT 1 FROM price_watch_settings WHERE key='notListedReset2026_11'`);
  if (marker.length) return;
  const n = await x(`UPDATE price_watch_links SET "notListed"=false WHERE "notListed"=true AND "lockedByUser"=false`);
  await x(`INSERT INTO price_watch_settings(key,value,"updatedAt") VALUES('notListedReset2026_11',$1::jsonb,now()) ON CONFLICT(key) DO NOTHING`,
    JSON.stringify({ cleared: Number(n), at: new Date().toISOString() }));
  logger.info({ cleared: Number(n) }, 'price-watch: old not-listed verdicts cleared');
}

async function maybeSync() {
  try { await resetOldNotListed(); } catch (e: any) { logger.error({ err: e?.message }, 'price-watch: not-listed reset failed'); }
  if (Date.now() - lastSync < 30 * 60_000) return;
  lastSync = Date.now();
  try { await syncFromInventory(); } catch (e: any) { logger.error({ err: e?.message }, 'price-watch: sync failed'); }
}
// GitHub's own schedule for the cloud scraper is unreliable (runs are delayed or
// skipped — only 2–3 a day actually happened, so most prices were 12+ hours old).
// The ERP now starts a run itself whenever prices are due and the showroom PC
// scraper is offline: at most one every 2 hours, never while one is running.
let lastAutoDispatch = 0;
async function autoDispatch() {
  if (!process.env.GITHUB_DISPATCH_TOKEN || localWorkerOnline()) return;
  if (Date.now() - lastAutoDispatch < 2 * 3600_000) return;
  const s = await getSettings();
  const [due] = await q<{ n: number }>(
    `SELECT COUNT(*)::int n FROM price_watch_items WHERE active AND NOT dismissed AND (requested OR "lastRefreshedAt" IS NULL OR
       "lastRefreshedAt" < now() - make_interval(mins => (CASE WHEN priority THEN $1::int ELSE $2::int END)))`,
    s.priorityIntervalMins, s.defaultIntervalMins);
  if (!due?.n) return;
  const st: any = await runStatus();
  if (st?.run && st.run.status !== 'completed') return;                       // one is already running
  if (st?.run?.startedAt && Date.now() - new Date(st.run.startedAt).getTime() < 90 * 60_000) return;
  lastAutoDispatch = Date.now();
  const ok = await dispatchScraper(false);
  logger.info({ due: due.n, started: ok }, 'price-watch: cloud scraper started by the ERP');
}

export async function tick() {
  await maybeSync();
  try { await autoDispatch(); } catch (e: any) { logger.warn({ err: e?.message }, 'price-watch: auto dispatch failed'); }
  if (Date.now() - lastCleanup > 24 * 3600_000) {
    await x(`DELETE FROM price_snapshots WHERE "fetchedAt" < now() - interval '90 days'`);
    lastCleanup = Date.now();
  }
}


/** Our selling price for a variant — the same price the Specifications tab shows, for every colour. */
export async function setOurPrice(itemId: string, price: number | null, userId: string) {
  const item = (await q(`SELECT "productId" FROM price_watch_items WHERE id=$1`, itemId))[0];
  if (!item) throw new NotFoundError('Item not found');
  const ids = (await q<{ productId: string }>(`SELECT "productId" FROM price_watch_group_products WHERE "itemId"=$1`, itemId)).map(r => r.productId);
  if (!ids.length && item.productId) ids.push(item.productId);
  if (!ids.length) throw new BadRequestError('This entry is not linked to a product in the ERP');
  if (price == null) await x(`DELETE FROM spec_prices WHERE "productId" = ANY($1::text[])`, ids);
  else await x(`INSERT INTO spec_prices ("productId", price, "updatedBy") SELECT unnest($1::text[]), $2, $3
                ON CONFLICT ("productId") DO UPDATE SET price=EXCLUDED.price, "updatedBy"=EXCLUDED."updatedBy", "updatedAt"=now()`, ids, price, userId);
  return { itemId, price, products: ids.length };
}

// One-time (22-Nov-2026, asked by the admin): clear every "Not sold here" and look for
// every product on every store again with the new store searches. Runs once — a
// marker in price_watch_settings stops it repeating on later restarts.
setTimeout(async () => {
  try {
    const done = await q(`SELECT 1 FROM price_watch_settings WHERE key='refind_all_2026_11_22'`);
    if (done.length) return;
    await x(`INSERT INTO price_watch_settings (key, value) VALUES ('refind_all_2026_11_22', '{"at":"start"}'::jsonb) ON CONFLICT (key) DO NOTHING`);
    const cleared = await q(`DELETE FROM price_watch_links WHERE "notListed" AND "lockedByUser" RETURNING "itemId", store`);
    const queued = await q(`UPDATE price_watch_items SET requested=true WHERE active AND NOT dismissed RETURNING id`);
    logger.info({ cleared: cleared.length, queued: queued.length }, 'PW re-find all: not-sold-here cleared, every product queued');
  } catch (e: any) { logger.warn({ msg: e?.message }, 'PW re-find all failed'); }
}, 60_000).unref();
