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

const JOBS = [{ key: 'batteries-2026-12-coin-cells-v1', file: 'batteries-2026-12.json' }, { key: 'hearing-aid-2026-12-power-one-v1', file: 'hearing-aid-2026-12.json' },
  { key: 'seizaiken-2026-12-watch-cells-v1', file: 'seizaiken-2026-12.json' },
  { key: 'seizaiken-2026-12-watch-cells-batch2-v1', file: 'seizaiken-2026-12-batch2.json' }];
// Follow-up fixes to those listings, run once each (see FIXES below).
const FIX_KEYS = ['batteries-2026-12-pack-names-and-stock-v1', 'batteries-2026-12-warranty-text-v1', 'batteries-2026-12-no-warranty-flag-v1'];

const q = (sql: string, ...a: unknown[]) => (prisma as any).$queryRawUnsafe(sql, ...a) as Promise<any[]>;
const x = (sql: string, ...a: unknown[]) => (prisma as any).$executeRawUnsafe(sql, ...a) as Promise<number>;

async function publicationIds(shop: string): Promise<string[]> {
  const d: any = await gql(shop, `{ publications(first: 20) { nodes { id } } }`);
  return d.publications.nodes.map((n: any) => n.id);
}

/**
 * Battery listings, round 2: pack names read "Pack of 1 / Pack of 5" (as customers expect)
 * and stock is tracked — with no stock a variant shows "Sold out" instead of being orderable.
 */
async function batteriesPackAndStock(shop: string) {
  const handles: string[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'oneoff', 'batteries-2026-12.json'), 'utf8')).map((i: any) => i.handle);
  const done: string[] = []; const failed: any[] = [];
  for (const handle of handles) {
    try {
      const d: any = await gql(shop, `query($h: String!) { productByIdentifier(identifier: { handle: $h }) { id options { id name optionValues { id name } } variants(first: 20) { nodes { id } } } }`, { h: handle });
      const p = d.productByIdentifier;
      if (!p) throw new Error('product not found');
      const opt = p.options.find((o: any) => /pack/i.test(o.name));
      const errs: string[] = [];
      if (opt) {
        const rename = opt.optionValues.filter((v: any) => /^\d+ Pack$/i.test(v.name)).map((v: any) => ({ id: v.id, name: `Pack of ${parseInt(v.name, 10)}` }));
        if (rename.length) {
          const r: any = await gql(shop, `mutation($p: ID!, $o: OptionUpdateInput!, $v: [OptionValueUpdateInput!]) { productOptionUpdate(productId: $p, option: $o, optionValuesToUpdate: $v) { userErrors { field message } } }`,
            { p: p.id, o: { id: opt.id }, v: rename });
          errs.push(...(r.productOptionUpdate.userErrors ?? []).map((e: any) => e.message));
        }
      }
      const u: any = await gql(shop, `mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { field message } } }`,
        { p: p.id, v: p.variants.nodes.map((v: any) => ({ id: v.id, inventoryPolicy: 'DENY', inventoryItem: { tracked: true } })) });
      errs.push(...(u.productVariantsBulkUpdate.userErrors ?? []).map((e: any) => e.message));
      if (errs.length) failed.push({ handle, errs }); else done.push(handle);
    } catch (e: any) { failed.push({ handle, error: String(e?.message || e) }); }
  }
  return { done: done.length, failed };
}
/** Batteries carry no manufacturer warranty: the product page's warranty line (custom.warranty) says what is true instead. */
async function batteriesWarranty(shop: string, field: { namespace: string; key: string; type: string; value: string } = { namespace: 'custom', key: 'warranty', type: 'single_line_text_field', value: 'Genuine, fresh stock' }) {
  const handles: string[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'oneoff', 'batteries-2026-12.json'), 'utf8')).map((i: any) => i.handle);
  const ids: string[] = [];
  for (const h of handles) {
    const d: any = await gql(shop, `query($h: String!) { productByIdentifier(identifier: { handle: $h }) { id } }`, { h });
    if (d.productByIdentifier) ids.push(d.productByIdentifier.id);
  }
  const errs: any[] = [];
  for (let i = 0; i < ids.length; i += 25) {
    const r: any = await gql(shop, `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`,
      { m: ids.slice(i, i + 25).map(ownerId => ({ ownerId, ...field })) });
    errs.push(...(r.metafieldsSet.userErrors ?? []));
  }
  return { products: ids.length, errs };
}
const FIXES: Record<string, (shop: string) => Promise<any>> = {
  'batteries-2026-12-pack-names-and-stock-v1': batteriesPackAndStock,
  'batteries-2026-12-warranty-text-v1': shop => batteriesWarranty(shop),
  // The theme hides the manufacturer-warranty lines (service centres, "Brand Warranty" badge) on products with this flag.
  'batteries-2026-12-no-warranty-flag-v1': shop => batteriesWarranty(shop, { namespace: 'custom', key: 'no_warranty', type: 'boolean', value: 'true' }),
};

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
  for (const key of FIX_KEYS) {
    const claimed = await x(`INSERT INTO oneoff_runs (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`, key);
    if (!claimed) continue;
    const result = await FIXES[key](s.shop).catch((e: any) => ({ error: String(e?.message || e) }));
    await x(`UPDATE oneoff_runs SET "finishedAt"=now(), result=$2::jsonb WHERE key=$1`, key, JSON.stringify(result));
    logger.info({ job: key, result }, 'One-off fix finished');
  }
}
