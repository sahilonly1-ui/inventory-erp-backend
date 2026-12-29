/**
 * Once a day, for every product in stock: which Amazon page it belongs on (by EAN, otherwise by
 * name) and whether we may sell there. Amazon often lifts a restriction without telling anyone,
 * so a "no" that turned into a "yes" is remembered with its day.
 * Everything here only reads from Amazon.
 */
import { logger } from '../../config/logger';
import * as amz from './client';
import { q, x, getMeta, setMeta } from './store';
import * as svc from './listings.service';

const DAY = 24 * 3600_000;
const SEARCH_AGAIN = 7 * DAY;
/** Raised when the matching rules change: products without a sure page are then looked at again the same day. */
const RULES = 2;
const connected = () => !amz.missingKeys().length && amz.environment() === 'production';

let job: { done: number; total: number } | null = null;
export const running = () => job;

/** products: exactly these, otherwise every product in stock that is due. force = ask again although it was asked today. */
export async function checkPages(o: { brands?: string[]; productIds?: string[]; force?: boolean } = {}): Promise<{ started: boolean }> {
  if (job) return { started: false };
  if (!connected()) throw new Error('Amazon is not connected yet. Until then use "Open in Seller Central" and set the answer by hand');
  job = { done: 0, total: 0 };
  try {
    const { products } = await svc.stock();
    const rows = new Map((await q(`SELECT * FROM amazon_pages`)).map(r => [r.productId, r]));
    const age = (t: any) => (t ? Date.now() - new Date(t).getTime() : Infinity);
    const brandKeys = o.brands?.length ? new Set(o.brands.map(svc.key)) : null;
    const newRules = (await getMeta('pagesRules')) !== RULES;
    const due = products.filter(p => (!brandKeys || brandKeys.has(svc.key(p.brand))) && (!o.productIds || o.productIds.includes(p.productId))
      && (o.force || (newRules && rows.get(p.productId)?.verdict !== 'same') || age(rows.get(p.productId)?.checkedAt) > 22 * 3600_000));
    job.total = due.length;
    void run(due, rows, age, !o.brands?.length && !o.productIds).catch(e => logger.warn({ err: e?.message }, 'Amazon: daily check stopped')).finally(() => { job = null; });
    return { started: true };
  } catch (e) { job = null; throw e; }
}

async function run(due: any[], rows: Map<string, any>, age: (t: any) => number, full: boolean) {
  const opened: string[] = [];
  let failed = 0;
  for (const p of due) {
    const old = rows.get(p.productId);
    try {
      const own = (p.state === 'fixed' || p.state === 'listed') ? p.listing : null;
      let page: any;
      if (own?.asin) page = { asin: own.asin, name: own.name, image: own.image ?? null, productType: null, foundBy: 'listing', position: null, verdict: 'same', note: null, permission: null };
      // A page that was not surely the right one, or not open for us, is looked for again: a better one may exist by now.
      else if (old?.asin && old.foundBy !== 'listing' && old.verdict === 'same' && age(old.searchedAt) < SEARCH_AGAIN) page = { ...old, permission: null };
      else {
        const f = await svc.findPages(p.productId);
        const r = f.results.find(r => r.verdict === 'same' && r.permission?.status === 'ok') ?? f.results.find(r => r.verdict === 'same')
          ?? f.results.find(r => r.verdict === 'maybe' && r.permission?.status === 'ok') ?? f.results.find(r => r.verdict === 'maybe');
        page = r ? { ...r, foundBy: r.barcode ? 'ean' : 'name', searched: true } : { asin: null, searched: true };
      }
      const perm: amz.Permission | null = page.asin ? page.permission ?? await amz.permission(page.asin) : null;
      const isOpen = !!perm && perm.status === 'ok' && !!old?.permission && old.permission !== 'ok' && old.asin === page.asin;
      if (isOpen) opened.push(p.model);
      await x(`INSERT INTO amazon_pages ("productId", asin, name, image, "productType", "foundBy", "position", verdict, note, permission, message, link, "openedAt", "searchedAt", "checkedAt")
               VALUES ($1,$2,$3,$4,$5,$6,$7::int,$8,$9,$10,$11,$12, CASE WHEN $13::boolean THEN now() END, CASE WHEN $14::boolean THEN now() ELSE $15::timestamptz END, now())
               ON CONFLICT ("productId") DO UPDATE SET asin=EXCLUDED.asin, name=EXCLUDED.name, image=EXCLUDED.image, "productType"=EXCLUDED."productType", "foundBy"=EXCLUDED."foundBy", "position"=EXCLUDED."position",
                 verdict=EXCLUDED.verdict, note=EXCLUDED.note, permission=EXCLUDED.permission, message=EXCLUDED.message, link=EXCLUDED.link,
                 "openedAt"=CASE WHEN EXCLUDED.permission='ok' THEN COALESCE(EXCLUDED."openedAt", CASE WHEN amazon_pages.asin=EXCLUDED.asin THEN amazon_pages."openedAt" END) END,
                 "searchedAt"=EXCLUDED."searchedAt", "checkedAt"=now()`,
        p.productId, page.asin ?? null, page.name ?? null, page.image ?? null, page.productType ?? null, page.foundBy ?? null, page.position ?? null, page.verdict ?? null, page.note ?? null,
        perm?.status ?? null, perm?.message ?? null, perm?.link ?? null, isOpen, !!page.searched, old?.searchedAt ?? null);
    } catch (e: any) {
      failed++;
      logger.warn({ err: e?.message, product: p.model }, 'Amazon: page check failed for a product');
      // Amazon is not answering at all: stop, the next tick goes on with the rest.
      if (failed >= 15 && job && failed > job.done / 2) throw e;
    }
    if (job) job.done++;
  }
  if (!due.length) { if (full) await setMeta('pagesRules', RULES); return; }
  await brandAnswers([...new Set(due.map(p => p.brand))]);
  const last = { at: new Date().toISOString(), checked: due.length - failed, failed, opened: opened.slice(0, 50) };
  await setMeta('pagesInfo', last);
  if (full) await setMeta('pagesRules', RULES);
  logger.info(last, 'Amazon: product pages checked');
  if (due.length > 20) await summary().catch(() => undefined);
  if (due.length > 20) import('./prices.service').then(m => m.readPrices()).catch(() => undefined);
}

