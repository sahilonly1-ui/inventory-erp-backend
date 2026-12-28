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
import { storePaused } from '../pricewatch/stores';
import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import { specKey } from '../specs/specs.service';
import { builtInTemplate, GENERIC } from '../specs/specs.templates';
import { dispatchScraper } from '../pricewatch/pricewatch.service';
import { gql } from './client';
import { getSettings, forgetVariantCache } from './sync.service';
import { brandKey, usableStatus, SHOWROOM_PIN } from './rules';
import { specsMetafields, categoryWants, seoDescription, type CategoryEntries, type CategoryWant, type MetaInput } from './listing.meta';
import { cleanImages, cleanSpecs, listingDescription, showcaseHtml, familyKey, familyName, handleOf, planVariants, tagsFor, taxonomyTerm, PageVariant, memOf, type PlannedVariant } from './listing.rules';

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

/** Store order when the brand's own store has no usable page. */
const STORE_ORDER = ['flipkart', 'amazon', 'reliance', 'croma', 'official'];
const STORE_LABEL: Record<string, string> = { flipkart: 'Flipkart', amazon: 'Amazon', reliance: 'Reliance Digital', croma: 'Croma', official: 'Brand site' };
export const storeLabel = (s: string) => STORE_LABEL[s] ?? s;

/**
 * Every store page on Market Prices for this model (all its colours and RAM/storage),
 * best first: the brand's price-rule store, then Flipkart, Amazon, Reliance, Croma, brand
 * site, others; within a store the asked-for variant first. A listing that can't be made
 * from one page moves on to the next, so one bad page never stops it.
 */
async function familyLinks(fk: string, brand: string, preferItemIds: string[], ruleStore: string | null): Promise<{ itemId: string; store: string; url: string }[]> {
  const famItems = await q(`SELECT DISTINCT COALESCE(g."itemId", i.id) AS "itemId", p.model FROM products p
                            LEFT JOIN price_watch_group_products g ON g."productId"=p.id LEFT JOIN price_watch_items i ON i."productId"=p.id
                            WHERE p."isDeleted"=false AND lower(p.brand)=lower($1)`, brand);
  const ids = [...new Set([...preferItemIds, ...famItems.filter(r => r.itemId && familyKey(brand, r.model) === fk).map(r => r.itemId)])];
  if (!ids.length) return [];
  const links = await q(`SELECT "itemId", store, url FROM price_watch_links WHERE "itemId" = ANY($1::text[]) AND url IS NOT NULL AND url <> '' AND "notListed"=false`, ids);
  const rank = (st: string) => (st === ruleStore ? -1 : STORE_ORDER.indexOf(st) < 0 ? 99 : STORE_ORDER.indexOf(st));
  const seen = new Set<string>();
  return links
    .filter(l => !storePaused(l.store))
    .sort((a, b) => rank(a.store) - rank(b.store) || Number(!preferItemIds.includes(a.itemId)) - Number(!preferItemIds.includes(b.itemId)))
    .filter(l => !seen.has(l.url) && seen.add(l.url));
}

/**
 * The page didn't give a listing (blocked, no photos, mixed models): move the job to the
 * next store page of the same model. False when every page has been tried.
 */
async function tryNextStore(job: any, reason: string): Promise<boolean> {
  const [it] = await q(`SELECT name, brand FROM price_watch_items WHERE id=$1`, job.itemId);
  if (!it) return false;
  const fk = job.familyKey ?? familyKey(it.brand, it.name);
  const tried = new Set<string>([...(job.tried ?? []), job.url]);
  const next = (await familyLinks(fk, it.brand, [job.itemId], null)).find(l => !tried.has(l.url));
  const history = `${job.history ? job.history + ' · ' : ''}${storeLabel(job.store)}: ${reason}`.slice(-1200);
  if (!next) {
    await x(`UPDATE shopify_listing_jobs SET status='failed', error=$2, "leasedAt"=NULL, tried=$3::text[], history=$4, "updatedAt"=now() WHERE id=$1`,
      job.id, tried.size > 1 ? `no store page gave a listing — ${history}` : `${reason} — no other store page for this model on Market Prices (add a link there and press Try again)`, [...tried], history);
    return false;
  }
  await x(`UPDATE shopify_listing_jobs SET store=$2, url=$3, status='queued', attempts=0, error=NULL, "leasedAt"=NULL, page=NULL, tried=$4::text[], history=$5, "updatedAt"=now() WHERE id=$1`,
    job.id, next.store, next.url, [...tried], history);
  logger.info({ id: job.id, from: job.store, to: next.store, reason }, 'Shopify listing: trying the next store page');
  dispatchScraper(true).catch(() => undefined);
  return true;
}

/**
 * Admin asked for listings. One job per MODEL (all colours and RAM/storage variants
 * together), whichever of its products were ticked. Returns what was queued and why
 * others weren't.
 */
