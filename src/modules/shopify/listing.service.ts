/**
 * New website listings for ERP products that aren't on Shopify yet.
 *
 * One listing per model + variant (the Market Prices entry), with every ERP colour
 * as an option. The page comes from the store the brand's price rule points at
 * (e.g. Ai+ → Flipkart): the scraper reads its photos and highlights, the ERP adds
 * price, MRP, stock and the Specifications table, then the product is created,
 * published and linked so the normal sync keeps it right from then on.
 *
 * Safety: nothing is created without a clean recent price between cost and MRP
 * and at least one photo. A listing is never created twice for the same entry
 * (tag erp:<itemId> is looked up before creating).
 */
import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import { specKey } from '../specs/specs.service';
import { dispatchScraper } from '../pricewatch/pricewatch.service';
import { gql } from './client';
import { getSettings, forgetVariantCache } from './sync.service';
import { brandKey } from './rules';
import { cleanImages, descriptionHtml, newListingPrice, optionValues, validBarcode } from './listing.rules';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

/** The Market Prices entry (model + variant) of each product. */
async function itemsOf(productIds: string[]) {
  return q(`SELECT p.id AS "productId", p.model, p.brand, COALESCE(g."itemId", i.id) AS "itemId"
            FROM products p
            LEFT JOIN price_watch_group_products g ON g."productId"=p.id
            LEFT JOIN price_watch_items i ON i."productId"=p.id
            WHERE p.id = ANY($1::text[])`, productIds);
}

/** Admin asked for listings: one job per model + variant. Returns what was queued and why others weren't. */
export async function requestListings(productIds: string[], userId: string | null) {
  const s = await getSettings();
  if (!s.shop || !s.locationId) throw new Error('Finish Setup (store and location) first');
  if (!Array.isArray(productIds) || !productIds.length) throw new Error('Nothing selected');
  const rows = await itemsOf(productIds.slice(0, 500));
  const rules = new Map((await q(`SELECT "brandKey", store FROM shopify_price_rules`)).map(r => [r.brandKey, r.store]));
  const problems: { productId: string; name: string; reason: string }[] = [];
  const items = new Map<string, any>();
  for (const r of rows) {
    if (!r.itemId) { problems.push({ productId: r.productId, name: r.model, reason: 'not on Market Prices yet' }); continue; }
    const store = rules.get(brandKey(r.brand));
    if (!store) { problems.push({ productId: r.productId, name: r.model, reason: `no price rule for ${r.brand} (tab 3)` }); continue; }
    if (!items.has(r.itemId)) items.set(r.itemId, { ...r, store });
  }
  let queued = 0;
  for (const it of items.values()) {
    const [link] = await q(`SELECT url FROM price_watch_links WHERE "itemId"=$1 AND store=$2 AND url IS NOT NULL AND "notListed"=false`, it.itemId, it.store);
    if (!link?.url) { problems.push({ productId: it.productId, name: it.model, reason: `no ${it.store} page found on Market Prices` }); continue; }
    const linkedColours = await q(`SELECT 1 FROM shopify_links l JOIN price_watch_group_products g ON g."productId"=l."productId" WHERE g."itemId"=$1 AND l.shop=$2 LIMIT 1`, it.itemId, s.shop);
    if (linkedColours.length) { problems.push({ productId: it.productId, name: it.model, reason: 'another colour is already on the website — link this one with Choose…' }); continue; }
    const n = await x(`INSERT INTO shopify_listing_jobs ("itemId", shop, store, url, status, attempts, error, "requestedBy", "updatedAt")
                       VALUES ($1,$2,$3,$4,'queued',0,NULL,$5,now())
                       ON CONFLICT ("itemId", shop) DO UPDATE SET store=EXCLUDED.store, url=EXCLUDED.url, status='queued', attempts=0, error=NULL,
                         "requestedBy"=EXCLUDED."requestedBy", "leasedAt"=NULL, page=NULL, "shopifyProductId"=NULL, "updatedAt"=now()
                       WHERE shopify_listing_jobs.status NOT IN ('queued','scraping','creating')`,
      it.itemId, s.shop, it.store, link.url, userId);
    if (n) queued++; else problems.push({ productId: it.productId, name: it.model, reason: 'already being created or created' });
  }
  if (queued) dispatchScraper(true).catch(() => undefined); // cloud scraper now; the showroom PC picks it up too
  return { queued, problems };
}