/** What the check found, and the pages it was not sure of with the reason: this is what the matching is improved from. */
async function summary() {
  const [c] = await q(`SELECT COUNT(*) FILTER (WHERE "foundBy"='listing')::int AS listed, COUNT(*) FILTER (WHERE "foundBy"<>'listing' AND verdict='same' AND permission='ok')::int AS ready,
    COUNT(*) FILTER (WHERE "foundBy"<>'listing' AND verdict='same' AND permission<>'ok')::int AS closed, COUNT(*) FILTER (WHERE verdict='maybe')::int AS unsure, COUNT(*) FILTER (WHERE asin IS NULL)::int AS none,
    COUNT(*) FILTER (WHERE "foundBy"='ean')::int AS "byEan", COUNT(*) FILTER (WHERE "foundBy"='name')::int AS "byName" FROM amazon_pages`);
  const [f] = await q(`SELECT COUNT(*)::int AS n, COUNT(fnsku)::int AS fnsku, COUNT(image)::int AS photo FROM amazon_listings`);
  logger.info({ ...c, listings: f }, 'Amazon: summary of pages');
  const list = await q(`SELECT p.model, g.name, g.note, g."foundBy" FROM amazon_pages g JOIN products p ON p.id=g."productId" WHERE g.verdict='maybe' OR g.asin IS NULL ORDER BY g.asin IS NULL, p.brand LIMIT 240`);
  for (let i = 0; i < list.length; i += 30) logger.info({ part: i / 30, rows: list.slice(i, i + 30).map(r => `${r.model} => ${String(r.name ?? 'NONE').slice(0, 90)} [${r.note ?? ''}] ${r.foundBy ?? ''}`) }, 'Amazon: unsure pages');
}

/** The answer per brand, from the answers for its products in stock. A brand set by hand without any product answer stays. */
export async function brandAnswers(brands: string[]) {
  const rows = await q(`SELECT p.brand, g.permission, g.message FROM amazon_pages g JOIN products p ON p.id=g."productId" WHERE g.permission IS NOT NULL AND g."checkedAt" > now() - interval '3 days'`);
  for (const b of brands) {
    const mine = rows.filter(r => svc.key(r.brand) === svc.key(b));
    if (!mine.length) continue;
    const okN = mine.filter(r => r.permission === 'ok').length;
    const kinds = new Set(mine.map(r => r.permission));
    // "Some products only" means that at least one can be sold.
    const st = kinds.size === 1 ? [...kinds][0] : okN ? 'mixed' : 'approval';
    await svc.setBrand(b, st, `${okN} of ${mine.length} checked products can be sold${st === 'ok' ? '' : `. Amazon says: ${mine.find(r => r.message)?.message ?? 'not allowed'}`}`, 'amazon');
  }
}