export async function requestListings(productIds: string[], userId: string | null) {
  const s = await getSettings();
  if (!s.shop || !s.locationId) throw new Error('Finish Setup (store and location) first');
  if (!Array.isArray(productIds) || !productIds.length) throw new Error('Nothing selected');
  const rows = await itemsOf(productIds.slice(0, 500));
  const rules = new Map<string, string>((await q(`SELECT "brandKey", store FROM shopify_price_rules`)).map(r => [r.brandKey, r.store]));
  const ours = await ourProducts(s.shop);
  const problems: { productId: string; name: string; reason: string }[] = [];
  const families = new Map<string, any>();
  for (const r of rows) {
    if (!r.itemId) { problems.push({ productId: r.productId, name: r.model, reason: 'not on Market Prices yet' }); continue; }
    const store: string | null = rules.get(brandKey(r.brand)) ?? null;   // no rule: the best store with a page is used
    const fk = familyKey(r.brand, r.model);
    const f = families.get(fk) ?? { fk, store, items: [] as any[], first: r };
    f.items.push(r);
    families.set(fk, f);
  }
  let queued = 0;
  for (const f of families.values()) {
    // A store page for this model: the brand's store first (the ticked variant's page, else any
    // variant's), else any other store with a page; the others are kept as fall-backs.
    const itemIds = [...new Set(f.items.map((r: any) => r.itemId))] as string[];
    const link = (await familyLinks(f.fk, f.first.brand, itemIds, f.store))[0];
    if (!link?.url) { problems.push({ productId: f.first.productId, name: familyName(f.first.model), reason: 'no store page for this model on Market Prices — add a link there first' }); continue; }
    // Colours already on the website as products we did NOT create: don't make a second listing.
    const foreign = await q(`SELECT p.model FROM shopify_links l JOIN products p ON p.id=l."productId"
                             WHERE l.shop=$1 AND p."isDeleted"=false AND lower(p.brand)=lower($2) AND NOT (l."shopifyProductId" = ANY($3::text[]))`, s.shop, f.first.brand, [...ours]);
    const foreignNames = foreign.filter(r => familyKey(f.first.brand, r.model) === f.fk).map(r => r.model);
    if (foreignNames.length) {
      problems.push({ productId: f.first.productId, name: familyName(f.first.model), reason: `already on the website (${foreignNames.slice(0, 2).join(', ')}) — use “➕ Add to …” on its row to add this size / colour to that website product, or link it with Choose…` });
      continue;
    }
    const n = await x(`INSERT INTO shopify_listing_jobs ("itemId", "familyKey", shop, store, url, status, attempts, error, "requestedBy", "updatedAt")
                       VALUES ($1,$2,$3,$4,$5,'queued',0,NULL,$6,now())
                       ON CONFLICT ("familyKey", shop) WHERE "familyKey" IS NOT NULL DO UPDATE SET store=EXCLUDED.store, url=EXCLUDED.url, status='queued', attempts=0, error=NULL, tried='{}', history=NULL,
                         "requestedBy"=EXCLUDED."requestedBy", "leasedAt"=NULL, page=NULL, approval=NULL, "allowed"='{}', "approvedBy"=NULL, "updatedAt"=now()
                       WHERE shopify_listing_jobs.status NOT IN ('queued','scraping','creating')`,
      link.itemId, f.fk, s.shop, link.store, link.url, userId).catch(async (e: any) => {
        // The old one-variant job of the same entry: turn it into this model's job.
        if (!/duplicate key|unique/i.test(String(e?.message))) throw e;
        return x(`UPDATE shopify_listing_jobs SET "familyKey"=$2, store=$4, url=$5, status='queued', attempts=0, error=NULL, tried='{}', history=NULL, "requestedBy"=$6, "leasedAt"=NULL, page=NULL, approval=NULL, "allowed"='{}', "approvedBy"=NULL, "updatedAt"=now()
                  WHERE "itemId"=$1 AND shop=$3 AND status NOT IN ('queued','scraping','creating')`, link.itemId, f.fk, s.shop, link.store, link.url, userId);
      });
    if (n) queued++; else problems.push({ productId: f.first.productId, name: familyName(f.first.model), reason: 'already being created' });
  }
  if (queued) dispatchScraper(true).catch(() => undefined); // cloud scraper now; the showroom PC picks it up too
  return { queued, problems };
}

/** Shopify products this ERP created (so they may be rebuilt). */
async function ourProducts(shop: string): Promise<Set<string>> {
  return new Set((await q(`SELECT "shopifyProductId" FROM shopify_listing_jobs WHERE shop=$1 AND "shopifyProductId" IS NOT NULL`, shop)).map(r => r.shopifyProductId));
}

export async function listJobs() {
  const s = await getSettings();
  return q(`SELECT j.id, j."itemId", j.store, j.url, j.status, j.attempts, j.error, j.approval, j."shopifyProductId", j."createdAt", j."updatedAt", j.history,
                   i.name, i.brand, (SELECT COUNT(*)::int FROM price_watch_group_products g WHERE g."itemId"=j."itemId") AS colours,
                   COALESCE(jsonb_array_length(j.page->'images'), 0) AS photos
            FROM shopify_listing_jobs j JOIN price_watch_items i ON i.id=j."itemId"
            WHERE j.shop=$1 ORDER BY j."updatedAt" DESC LIMIT 300`, s.shop ?? '');
}

