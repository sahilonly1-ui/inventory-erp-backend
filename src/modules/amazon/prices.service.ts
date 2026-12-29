/**
 * Amazon's prices for Market Prices, from Amazon's own pricing API (the seller account), not from
 * the website. It gives the price and whether anyone sells it now. Bank offers are not part of it.
 */
import { logger } from '../../config/logger';
import * as amz from './client';
import { q, x, setMeta } from './store';
import { saveReading, forgetList, getSettings } from '../pricewatch/pricewatch.service';

const connected = () => !amz.missingKeys().length && amz.environment() === 'production';
const asinOf = (url: string | null) => url?.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase() ?? null;

/** A whole run, as the scraper did it: look again for every page still missing, then read all prices. */
export async function fullRun(): Promise<void> {
  if (!connected() || !(await getSettings()).stores.includes('amazon')) return;
  const { searchMissing } = await import('./pages.service');
  await searchMissing().catch(e => logger.warn({ err: e?.message }, 'Amazon: missing pages not searched'));
  await readPrices();
}
/** "Refresh prices" on screen: prices at once, then a search for those without a page. */
export async function refresh(ids: string[]): Promise<void> {
  if (!connected() || !(await getSettings()).stores.includes('amazon')) return;
  void readPrices(ids);
  const { searchMissing } = await import('./pages.service');
  if ((await searchMissing({ ids })).found) await readPrices(ids);
}

let busy = false;
let again: Set<string> | null = null;   // asked for while a run was going on

/** ids = these Market Prices entries, otherwise every active one. */
export async function readPrices(ids?: string[]): Promise<void> {
  if (!connected() || !(await getSettings()).stores.includes('amazon')) return;
  if (busy) { if (ids?.length) again = new Set([...(again ?? []), ...ids]); return; }
  busy = true;
  try {
    const items = await q(`SELECT id, "productId" FROM price_watch_items WHERE active AND NOT dismissed ${ids ? 'AND id = ANY($1::text[])' : ''} ORDER BY priority DESC, name`, ...(ids ? [ids] : []));
    const all = items.map(i => i.id);
    const [rejected, links, pages] = await Promise.all([
      q(`SELECT "itemId", url FROM price_watch_rejected WHERE store='amazon' AND "itemId" = ANY($1::text[])`, all),
      q(`SELECT "itemId", url, "lockedByUser", "notListed" FROM price_watch_links WHERE store='amazon' AND "itemId" = ANY($1::text[])`, all),
      // Every colour of a grouped entry has its own Amazon page.
      q(`SELECT DISTINCT s."itemId", g.asin, g.name FROM (SELECT "itemId", "productId" FROM price_watch_group_products UNION SELECT id, "productId" FROM price_watch_items WHERE "productId" IS NOT NULL) s
         JOIN amazon_pages g ON g."productId"=s."productId" WHERE g.asin IS NOT NULL AND g.verdict='same' AND s."itemId" = ANY($1::text[])`, all),
    ]);
    const nameOf = new Map<string, string>(pages.map(p => [p.asin, p.name]));
    const want = new Map<string, string[]>();
    for (const i of items) {
      const l = links.find(l => l.itemId === i.id);
      if (l?.lockedByUser && l.notListed) continue;   // the admin said: not sold there
      const own = asinOf(l?.url ?? null);
      const list = l?.lockedByUser && own ? [own] : [...new Set([...pages.filter(p => p.itemId === i.id).map(p => p.asin as string), ...(own ? [own] : [])])];
      const bad = new Set(rejected.filter(r => r.itemId === i.id).map(r => asinOf(r.url)));   // pages the admin removed as wrong
      const ok = list.filter(a => !bad.has(a));
      if (ok.length) want.set(i.id, ok.slice(0, 8));
    }
    // Pages we could list on are priced too: the price is shown when a new listing is reviewed.
    const extra = ids ? [] : (await q(`SELECT DISTINCT asin FROM amazon_pages WHERE asin IS NOT NULL AND verdict='same' AND permission='ok' AND "foundBy"<>'listing'`)).map(r => r.asin as string);
    const asins = [...new Set([...[...want.values()].flat(), ...extra])];
    const prices = new Map<string, amz.MarketPrice>();
    let saved = 0;
    const left = new Map([...want].map(([id, list]) => [id, new Set(list)]));
    for (let n = 0; n < asins.length; n += 20) {
      const part = asins.slice(n, n + 20);
      const got = await amz.marketPrices(part);
      for (const [a, p] of got) {
        prices.set(a, p);
        await x(`INSERT INTO amazon_prices (asin, price, offers, "checkedAt") VALUES ($1,$2,$3,now()) ON CONFLICT (asin) DO UPDATE SET price=EXCLUDED.price, offers=EXCLUDED.offers, "checkedAt"=now()`, a, p.price, p.offers);
      }
      // An entry is saved as soon as all its pages have been asked.
      for (const [id, open] of left) {
        for (const a of part) open.delete(a);
        if (open.size) continue;
        left.delete(id);
        const known = want.get(id)!.filter(a => prices.has(a));
        if (!known.length) continue;
        const best = known.filter(a => prices.get(a)!.price).sort((a, b) => prices.get(a)!.price! - prices.get(b)!.price!)[0];
        const asin = best ?? known[0];
        await saveReading(id, { store: 'amazon', url: `https://www.amazon.in/dp/${asin}`, price: best ? prices.get(best)!.price : null, inStock: !!best, title: nameOf.get(asin) ?? null, note: best ? null : 'No seller has it on Amazon right now' }, 'amazon-api');
        saved++;
      }
    }
    if (!ids) await setMeta('pricesInfo', { at: new Date().toISOString(), entries: saved, pages: asins.length });
    logger.info({ entries: saved, pages: asins.length, withPrice: [...prices.values()].filter(p => p.price).length }, 'Amazon: market prices read');
    forgetList();
  } catch (e: any) { logger.warn({ err: e?.message }, 'Amazon: market prices not read'); }
  finally {
    busy = false;
    const next = again; again = null;
    if (next) void readPrices([...next]);
  }
}

/** For the server log after a start: how many pages have a price, and how the entries were saved. */
export async function priceHealth() {
  const [a] = await q(`SELECT COUNT(*)::int AS pages, COUNT(price)::int AS priced, MIN(price)::float AS lowest, MAX(price)::float AS highest FROM amazon_prices`);
  const b = await q(`SELECT status, COUNT(*)::int AS n FROM (SELECT DISTINCT ON ("itemId") "itemId", status FROM price_snapshots WHERE store='amazon' AND method='amazon-api' ORDER BY "itemId", "fetchedAt" DESC) t GROUP BY status`);
  logger.info({ ...a, entries: b }, 'Amazon: price health');
}