// ── Market Prices products not in stock ────────────────────────────────────
/**
 * Market Prices follows products that are not in stock too, but the daily check above looks only at
 * stock. These get their Amazon page the same way (Amazon's API: EAN first, then name, same
 * matching rules), so Amazon's price for them also comes from the API — no Amazon.in pages are opened.
 * A page found is kept; one not found is searched again after a week. Up to `max` per run.
 */
let watchBusy = false;
export async function checkWatched(max = 40): Promise<{ checked: number; found: number }> {
  if (!connected() || job || watchBusy) return { checked: 0, found: 0 };
  watchBusy = true;
  let checked = 0, found = 0, failed = 0;
  try {
    const due = await q(`
      SELECT DISTINCT p.id AS "productId", p.model FROM products p
      JOIN (SELECT g."productId" FROM price_watch_group_products g JOIN price_watch_items i ON i.id=g."itemId" WHERE i.active AND NOT i.dismissed
            UNION SELECT i."productId" FROM price_watch_items i WHERE i."productId" IS NOT NULL AND i.active AND NOT i.dismissed) w ON w."productId"=p.id
      LEFT JOIN amazon_pages a ON a."productId"=p.id
      WHERE p."isDeleted"=false
        AND (a."productId" IS NULL OR (a.asin IS NULL AND (a."searchedAt" IS NULL OR a."searchedAt" < now() - interval '7 days')))
      ORDER BY p.model LIMIT $1`, max);
    for (const p of due) {
      try {
        const f = await svc.findPages(p.productId, { noPermission: true });
        const r = f.results.find(r => r.verdict === 'same') ?? f.results.find(r => r.verdict === 'maybe');
        await x(`INSERT INTO amazon_pages ("productId", asin, name, image, "productType", "foundBy", "position", verdict, note, "searchedAt", "checkedAt")
                 VALUES ($1,$2,$3,$4,$5,$6,$7::int,$8,$9, now(), now())
                 ON CONFLICT ("productId") DO UPDATE SET asin=EXCLUDED.asin, name=EXCLUDED.name, image=EXCLUDED.image, "productType"=EXCLUDED."productType", "foundBy"=EXCLUDED."foundBy",
                   "position"=EXCLUDED."position", verdict=EXCLUDED.verdict, note=EXCLUDED.note, "searchedAt"=now(), "checkedAt"=now()
                 WHERE amazon_pages.asin IS NULL`,
          p.productId, r?.asin ?? null, r?.name ?? null, r?.image ?? null, r?.productType ?? null, r ? (r.barcode ? 'ean' : 'name') : null, r?.position ?? null, r?.verdict ?? null, r?.note ?? null);
        checked++; if (r?.verdict === 'same') found++;
      } catch (e: any) {
        failed++;
        logger.warn({ err: e?.message, product: p.model }, 'Amazon: Market Prices page search failed');
        if (failed >= 5 && failed > checked) break;   // Amazon not answering: next run goes on
      }
    }
    if (checked) {
      logger.info({ checked, found, failed }, 'Amazon: pages found for Market Prices products not in stock');
      if (found) import('./prices.service').then(m => m.readPrices()).catch(() => undefined);
    }
    return { checked, found };
  } finally { watchBusy = false; }
}

let told = false;
/** Every 15 minutes: read the listings once a day, then check what has not been checked today. A restart just carries on. */
export async function tick() {
  if (!connected() || job) return;
  const info = await getMeta('listingsInfo');
  // Listings read before photos and FNSKU were kept are read once more straight away.
  const old = !info?.at || Date.now() - new Date(info.at).getTime() > 22 * 3600_000 || !(await q(`SELECT 1 AS y FROM amazon_listings WHERE image IS NOT NULL OR fnsku IS NOT NULL LIMIT 1`)).length;
  if (old) {
    const tried = await getMeta('listingsTriedAt');
    if (!tried || Date.now() - new Date(tried).getTime() > 3 * 3600_000) { await setMeta('listingsTriedAt', new Date().toISOString()); await svc.refreshListings(); while (svc.isRefreshing()) await new Promise(r => setTimeout(r, 3000)); }
  }
  if (svc.isRefreshing()) return;
  if (!told) { told = true; import('./prices.service').then(m => m.priceHealth()).catch(() => undefined); }
  await checkPages();
  // After the stock check: Market Prices products not in stock, a few at a time.
  while (job) await new Promise(r => setTimeout(r, 5000));
  await checkWatched();
}
