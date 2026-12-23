/** One-time diagnostics for the price-drop panel, written to the server log (run once per key). */
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
const KEY = 'pricewatch-drops-diag-2026-12-23-v1';

export async function runPriceDiag() {
  await x(`CREATE TABLE IF NOT EXISTS oneoff_runs (key text PRIMARY KEY, "startedAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz, result jsonb)`);
  const claimed = await x(`INSERT INTO oneoff_runs (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, KEY);
  if (!claimed) return;
  const items = await q(`SELECT id, name, brand FROM price_watch_items WHERE name ILIKE '%P4 Lite%' OR name ILIKE '%P4 lite%'`);
  for (const it of items) {
    const rows = await q(`SELECT store, status, price::float AS price, "inStock", "fetchedAt" FROM price_snapshots WHERE "itemId"=$1 AND "fetchedAt" > now() - interval '90 days' ORDER BY store, "fetchedAt"`, it.id);
    // compress consecutive identical readings into runs
    const runs: any[] = [];
    for (const r of rows) {
      const last = runs[runs.length - 1];
      const sig = `${r.status}|${r.price}|${r.inStock}`;
      if (last && last.store === r.store && last.sig === sig) { last.to = r.fetchedAt; last.n++; continue; }
      runs.push({ store: r.store, sig, from: r.fetchedAt, to: r.fetchedAt, n: 1 });
    }
    for (const s of [...new Set(runs.map(r => r.store))]) {
      const line = runs.filter(r => r.store === s).map(r => `${r.sig}@${new Date(r.from).toISOString().slice(5, 16)}..${new Date(r.to).toISOString().slice(5, 16)}x${r.n}`).join(' ; ');
      logger.info({ diag: KEY, item: it.name, store: s, runs: line.slice(0, 6000) }, 'PDIAG item history');
    }
  }
  // Store-wide: lower-price changes between consecutive readings of any status in the last 30 days
  const stats = await q(`
    WITH s AS (SELECT "itemId", store, status, price::float AS price, "fetchedAt",
                 LAG(price::float) OVER w AS prev, LAG(status) OVER w AS pst
               FROM price_snapshots WHERE price IS NOT NULL AND status IN ('ok','suspect') AND "fetchedAt" > now() - interval '40 days'
               WINDOW w AS (PARTITION BY "itemId", store ORDER BY "fetchedAt"))
    SELECT store, status, pst, COUNT(*) FILTER (WHERE price < prev)::int AS down, COUNT(*) FILTER (WHERE price > prev)::int AS up
    FROM s WHERE prev IS NOT NULL AND "fetchedAt" > now() - interval '30 days' GROUP BY 1,2,3 ORDER BY 1,2,3`);
  logger.info({ diag: KEY, stats }, 'PDIAG change stats');
  await x(`UPDATE oneoff_runs SET "finishedAt"=now() WHERE key=$1`, KEY);
}
