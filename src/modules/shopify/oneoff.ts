/**
 * One-off catalogue imports, run once at start-up and recorded in oneoff_runs so they
 * never repeat. Each file under ./oneoff is a list of productSet inputs (matched by
 * handle, so a re-run only updates the same products) that gets published to every
 * sales channel. Results are written to the log and to oneoff_runs.result.
 */
import fs from 'fs';
import path from 'path';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { gql } from './client';
import { getSettings } from './sync.service';

const JOBS = [{ key: 'batteries-2026-12-coin-cells-v1', file: 'batteries-2026-12.json' }];

const q = (sql: string, ...a: unknown[]) => (prisma as any).$queryRawUnsafe(sql, ...a) as Promise<any[]>;
const x = (sql: string, ...a: unknown[]) => (prisma as any).$executeRawUnsafe(sql, ...a) as Promise<number>;

async function publicationIds(shop: string): Promise<string[]> {
  const d: any = await gql(shop, `{ publications(first: 20) { nodes { id } } }`);
  return d.publications.nodes.map((n: any) => n.id);
}

export async function runOneOffs() {
  await x(`CREATE TABLE IF NOT EXISTS oneoff_runs (key text PRIMARY KEY, "startedAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz, result jsonb)`);
  const s = await getSettings();
  if (!s.shop) { logger.warn('One-off imports skipped: no Shopify store connected'); return; }
  for (const job of JOBS) {
    const claimed = await x(`INSERT INTO oneoff_runs (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, job.key);
    if (!claimed) continue;
    const inputs: any[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'oneoff', job.file), 'utf8'));
    logger.info({ job: job.key, products: inputs.length, shop: s.shop }, 'One-off import started');
    const pubs = await publicationIds(s.shop).catch(() => [] as string[]);
    const done: any[] = []; const failed: any[] = [];
    for (const input of inputs) {
      try {
        const d: any = await gql(s.shop, `mutation($id: ProductSetIdentifiers, $input: ProductSetInput!) {
            productSet(identifier: $id, input: $input, synchronous: true) { product { id handle variantsCount { count } media(first: 1) { nodes { id } } } userErrors { field message code } } }`,
          { id: { handle: input.handle }, input });
        const errs = d.productSet.userErrors ?? [];
        const p = d.productSet.product;
        if (!p) throw new Error(errs.map((e: any) => `${(e.field ?? []).join('.')}: ${e.message}`).join('; ') || 'no product returned');
        if (pubs.length) {
          const pd: any = await gql(s.shop, `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
            { id: p.id, input: pubs.map(publicationId => ({ publicationId })) });
          if (pd.publishablePublish.userErrors?.length) errs.push(...pd.publishablePublish.userErrors);
        }
        done.push({ handle: p.handle, id: p.id, variants: p.variantsCount?.count, warnings: errs.map((e: any) => e.message) });
        logger.info({ job: job.key, handle: p.handle, id: p.id, warnings: errs.length ? errs : undefined }, 'One-off import: product saved');
      } catch (e: any) {
        failed.push({ handle: input.handle, error: String(e?.message || e).slice(0, 500) });
        logger.warn({ job: job.key, handle: input.handle, err: e?.message }, 'One-off import: product FAILED');
      }
    }
    await x(`UPDATE oneoff_runs SET "finishedAt"=now(), result=$2::jsonb WHERE key=$1`, job.key, JSON.stringify({ done, failed }));
    logger.info({ job: job.key, saved: done.length, failed: failed.length }, 'One-off import finished');
  }
}
