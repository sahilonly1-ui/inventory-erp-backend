/** One-time check of the price-drop panel, written to the server log (run once per key). */
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { priceDrops } from './pricewatch.service';

const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
const KEY = 'pricewatch-drops-diag-2026-12-23-v4';

export async function runPriceDiag() {
  await x(`CREATE TABLE IF NOT EXISTS oneoff_runs (key text PRIMARY KEY, "startedAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz, result jsonb)`);
  const claimed = await x(`INSERT INTO oneoff_runs (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, KEY);
  if (!claimed) return;
  for (const d of [1, 3, 7, 30, 90]) {
    const t = Date.now();
    try {
      const rows = await priceDrops(d);
      const realme = rows.filter(r => /P4 Lite/i.test(r.name)).map(r => `${r.name} ${r.store} ${r.was}->${r.now} ${r.pct}% at ${new Date(r.droppedAt).toISOString().slice(0, 16)}`);
      const byStore: Record<string, number> = {};
      for (const r of rows) byStore[r.store] = (byStore[r.store] ?? 0) + 1;
      logger.info({ diag: KEY, days: d, n: rows.length, ms: Date.now() - t, byStore, realme, top: rows.slice(0, 5).map(r => `${r.name} ${r.store} ${r.was}->${r.now}`) }, 'PDIAG2 drops');
    } catch (e: any) { logger.warn({ diag: KEY, days: d, err: String(e?.message || e).slice(0, 800) }, 'PDIAG2 drops FAILED'); }
  }
  await x(`UPDATE oneoff_runs SET "finishedAt"=now() WHERE key=$1`, KEY);
}