export async function retryJob(id: string) {
  const n = await x(`UPDATE shopify_listing_jobs SET status='queued', attempts=0, error=NULL, approval=NULL, "allowed"='{}', "approvedBy"=NULL, "leasedAt"=NULL, tried='{}', history=NULL, "updatedAt"=now() WHERE id=$1 AND (status IN ('failed','done') OR (status='creating' AND "updatedAt" < now() - interval '15 minutes'))`, id);
  if (!n) throw new Error('This listing is being made right now — wait for it to finish');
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
  // Listings that failed on their one page before other stores were tried (older rows): try the next store now.
  const older = await q(`SELECT * FROM shopify_listing_jobs WHERE status='failed' AND cardinality(tried)=0 AND history IS NULL AND approval IS NULL
                         AND (error ILIKE 'no product photos%' OR error ILIKE '%page could not be read%' OR error ILIKE 'store page blocked%' OR error ILIKE '%timed out%' OR error ILIKE '%variants — more than one model%')
                         LIMIT 20`);
  for (const j of older) await tryNextStore(j, j.error);
  // Jobs waiting on a store that is switched off go on to the next store's page.
  for (const j of (await q(`SELECT * FROM shopify_listing_jobs WHERE status='queued'`)).filter(j => storePaused(j.store))) await tryNextStore(j, 'this store is switched off');
  const rows = await q(`UPDATE shopify_listing_jobs j SET status='scraping', "leasedAt"=now(), attempts=attempts+1, "updatedAt"=now()
                        FROM (SELECT id FROM shopify_listing_jobs
                              WHERE (status='queued' OR (status='scraping' AND "leasedAt" < now() - interval '15 minutes')) AND attempts < 4
                              ORDER BY "createdAt" LIMIT $1 FOR UPDATE SKIP LOCKED) pick
                        WHERE j.id=pick.id
                        RETURNING j.id, j.store, j.url, j."itemId"`, Math.min(20, Math.max(1, limit)));
  if (!rows.length) {
    // Jobs that used up their attempts on one page go on to the next store's page; with none left they fail.
    const stuck = await q(`SELECT * FROM shopify_listing_jobs WHERE status IN ('queued','scraping') AND attempts >= 4 AND ("leasedAt" IS NULL OR "leasedAt" < now() - interval '15 minutes')`);
    for (const j of stuck) await tryNextStore(j, j.error || 'page could not be read after 4 tries');
    return [];
  }
  const names = new Map<string, any>((await q(`SELECT id, name, brand FROM price_watch_items WHERE id = ANY($1::text[])`, rows.map(r => r.itemId))).map(r => [r.id, r]));
  return rows.map(r => ({ id: r.id, store: r.store, url: r.url, name: names.get(r.itemId)?.name, brand: names.get(r.itemId)?.brand }));
}

export interface PageResult {
  ok: boolean; error?: string; title?: string; family?: string; images?: string[]; highlights?: string[]; description?: string;
  showcase?: string[]; variants?: { family?: string; url?: string; colour?: string; ram?: number | null; storage?: number | null; price?: number | null; mrp?: number | null; inStock?: boolean | null; pincode?: string | null; images?: string[] }[];
}

const numOrNull = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