export async function listJobs() {
  const s = await getSettings();
  return q(`SELECT j.id, j."itemId", j.store, j.url, j.status, j.attempts, j.error, j."shopifyProductId", j."createdAt", j."updatedAt",
                   i.name, i.brand, (SELECT COUNT(*)::int FROM price_watch_group_products g WHERE g."itemId"=j."itemId") AS colours,
                   COALESCE(jsonb_array_length(j.page->'images'), 0) AS photos
            FROM shopify_listing_jobs j JOIN price_watch_items i ON i.id=j."itemId"
            WHERE j.shop=$1 ORDER BY j."updatedAt" DESC LIMIT 300`, s.shop ?? '');
}

export async function retryJob(id: string) {
  const n = await x(`UPDATE shopify_listing_jobs SET status='queued', attempts=0, error=NULL, "leasedAt"=NULL, "updatedAt"=now() WHERE id=$1 AND (status='failed' OR (status='creating' AND "updatedAt" < now() - interval '15 minutes'))`, id);
  if (!n) throw new Error('Only a failed (or stuck) listing can be tried again');
  dispatchScraper(true).catch(() => undefined);
  return { ok: true };
}
export async function cancelJob(id: string) {
  await x(`DELETE FROM shopify_listing_jobs WHERE id=$1 AND status IN ('queued','failed')`, id);
  return { ok: true };
}

// ── Scraper side ───────────────────────────────────────────────────────────
/** Jobs for the scraper. A job taken more than 15 minutes ago and not answered is handed out again. */
export async function botJobs(limit = 5) {
  const rows = await q(`UPDATE shopify_listing_jobs j SET status='scraping', "leasedAt"=now(), attempts=attempts+1, "updatedAt"=now()
                        FROM (SELECT id FROM shopify_listing_jobs
                              WHERE (status='queued' OR (status='scraping' AND "leasedAt" < now() - interval '15 minutes')) AND attempts < 4
                              ORDER BY "createdAt" LIMIT $1 FOR UPDATE SKIP LOCKED) pick
                        WHERE j.id=pick.id
                        RETURNING j.id, j.store, j.url, j."itemId"`, Math.min(20, Math.max(1, limit)));
  if (!rows.length) {
    // Jobs that used up their attempts become failed so the admin sees them.
    await x(`UPDATE shopify_listing_jobs SET status='failed', error=COALESCE(error, 'store page could not be read after 4 tries'), "updatedAt"=now()
             WHERE status IN ('queued','scraping') AND attempts >= 4 AND ("leasedAt" IS NULL OR "leasedAt" < now() - interval '15 minutes')`);
    return [];
  }
  const names = new Map<string, any>((await q(`SELECT id, name, brand FROM price_watch_items WHERE id = ANY($1::text[])`, rows.map(r => r.itemId))).map(r => [r.id, r]));
  return rows.map(r => ({ id: r.id, store: r.store, url: r.url, name: names.get(r.itemId)?.name, brand: names.get(r.itemId)?.brand }));
}

export interface PageResult { ok: boolean; error?: string; title?: string; images?: string[]; highlights?: string[]; description?: string }

export async function botResult(id: string, r: PageResult) {
  const [job] = await q(`SELECT * FROM shopify_listing_jobs WHERE id=$1`, id);
  if (!job || job.status !== 'scraping') return { ok: false, ignored: true };
  const images = cleanImages(Array.isArray(r?.images) ? r.images : []);
  if (!r?.ok || !images.length) {
    const err = r?.ok ? 'no product photos found on the page' : String(r?.error || 'page could not be read').slice(0, 300);
    // Blocked / timed out pages are tried again (up to 4 times); a page without photos is not.
    const again = !r?.ok && job.attempts < 4;
    await x(`UPDATE shopify_listing_jobs SET status=$2, error=$3, "leasedAt"=NULL, "updatedAt"=now() WHERE id=$1`, id, again ? 'queued' : 'failed', err);
    return { ok: true, status: again ? 'queued' : 'failed' };
  }
  const page = {
    title: String(r.title ?? '').slice(0, 300),
    images,
    highlights: (Array.isArray(r.highlights) ? r.highlights : []).map(h => String(h).slice(0, 300)).slice(0, 20),
    description: String(r.description ?? '').slice(0, 4000),
  };
  await x(`UPDATE shopify_listing_jobs SET status='creating', page=$2::jsonb, error=NULL, "updatedAt"=now() WHERE id=$1`, id, JSON.stringify(page));
  try {
    const productId = await createListing(id);
    return { ok: true, status: 'done', productId };
  } catch (e: any) {
    await x(`UPDATE shopify_listing_jobs SET status='failed', error=$2, "updatedAt"=now() WHERE id=$1`, id, String(e?.message || e).slice(0, 500));
    logger.warn({ id, err: e?.message }, 'Shopify listing could not be created');
    return { ok: true, status: 'failed', error: e?.message };
  }
}