export async function botResult(id: string, r: PageResult) {
  const [job] = await q(`SELECT * FROM shopify_listing_jobs WHERE id=$1`, id);
  if (!job || job.status !== 'scraping') return { ok: false, ignored: true };
  // Older scrapers send one page; newer ones every variant of the model.
  const rawVariants = Array.isArray(r?.variants) && r.variants.length ? r.variants : [{ images: r?.images ?? [] }];
  const variants: PageVariant[] = rawVariants.slice(0, 60).map(v => ({
    url: String(v?.url ?? '').slice(0, 500), colour: String(v?.colour ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
    ram: numOrNull(v?.ram), storage: numOrNull(v?.storage), price: numOrNull(v?.price), mrp: numOrNull(v?.mrp),
    inStock: typeof v?.inStock === 'boolean' ? v.inStock : null, pincode: v?.pincode ? String(v.pincode).slice(0, 10) : null, images: cleanImages(Array.isArray(v?.images) ? v.images : [], 30),
  }));
  // Only the model this listing is for: a page of another model (a "similar products"
  // link the scraper should never have followed) is dropped here as well.
  const fam = String(r?.family ?? '').trim().toLowerCase();
  const famOf = (v: any) => String(v?.family ?? '').trim().toLowerCase();
  const otherModels = fam ? rawVariants.filter(v => famOf(v) && famOf(v) !== fam).map(famOf) : [];
  if (otherModels.length) {
    for (let k = variants.length - 1; k >= 0; k--) if (famOf(rawVariants[k]) && famOf(rawVariants[k]) !== fam) variants.splice(k, 1);
    logger.warn({ id, otherModels: [...new Set(otherModels)] }, 'Listing: pages of other models dropped');
  }
  if (variants.length > 30) {
    const moved = await tryNextStore(job, `the page showed ${variants.length} variants (more than one model mixed in?)`);
    return { ok: true, status: moved ? 'queued' : 'failed' };
  }
  const photos = variants.reduce((n, v) => n + v.images.length, 0);
  if (!r?.ok || !photos) {
    const err = r?.ok ? 'no product photos found on the page' : String(r?.error || 'page could not be read').slice(0, 300);
    // A blocked / timed-out page gets one more go; then (and for a page without photos) the next store's page.
    if (!r?.ok && job.attempts < 2) {
      await x(`UPDATE shopify_listing_jobs SET status='queued', error=$2, "leasedAt"=NULL, "updatedAt"=now() WHERE id=$1`, id, err);
      return { ok: true, status: 'queued' };
    }
    const moved = await tryNextStore(job, err);
    return { ok: true, status: moved ? 'queued' : 'failed' };
  }
  const page = {
    title: String(r.title ?? '').slice(0, 300),
    family: String(r.family ?? '').slice(0, 200),
    images: variants.flatMap(v => v.images).slice(0, 200),
    variants,
    showcase: cleanImages(Array.isArray(r.showcase) ? r.showcase : [], 30),
    specs: cleanSpecs((r as any).specs),
    highlights: (Array.isArray(r.highlights) ? r.highlights : []).map(h => String(h).slice(0, 300)).slice(0, 20),
    description: String(r.description ?? '').slice(0, 4000),
  };
  await x(`UPDATE shopify_listing_jobs SET status='creating', page=$2::jsonb, error=NULL, approval=NULL, "updatedAt"=now() WHERE id=$1`, id, JSON.stringify(page));
  return runCreate(id);
}

/** Makes the Shopify product from the read page; a price that needs approval is kept for the admin. */
async function runCreate(id: string) {
  try {
    const productId = await createListing(id);
    return { ok: true, status: 'done', productId };
  } catch (e: any) {
    await x(`UPDATE shopify_listing_jobs SET status='failed', error=$2, approval=$3::jsonb, "updatedAt"=now() WHERE id=$1`,
      id, String(e?.message || e).slice(0, 1500), e?.approval ? JSON.stringify(e.approval) : null);
    logger.warn({ id, err: e?.message }, 'Shopify listing could not be created');
    return { ok: true, status: 'failed', error: e?.message, approval: e?.approval ?? null };
  }
}

/**
 * The admin saw the price warning (below cost / above MRP) and accepted it: make the listing
 * now with those prices, from the page already read. Only the warnings shown are accepted.
 */
export async function approveJob(id: string, codes: string[], userId: string | null) {
  const [job] = await q(`SELECT status, approval, error, page IS NOT NULL AS "hasPage" FROM shopify_listing_jobs WHERE id=$1`, id);
  if (!job) throw new Error('Listing request not found');
  // Older failures ("store price not clean …") carry no warning list yet: that one is "no_price".
  const legacyNoPrice = !job.approval?.codes?.length && /store price not clean|no price on the store page|store price older than/i.test(job.error ?? '');
  const asked: string[] = legacyNoPrice ? ['no_price'] : (job.approval?.codes ?? []);
  const ok = codes.filter(c => asked.includes(c));
  if (job.status !== 'failed' || !asked.length || !job.hasPage) throw new Error('Nothing to approve on this listing — press Try again');
  if (ok.length !== asked.length) throw new Error('Accept every warning shown to create this listing');
  const n = await x(`UPDATE shopify_listing_jobs SET status='creating', "allowed"=ARRAY(SELECT DISTINCT unnest(COALESCE("allowed", '{}') || $2::text[])), "approvedBy"=$3, approval=NULL, error=NULL, "updatedAt"=now()
                     WHERE id=$1 AND status='failed'`, id, ok, userId);
  if (!n) throw new Error('This listing changed meanwhile — refresh the page');
  // Accepting adds to what was accepted before (a second warning shown after the first OK keeps the first).
  logger.info({ id, accepted: ok, userId }, 'Shopify listing prices accepted by admin');
  return runCreate(id);
}

// ── Building the product ───────────────────────────────────────────────────
let publicationIds: { at: number; ids: string[] } | null = null;
async function publications(shop: string): Promise<string[]> {
  if (publicationIds && Date.now() - publicationIds.at < 3_600_000) return publicationIds.ids;
  const d: any = await gql(shop, `{ publications(first: 20) { nodes { id } } }`);
  publicationIds = { at: Date.now(), ids: d.publications.nodes.map((n: any) => n.id) };
  return publicationIds.ids;
}

const categoryCache = new Map<string, string | null>();
/** Shopify Standard Product Taxonomy category for an ERP category ("Smartphone" → Smart Phones). */
async function categoryId(shop: string, erpCategory: string | null): Promise<string | null> {
  const term = taxonomyTerm(erpCategory);
  if (!term) return null;
  if (categoryCache.has(term)) return categoryCache.get(term)!;
  let id: string | null = null;
  try {
    const d: any = await gql(shop, `query($s: String!) { taxonomy { categories(search: $s, first: 10) { nodes { id fullName } } } }`, { s: term });
    const nodes: any[] = d.taxonomy?.categories?.nodes ?? [];
    const t = term.toLowerCase();
    id = (nodes.find(n => String(n.fullName).toLowerCase().endsWith('> ' + t)) ?? nodes.find(n => String(n.fullName).toLowerCase().includes(t)) ?? null)?.id ?? null;
  } catch (e: any) { logger.warn({ term, err: e?.message }, 'Shopify category lookup failed'); }
  categoryCache.set(term, id);
  return id;
}

/**
 * Showcase pictures for the description, copied into Shopify Files (write_files) so the
 * website never loads pictures from the store's site. A picture Shopify couldn't take
 * in is left out rather than linked to the store.
 */
async function showcaseUrls(shop: string, urls: string[], title: string): Promise<string[]> {
  if (!urls.length) return [];
  try {
    const d: any = await gql(shop, `mutation($files: [FileCreateInput!]!) { fileCreate(files: $files) { files { id } userErrors { message } } }`,
      { files: urls.map((u, i) => ({ originalSource: u, contentType: 'IMAGE', alt: `${title} ${i + 1}` })) });
    const errs = d.fileCreate.userErrors ?? [];
    if (errs.length) logger.warn({ errs }, 'Some Showcase pictures were refused by Shopify Files');
    const ids: string[] = (d.fileCreate.files ?? []).map((f: any) => f.id);
    if (!ids.length) return [];
    let ready = new Map<string, string>();
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 3000));
      const n: any = await gql(shop, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on MediaImage { id fileStatus image { url } } } }`, { ids });
      const nodes = (n.nodes ?? []).filter(Boolean);
      ready = new Map<string, string>(nodes.filter((x: any) => x.fileStatus === 'READY' && x.image?.url).map((x: any) => [x.id, x.image.url]));
      if (nodes.every((x: any) => x.fileStatus === 'READY' || x.fileStatus === 'FAILED')) break;
    }
    return ids.map(id => ready.get(id)).filter(Boolean) as string[];
  } catch (e: any) {
    // No write_files yet: leave the Showcase out (the gallery photos are copied by Shopify anyway).
    logger.warn({ err: e?.message }, 'Showcase pictures could not be copied to Shopify Files — left out');
    return [];
  }
}

// Category entries the store already has (Colour "Black", OS "Android"…), read once per hour.
const CATEGORY_KEYS = ['color-pattern', 'operating-system', 'data-network', 'sim-card-capability', 'cosmetic-condition', 'connectivity-technology',
  'power-source', 'charging-interface-type', 'ingress-protection-ip-rating', 'battery-technology', 'removable-storage-formats-supported'];
let entriesCache: { at: number; shop: string; v: CategoryEntries } | null = null;
async function categoryEntries(shop: string): Promise<CategoryEntries> {
  if (entriesCache && entriesCache.shop === shop && Date.now() - entriesCache.at < 3_600_000) return entriesCache.v;
  const v: CategoryEntries = {};
  for (const key of CATEGORY_KEYS) {
    const type = `shopify--${key}`;
    v[type] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const d: any = await gql(shop, `query($t: String!, $a: String) { metaobjects(type: $t, first: 250, after: $a) { nodes { id displayName } pageInfo { hasNextPage endCursor } } }`, { t: type, a: after });
      v[type].push(...d.metaobjects.nodes.map((n: any) => ({ id: n.id, label: String(n.displayName ?? '').trim() })));
      if (!d.metaobjects.pageInfo.hasNextPage) break;
      after = d.metaobjects.pageInfo.endCursor;
    }
  }
  entriesCache = { at: Date.now(), shop, v };
  return v;
}

/** Shopify's standard values for the product's category ("Color" → Black, Blue, Green…). */
const taxCache = new Map<string, Map<string, { id: string; name: string }[]>>();
async function taxonomyValues(shop: string, categoryGid: string | null) {
  if (!categoryGid) return new Map<string, { id: string; name: string }[]>();
  if (taxCache.has(categoryGid)) return taxCache.get(categoryGid)!;
  const out = new Map<string, { id: string; name: string }[]>();
  const d: any = await gql(shop, `query($id: ID!) { node(id: $id) { ... on TaxonomyCategory { attributes(first: 60) { nodes { ... on TaxonomyChoiceListAttribute { name values(first: 250) { nodes { id name } } } } } } } }`, { id: categoryGid });
  for (const a of d.node?.attributes?.nodes ?? []) if (a?.name) out.set(String(a.name).toLowerCase(), a.values.nodes);
  taxCache.set(categoryGid, out);
  return out;
}
const slugOf = (t: string) => t.toLowerCase().replace(/\+/g, ' plus ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const attrFor: Record<string, string> = { 'color-pattern': 'color', 'connectivity-technology': 'connectivity technology', 'power-source': 'power source',
  'charging-interface-type': 'charging interface type', 'ingress-protection-ip-rating': 'ingress protection (ip) rating' };

/**
 * Shopify category fields (Colour, OS, Network, SIM…), pointing at the store's entries.
 * A missing entry with a Shopify standard value (a new colour like "Green") is created
 * the way Shopify admin creates it. Needs read/write_metaobjects; without them the
 * fields are left empty and the job says so.
 */
async function categoryFields(shop: string, categoryGid: string | null, wants: CategoryWant[], notes: string[]): Promise<MetaInput[]> {
  let entries: CategoryEntries;
  try { entries = await categoryEntries(shop); } catch (e: any) {
    notes.push('Shopify category fields (Colour, OS, Network…) not filled — add read_metaobjects, write_metaobjects to the app and Re-install');
    logger.warn({ err: e?.message }, 'Shopify category entries not readable');
    return [];
  }
  let tax = new Map<string, { id: string; name: string }[]>();
  try { tax = await taxonomyValues(shop, categoryGid); } catch (e: any) { logger.warn({ err: e?.message }, 'Shopify taxonomy values not read'); }
  const out: MetaInput[] = [];
  const missed: string[] = [];
  for (const w of wants) {
    const type = `shopify--${w.key}`;
    const list = (entries[type] ??= []);
    const ids: string[] = [];
    for (const v of w.values) {
      let hit = list.find(e => e.label.toLowerCase() === v.label.toLowerCase());
      if (!hit) {
        const values = tax.get(attrFor[w.key] ?? '') ?? [];
        const std = values.find(t => t.name.toLowerCase() === (v.base ?? v.label).toLowerCase());
        if (std) {
          const fields = w.key === 'color-pattern'
            ? [{ key: 'label', value: v.label }, ...(v.hex ? [{ key: 'color', value: v.hex }] : []), { key: 'color_taxonomy_reference', value: JSON.stringify([std.id]) },
               ...((tax.get('pattern') ?? []).find(t => t.name === 'Solid') ? [{ key: 'pattern_taxonomy_reference', value: (tax.get('pattern') ?? []).find(t => t.name === 'Solid')!.id }] : [])]
            : [{ key: 'label', value: v.label }, { key: 'taxonomy_reference', value: std.id }];
          try {
            const r: any = await gql(shop, `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) { metaobjectUpsert(handle: $h, metaobject: $m) { metaobject { id displayName } userErrors { field message } } }`,
              { h: { type, handle: slugOf(v.label) }, m: { fields } });
            const mo = r.metaobjectUpsert.metaobject;
            if (mo) { hit = { id: mo.id, label: String(mo.displayName ?? v.label) }; list.push(hit); }
            else logger.warn({ type, label: v.label, errs: r.metaobjectUpsert.userErrors }, 'Shopify category entry not created');
          } catch (e: any) { logger.warn({ type, label: v.label, err: e?.message }, 'Shopify category entry not created'); }
        }
        // A shade the store has no entry for and can't create: use its base colour's entry.
        if (!hit && v.base) hit = list.find(e => e.label.toLowerCase() === v.base!.toLowerCase());
      }
      if (hit) ids.push(hit.id); else missed.push(`${w.key} ${v.label}`);
    }
    const uniq = [...new Set(ids)];
    if (uniq.length) out.push({ namespace: 'shopify', key: w.key, type: 'list.metaobject_reference', value: JSON.stringify(uniq) });
  }
  if (missed.length) notes.push(`category values not set: ${missed.slice(0, 6).join(', ')}`);
  return out;
}

/** Every product metafield a listing can fill with certainty (filters, category fields). */
async function listingMetafields(shop: string, i: { category: string | null; categoryGid: string | null; title: string; page: any; spec: Record<string, any> | null; variants: PlannedVariant[]; notes: string[] }) {
  const labelOf: Record<string, string> = Object.fromEntries((builtInTemplate(i.category ?? '') ?? GENERIC).map(f => [f.key, f.label]));
  const rows: [string, string][] = [
    ...cleanSpecs(i.page.specs).flatMap(g => g.rows),
    // ERP specifications only fill what the store page doesn't say (labels from the spec template).
    ...Object.entries(i.spec ?? {}).map(([k, v]) => [labelOf[k] ?? k, String(v ?? '')] as [string, string]),
  ].filter(([k, v]) => k && v);
  const mems = i.variants.map(v => memOf(v.mem));
  return [
    ...specsMetafields({ category: i.category, rows, title: i.title, highlights: i.page.highlights ?? [], mems }),
    ...await categoryFields(shop, i.categoryGid, categoryWants({ category: i.category, rows, title: i.title, colours: [...new Set(i.variants.map(v => v.colour))] }), i.notes),
  ];
}

export async function createListing(jobId: string): Promise<string> {
  const s = await getSettings();
  if (!s.shop || !s.locationId) throw new Error('Store / location not set');
  const [job] = await q(`SELECT j.*, i.name, i.brand FROM shopify_listing_jobs j JOIN price_watch_items i ON i.id=j."itemId" WHERE j.id=$1`, jobId);
  if (!job) throw new Error('Listing request not found');
  if (job.shop !== s.shop) throw new Error('Listing was asked for another store');
  const page = job.page ?? {};
  const brand = job.brand ?? '';
  const fk = job.familyKey ?? familyKey(brand, job.name);
  const ours = await ourProducts(s.shop);

  // Every live ERP product of this model: all colours and RAM/storage variants.
  const all = await q(`
    SELECT p.id, p.model, p.ean, p.brand, p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost, c.name AS category,
           ${sellableStockSql('p')}::int AS stock, COALESCE(g."itemId", i.id) AS "itemId",
           l."variantId" AS "linkedVariant", l."shopifyProductId" AS "linkedProduct"
    FROM products p
    LEFT JOIN product_categories c ON c.id=p."categoryId"
    LEFT JOIN price_watch_group_products g ON g."productId"=p.id
    LEFT JOIN price_watch_items i ON i."productId"=p.id
    LEFT JOIN shopify_links l ON l."productId"=p.id AND l.shop=$2
    WHERE p."isDeleted"=false AND lower(p.brand)=lower($1)
    ORDER BY p.model`, brand, s.shop);
  const family = all.filter(p => familyKey(p.brand, p.model) === fk);
  // Products already on the website in a listing we didn't make stay where they are.
  const erpRows = family.filter(p => !p.linkedProduct || ours.has(p.linkedProduct));
  if (!erpRows.length) throw new Error('No ERP product of this model left to list (all are on the website already)');
  const existingId: string | null = job.shopifyProductId || erpRows.find(p => p.linkedProduct)?.linkedProduct || null;

  // Market Prices reading of the brand's store, used when the store page gave no price for a variant.
  const snaps = await q(`SELECT DISTINCT ON ("itemId") "itemId", status, pincode, price::float AS price, "fetchedAt" FROM price_snapshots
                         WHERE "itemId" = ANY($1::text[]) AND store=$2 ORDER BY "itemId", "fetchedAt" DESC`, [...new Set(erpRows.map(p => p.itemId).filter(Boolean))], job.store);
  const snapOf = new Map<string, any>(snaps.map(r => [r.itemId, r]));
  // Flipkart prices on the listing page itself are read without a delivery pincode, so they may be a
  // seller's who doesn't deliver here (see usableStatus): the Market Prices reading is used instead.
  if (job.store === 'flipkart' && Array.isArray(page.variants)) page.variants = page.variants.map((v: any) => (v?.pincode === SHOWROOM_PIN ? v : { ...v, price: null }));
  const plan = planVariants(erpRows.map(p => {
    const sn = snapOf.get(p.itemId);
    return { id: p.id, model: p.model, ean: p.ean, mrp: p.mrp, cost: p.cost, stock: p.stock,
      marketPrice: sn ? { price: sn.price, status: usableStatus(job.store, sn.status, sn.pincode), ageHours: (Date.now() - new Date(sn.fetchedAt).getTime()) / 3_600_000 } : null,
      existingVariantId: p.linkedProduct && ours.has(p.linkedProduct) ? p.linkedVariant : null };
  }), Array.isArray(page.variants) ? page.variants : [{ colour: '', ram: null, storage: null, price: null, mrp: null, inStock: null, images: page.images ?? [] }], s.maxAgeHours,
    familyName(erpRows[0].model) || page.family || job.name, job.allowed ?? []);
  if (plan.ok === false) {
    const err: any = new Error(`Not created — ${plan.reason}`);
    if (plan.approval) err.approval = plan.approval;   // the admin can accept these prices and create it
    throw err;
  }
  if ((job.allowed ?? []).length) plan.notes.push(`created with prices accepted by ${job.approvedBy ?? 'an admin'} (${(job.allowed as string[]).map(c => c === 'below_cost' ? 'below cost' : c === 'no_price' ? 'no store price, listed at MRP' : 'above MRP').join(', ')})`);
  const variants = plan.variants;

  const title = familyName(erpRows[0].model) || page.family || job.name;
  const category = erpRows[0].category ?? null;
  // Specifications: from whichever product of the model has them (in-stock ones first).
  const specRows = await q(`SELECT key, specs FROM spec_entries WHERE key = ANY($1::text[]) AND specs <> '{}'::jsonb`, [...erpRows].sort((a, b) => b.stock - a.stock).map(p => specKey(p.brand, p.model)));
  const spec = specRows[0] ?? null;
  const multiMem = new Set(variants.map(v => v.mem)).size > 1;
  // The Storage option is shown whenever the RAM/storage is known — even a single one (Itel A300c 3/32GB),
  // so buyers see it on the product page.
  const showMem = multiMem || variants.some(v => v.mem !== 'Standard');
  const options = [
    ...(showMem ? [{ name: 'Storage', values: [...new Set(variants.map(v => v.mem))].map(name => ({ name })) }] : []),
    { name: 'Colour', values: [...new Set(variants.map(v => v.colour))].map(name => ({ name })) },
  ];

  // Photos: each variant shows its own first photo; the rest of every variant's photos follow in the gallery.
  // Every photo the store has for each colour (Flipkart: all of the full-screen gallery), grouped colour by colour
  // in the listing's variant order, the same picture counted once. Store variants left out (no price) give none.
  const variantImages = new Set(variants.map(v => v.image).filter(Boolean) as string[]);
  const priced = (page.variants ?? []).filter((v: any) => v.price > 0);
  const photosOf = (img: string | null) => (img ? priced.find((p: any) => p.images?.[0] === img)?.images ?? [img] : []) as string[];
  const allPhotos = cleanImages([...variants.flatMap(v => photosOf(v.image)), ...priced.flatMap((p: any) => p.images ?? [])], 200);
  const gallery = allPhotos.filter(u => !variantImages.has(u));
  const showcase = await showcaseUrls(s.shop, page.showcase ?? [], title);

  // Never a second listing with the same address: a product we didn't create there is left alone.
  const handle = handleOf(title);
  let targetId = existingId;
  if (!targetId) {
    const h: any = await gql(s.shop, `query($h: String!) { productByIdentifier(identifier: { handle: $h }) { id tags } }`, { h: handle });
    const found = h.productByIdentifier;
    if (found && !ours.has(found.id) && !(found.tags ?? []).includes('erp-created'))
      throw new Error(`The website already has a product at /products/${handle} — link these colours to it with Choose…`);
    targetId = found?.id ?? null;
  }

  // The same file object goes in the product's files and on its variant, as Shopify's example does.
  const categoryGid = (await categoryId(s.shop, category)) ?? null;
  const fileFor = new Map<string, any>([...new Set([...allPhotos, ...variantImages])].map((u, i) => [u, { originalSource: u, contentType: 'IMAGE', alt: `${title} ${i + 1}` }]));
  const input: any = {
    title, handle, vendor: brand, productType: category ?? undefined,
    category: categoryGid ?? undefined,
    descriptionHtml: listingDescription({
      highlights: page.highlights ?? [], storeSpecs: cleanSpecs(page.specs), erpSpecs: spec?.specs ?? null,
      labels: Object.fromEntries((builtInTemplate(category ?? '') ?? GENERIC).map(f => [f.key, f.label])),
      fallback: page.description ?? '', manyVariants: multiMem, manyColours: new Set(variants.map(v => v.colour)).size > 1,
    }) +
      showcaseHtml(showcase, title),
    status: 'ACTIVE',
    seo: { title: title.slice(0, 70), description: seoDescription(title, page.highlights ?? []) },
    metafields: await listingMetafields(s.shop, { category, categoryGid, title, page, spec: spec?.specs ?? null, variants, notes: plan.notes }),
    tags: [...tagsFor(brand, category, title, variants), 'erp-created'],
    productOptions: options,
    // Shopify needs every variant's photo in the product's files too (it is stored once).
    files: [...fileFor.values()],
    variants: variants.map(v => ({
      ...(v.existingVariantId ? { id: v.existingVariantId } : {}),
      optionValues: [...(showMem ? [{ optionName: 'Storage', name: v.mem }] : []), { optionName: 'Colour', name: v.colour }],
      price: v.price.toFixed(2),
      compareAtPrice: v.compareAt ? v.compareAt.toFixed(2) : null,
      ...(v.sku ? { sku: v.sku } : {}),
      ...(v.barcode ? { barcodes: [{ value: v.barcode }] } : {}),
      ...(v.image ? { file: fileFor.get(v.image) } : {}),
      // Google Shopping (the store's feed app): every phone here is sold new.
      metafields: [{ namespace: 'mm-google-shopping', key: 'condition', type: 'single_line_text_field', value: 'new' }],
      inventoryPolicy: 'DENY',
      inventoryItem: { tracked: true },
      inventoryQuantities: [{ locationId: s.locationId, name: 'available', quantity: v.qty }],
    })),
  };
  if (targetId) input.redirectNewHandle = true;
  const setProduct = (inp: any) => gql(s.shop, `mutation($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product { id handle variants(first: 250) { nodes { id sku inventoryItem { id } selectedOptions { name value } } } }
      userErrors { field message code }
    } }`, { input: inp, identifier: targetId ? { id: targetId } : null });
  let d: any = await setProduct(input);
  let errs = d.productSet.userErrors as any[];
  // A metafield Shopify won't take (e.g. a category field this category doesn't have) never stops the listing:
  // try once more without the metafields it named, and say so on the job.
  if (errs.length && errs.every(e => (e.field ?? []).includes('metafields'))) {
    const bad = new Set(errs.map(e => Number((e.field ?? [])[(e.field ?? []).indexOf('metafields') + 1])).filter(n => Number.isInteger(n)));
    plan.notes.push(`metafields left out: ${errs.map(e => e.message).join('; ').slice(0, 160)}`);
    input.metafields = bad.size ? input.metafields.filter((_: any, i: number) => !bad.has(i)) : input.metafields.filter((m: any) => m.namespace !== 'shopify');
    d = await setProduct(input);
    errs = d.productSet.userErrors as any[];
  }
  if (errs.length) throw new Error('Shopify refused the listing: ' + errs.map(e => e.message).join('; '));
  const product = d.productSet.product;
  await x(`UPDATE shopify_listing_jobs SET "shopifyProductId"=$2, "updatedAt"=now() WHERE id=$1`, jobId, product.id);

  // Visible on every sales channel the store uses (Online Store, POS, Google…), like the existing products.
  const pubs = await publications(s.shop);
  if (pubs.length) {
    const pd: any = await gql(s.shop, `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
      { id: product.id, input: pubs.map(publicationId => ({ publicationId })) });
    const pe = pd.publishablePublish.userErrors as any[];
    if (pe.length) logger.warn({ product: product.id, pe }, 'Shopify listing created but not published everywhere');
  }

  // Link every ERP product to its variant so the sync keeps stock and price right from now on.
  const keyOf = (opts: { name: string; value: string }[]) => opts.map(o => `${o.name}=${o.value}`.toLowerCase()).sort().join('|');
  const byKey = new Map<string, any>(product.variants.nodes.map((v: any) => [keyOf(v.selectedOptions), v]));
  let linked = 0;
  for (const v of variants) {
    if (!v.erpId) continue;
    const sv = byKey.get(keyOf([...(showMem ? [{ name: 'Storage', value: v.mem }] : []), { name: 'Colour', value: v.colour }]));
    if (!sv) continue;
    await x(`DELETE FROM shopify_links WHERE "productId"=$1 AND shop=$2`, v.erpId, s.shop);
    linked += await x(`INSERT INTO shopify_links ("productId", shop, "variantId", "inventoryItemId", "shopifyProductId", "variantName", "linkedBy", "linkedAt")
                       VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT DO NOTHING`,
      v.erpId, s.shop, sv.id, sv.inventoryItem.id, product.id, `${title} - ${showMem ? v.mem + ' / ' : ''}${v.colour}`, job.requestedBy);
  }
  const inStockVariants = variants.filter(v => v.qty > 0).length;
  await x(`UPDATE shopify_listing_jobs SET status='done', error=$2, "updatedAt"=now() WHERE id=$1`, jobId, plan.notes.length ? plan.notes.slice(0, 5).join(' · ').slice(0, 480) : null);
  await x(`INSERT INTO shopify_sync_log ("runId", kind, "productId", "variantId", name, "oldValue", "newValue", status, reason, dry)
           VALUES ($1,'listing',$2,$3,$4,'',$5,'applied',$6,false)`,
    crypto.randomUUID(), erpRows[0].id, product.id, title, `${variants.length} variants · ${inStockVariants} in stock`,
    `${targetId ? 'listing rebuilt' : 'new listing'} from ${job.store} · ${gallery.length + variantImages.size} photos · ${showcase.length} showcase · ${linked} linked`);
  forgetVariantCache(); // the Link page shows the new product on its next load
  return product.id;
}