// ── Building the product ───────────────────────────────────────────────────
let publicationIds: { at: number; ids: string[] } | null = null;
async function publications(shop: string): Promise<string[]> {
  if (publicationIds && Date.now() - publicationIds.at < 3_600_000) return publicationIds.ids;
  const d: any = await gql(shop, `{ publications(first: 20) { nodes { id } } }`);
  publicationIds = { at: Date.now(), ids: d.publications.nodes.map((n: any) => n.id) };
  return publicationIds.ids;
}

export async function createListing(jobId: string): Promise<string> {
  const s = await getSettings();
  if (!s.shop || !s.locationId) throw new Error('Store / location not set');
  const [job] = await q(`SELECT j.*, i.name, i.brand FROM shopify_listing_jobs j JOIN price_watch_items i ON i.id=j."itemId" WHERE j.id=$1`, jobId);
  if (!job) throw new Error('Listing request not found');
  if (job.shop !== s.shop) throw new Error('Listing was asked for another store');

  // Colours: every live ERP product of this model + variant that isn't on the website yet.
  const colours = await q(`
    SELECT p.id, p.model, p.ean, p.brand, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, c.name AS category,
           ${sellableStockSql('p')}::int AS stock
    FROM price_watch_group_products g JOIN products p ON p.id=g."productId"
    LEFT JOIN product_categories c ON c.id=p."categoryId"
    LEFT JOIN shopify_links l ON l."productId"=p.id AND l.shop=$2
    WHERE g."itemId"=$1 AND p."isDeleted"=false AND l."productId" IS NULL
    ORDER BY p.model`, job.itemId, s.shop);
  if (!colours.length) {
    const [single] = await q(`SELECT p.id, p.model, p.ean, p.brand, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, c.name AS category, ${sellableStockSql('p')}::int AS stock
                              FROM price_watch_items i JOIN products p ON p.id=i."productId" LEFT JOIN product_categories c ON c.id=p."categoryId"
                              LEFT JOIN shopify_links l ON l."productId"=p.id AND l.shop=$2
                              WHERE i.id=$1 AND p."isDeleted"=false AND l."productId" IS NULL`, job.itemId, s.shop);
    if (single) colours.push(single); else throw new Error('No ERP product left to list (all colours already linked or deleted)');
  }

  // Price: the brand's store, same for every colour, checked against the strictest MRP / cost.
  const [snap] = await q(`SELECT status, price::float AS price, "fetchedAt" FROM price_snapshots WHERE "itemId"=$1 AND store=$2 ORDER BY "fetchedAt" DESC LIMIT 1`, job.itemId, job.store);
  const mrps = colours.map(c => c.mrp).filter((n: number) => n > 0);
  const costs = colours.map(c => c.cost).filter((n: number) => n > 0);
  const pr = newListingPrice({
    price: snap?.price ?? null, status: snap?.status ?? null,
    ageHours: snap ? (Date.now() - new Date(snap.fetchedAt).getTime()) / 3_600_000 : null, maxAgeHours: s.maxAgeHours,
    mrp: mrps.length ? Math.min(...mrps) : null, cost: costs.length ? Math.max(...costs) : null,
  });
  if (pr.ok === false) throw new Error(`Not created — ${pr.reason}`);

  const page = job.page ?? {};
  const [spec] = await q(`SELECT specs FROM spec_entries WHERE key=$1`, specKey(colours[0].brand, colours[0].model));
  const values = optionValues(colours.map(c => c.model));
  const mrp = mrps.length ? Math.min(...mrps) : null;
  const tag = `erp:${job.itemId}`;

  // Never two listings for one entry: a product carrying our tag is updated, not duplicated.
  const found: any = await gql(s.shop, `query($q: String!) { products(first: 1, query: $q) { nodes { id } } }`, { q: `tag:'${tag}'` });
  const existingId: string | null = job.shopifyProductId || found.products.nodes[0]?.id || null;

  const input = {
    title: job.name, vendor: job.brand ?? colours[0].brand, productType: colours[0].category ?? undefined,
    descriptionHtml: descriptionHtml(page.highlights ?? [], spec?.specs ?? null, page.description ?? ''),
    status: 'ACTIVE', tags: [tag, 'erp-created'],
    productOptions: [{ name: 'Colour', values: values.map(v => ({ name: v })) }],
    files: (page.images ?? []).map((u: string, i: number) => ({ originalSource: u, contentType: 'IMAGE', alt: `${job.name}${i ? ` ${i + 1}` : ''}` })),
    variants: colours.map((c, i) => ({
      optionValues: [{ optionName: 'Colour', name: values[i] }],
      price: pr.price.toFixed(2),
      compareAtPrice: mrp && Math.round(c.mrp || mrp) > pr.price ? Math.round(c.mrp || mrp).toFixed(2) : null,
      sku: c.model,
      ...(validBarcode(c.ean) ? { barcodes: [{ value: String(c.ean).trim() }] } : {}),
      inventoryPolicy: 'DENY',
      inventoryItem: { tracked: true },
      inventoryQuantities: [{ locationId: s.locationId, name: 'available', quantity: Math.max(0, Number(c.stock) || 0) }],
    })),
  };
  const d: any = await gql(s.shop, `mutation($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product { id handle variants(first: 100) { nodes { id sku inventoryItem { id } } } }
      userErrors { field message code }
    } }`, { input, identifier: existingId ? { id: existingId } : null });
  const errs = d.productSet.userErrors as any[];
  if (errs.length) throw new Error('Shopify refused the listing: ' + errs.map(e => e.message).join('; '));
  const product = d.productSet.product;
  await x(`UPDATE shopify_listing_jobs SET "shopifyProductId"=$2, "updatedAt"=now() WHERE id=$1`, jobId, product.id);

  // Visible everywhere the store sells (Online Store, POS, Google…), like the existing products.
  const pubs = await publications(s.shop);
  if (pubs.length) {
    const pd: any = await gql(s.shop, `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
      { id: product.id, input: pubs.map(publicationId => ({ publicationId })) });
    const pe = pd.publishablePublish.userErrors as any[];
    if (pe.length) logger.warn({ product: product.id, pe }, 'Shopify listing created but not published everywhere');
  }

  // Link every colour so the sync keeps stock and price right from now on.
  const bySku = new Map<string, any>(product.variants.nodes.map((v: any) => [v.sku, v]));
  let linked = 0;
  for (const [i, c] of colours.entries()) {
    const v = bySku.get(c.model) ?? product.variants.nodes[i];
    if (!v) continue;
    const n = await x(`INSERT INTO shopify_links ("productId", shop, "variantId", "inventoryItemId", "shopifyProductId", "variantName", "linkedBy", "linkedAt")
                       VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT DO NOTHING`,
      c.id, s.shop, v.id, v.inventoryItem.id, product.id, `${job.name} - ${values[i]}`, job.requestedBy);
    linked += n;
  }
  await x(`UPDATE shopify_listing_jobs SET status='done', error=NULL, "updatedAt"=now() WHERE id=$1`, jobId);
  await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry)
           VALUES ($1,'listing',$2,$3,$4,'',$5,'applied',$6,false)`,
    crypto.randomUUID(), colours[0].id, product.id, job.name, `₹${pr.price} · ${colours.length} colour(s)`, `new listing from ${job.store} · ${(page.images ?? []).length} photos · ${linked} linked`);
  forgetVariantCache(); // the Link page shows the new product on its next load
  return product.id;
}

