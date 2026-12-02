/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Shopify is faked at fetch(). It wipes the products and Shopify tables of THAT database — never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/shopify/listing.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production'; process.env.SHOPIFY_API_SECRET = 'test-secret-0123456789'; process.env.SHOPIFY_API_KEY = 'k';
const B = require('path').join(__dirname, '..', '..');
const { Pool } = require(B + '/node_modules/pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
const prismaPath = require.resolve(B + '/src/config/prisma.ts');
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: { $queryRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rows, $executeRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rowCount }, inTransaction: () => false, inOneTransaction: (f: any) => f() } } as any;
// Market Prices / specs modules pull in things this test doesn't need: stub the two functions used.
const pwPath = require.resolve(B + '/src/modules/pricewatch/pricewatch.service.ts');
let dispatched = 0;
require.cache[pwPath] = { id: pwPath, filename: pwPath, loaded: true, exports: { dispatchScraper: async () => { dispatched++; return true; } } } as any;

const calls: any[] = [];
let existingTagged: string | null = null;
(globalThis as any).fetch = async (_url: string, init: any) => {
  const body = JSON.parse(init.body); calls.push(body);
  const qy: string = body.query;
  const json = (d: any) => ({ ok: true, status: 200, json: async () => ({ data: d }) });
  if (qy.includes('products(first: 1, query: $q)')) return json({ products: { nodes: existingTagged ? [{ id: existingTagged }] : [] } });
  if (qy.includes('productSet')) {
    const v = body.variables.input.variants;
    return json({ productSet: { userErrors: [], product: { id: 'gid://shopify/Product/777', handle: 'h', variants: { nodes: v.map((x: any, i: number) => ({ id: `gid://shopify/ProductVariant/77${i}`, sku: x.sku, inventoryItem: { id: `gid://shopify/InventoryItem/77${i}` } })) } } } });
  }
  if (qy.includes('publications(first: 20)')) return json({ publications: { nodes: [{ id: 'gid://shopify/Publication/1' }, { id: 'gid://shopify/Publication/2' }] } });
  if (qy.includes('publishablePublish')) return json({ publishablePublish: { userErrors: [] } });
  if (qy.includes('productVariants(first: 100')) return json({ productVariants: { pageInfo: { hasNextPage: false }, nodes: [] } });
  throw new Error('unexpected ' + qy.slice(0, 80));
};
let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : `\n        expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`}`); };

(async () => {
  const db = (s: string, ...p: any[]) => pool.query(s, p);
  for (const t of ['shopify_listing_jobs', 'shopify_sync_log', 'shopify_price_holds', 'shopify_links', 'shopify_price_rules', 'shopify_settings', 'shopify_auth', 'price_snapshots', 'price_watch_links', 'price_watch_group_products', 'price_watch_items', 'spec_entries', 'imei_inventory', 'stock_levels', 'products', 'warehouses']) await db(`DELETE FROM ${t}`);
  const { seal } = require(B + '/src/modules/shopify/client.ts');
  const sync = require(B + '/src/modules/shopify/sync.service.ts');
  const L = require(B + '/src/modules/shopify/listing.service.ts');
  await db(`INSERT INTO warehouses (id, code, name) VALUES ('w1','W1','Main')`);
  await db(`INSERT INTO shopify_auth (shop,"accessToken",scope) VALUES ('t.myshopify.com',$1,'')`, seal('tok'));
  await sync.saveSettings({ shop: 't.myshopify.com' }); await sync.saveSettings({ locationId: 'gid://shopify/Location/1' });
  const prod = (id: string, model: string, ean: string, mrp = 17999, cost = 13000, brand = 'Ai+') => db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ($1,$2,$1,$3,$4,$6,$5)`, id, ean, model, brand, mrp, cost);
  await prod('blue', 'Ai+ Nova 2 5G 6/128GB (Blue)', '8906202670732');
  await prod('black', 'Ai+ Nova 2 5G 6/128GB (Black)', '123');
  await prod('solo', 'Ai+ Pulse 2 4/64GB (Green)', '1', 12999, 9000);
  await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ('blue','w1',1),('black','w1',3),('solo','w1',2)`);
  await db(`INSERT INTO price_watch_items (id,"productId",name,brand,"groupKey") VALUES ('nova',NULL,'Ai+ Nova 2 5G 6/128GB','Ai+','g1'),('pulse',NULL,'Ai+ Pulse 2 4/64GB','Ai+','g2')`);
  await db(`INSERT INTO price_watch_group_products ("productId","itemId") VALUES ('blue','nova'),('black','nova'),('solo','pulse')`);
  await db(`INSERT INTO price_watch_links ("itemId",store,url) VALUES ('nova','flipkart','https://www.flipkart.com/ai-nova/p/itm1')`);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"fetchedAt") VALUES ('nova','flipkart','ok',14999, now() - interval '2 hours')`);
  await db(`INSERT INTO spec_entries (key,title,specs) VALUES ('ai+ nova 2 5g 6/128gb','Ai+ Nova 2 5G 6/128GB','{"Display":"6.7 inch"}')`);

  console.log('\nRequesting:\n');
  let r = await L.requestListings(['blue'], null);
  check('no price rule → refused with reason', [r.queued, /no price rule/.test(r.problems[0]?.reason)], [0, true]);
  await sync.setRule('Ai+', 'flipkart', null);
  r = await L.requestListings(['blue', 'black', 'solo'], null);
  check('two colours make one job; product without a Flipkart page refused', [r.queued, r.problems.map((p: any) => p.name)], [1, ['Ai+ Pulse 2 4/64GB (Green)']]);
  check('scraper started', dispatched, 1);
  r = await L.requestListings(['blue'], null);
  check('asking again while it runs does not duplicate', [r.queued, /already/.test(r.problems[0]?.reason)], [0, true]);

  console.log('\nScraper reads the page:\n');
  const jobs = await L.botJobs(5);
  check('scraper gets the Flipkart page', [jobs.length, jobs[0].store, jobs[0].url, jobs[0].name], [1, 'flipkart', 'https://www.flipkart.com/ai-nova/p/itm1', 'Ai+ Nova 2 5G 6/128GB']);
  check('job is leased (not handed out twice)', (await L.botJobs(5)).length, 0);
  const res = await L.botResult(jobs[0].id, { ok: true, title: 'Ai+ Nova 2', images: ['https://img/1.jpeg', 'https://img/2.jpeg', 'http://bad/x.jpg'], highlights: ['6 GB RAM'] });
  check('listing created', [res.status, res.productId], ['done', 'gid://shopify/Product/777']);
  const set = calls.find(c => c.query.includes('productSet'));
  const inp = set.variables.input;
  check('title = model + variant, ACTIVE, tagged', [inp.title, inp.status, inp.tags[0]], ['Ai+ Nova 2 5G 6/128GB', 'ACTIVE', 'erp:nova']);
  check('colours as options', inp.productOptions[0].values.map((v: any) => v.name).sort(), ['Black', 'Blue']);
  check('same price for every colour, MRP as compare-at', inp.variants.map((v: any) => [v.price, v.compareAtPrice]), [['14999.00', '17999.00'], ['14999.00', '17999.00']]);
  check('stock per colour from ERP', inp.variants.map((v: any) => [v.sku, v.inventoryQuantities[0].quantity]), [['Ai+ Nova 2 5G 6/128GB (Black)', 3], ['Ai+ Nova 2 5G 6/128GB (Blue)', 1]]);
  check('valid EAN sent, invalid one left out', inp.variants.map((v: any) => v.barcodes?.[0]?.value ?? null), [null, '8906202670732']);
  check('only https photos', inp.files.map((f: any) => f.originalSource), ['https://img/1.jpeg', 'https://img/2.jpeg']);
  check('description has highlights and ERP specs', /6 GB RAM/.test(inp.descriptionHtml) && /6\.7 inch/.test(inp.descriptionHtml), true);
  check('published to every sales channel', calls.find(c => c.query.includes('publishablePublish')).variables.input.length, 2);
  const links = (await db(`SELECT "productId", "variantId" FROM shopify_links ORDER BY "productId"`)).rows;
  check('both colours linked for the sync', links.map((l: any) => l.productId), ['black', 'blue']);

  console.log('\nSafety:\n');
  await db(`DELETE FROM shopify_links`); await db(`UPDATE shopify_listing_jobs SET status='failed'`);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"fetchedAt") VALUES ('nova','flipkart','ok',18999, now())`);
  calls.length = 0;
  r = await L.requestListings(['blue'], null);
  const j2 = await L.botJobs(5);
  const res2 = await L.botResult(j2[0].id, { ok: true, images: ['https://img/1.jpeg'] });
  check('price above MRP → not created', [res2.status, /above MRP/.test(res2.error), calls.some(c => c.query.includes('productSet'))], ['failed', true, false]);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"fetchedAt") VALUES ('nova','flipkart','ok',14999, now())`);
  await L.retryJob(j2[0].id);
  const j3 = await L.botJobs(5);
  const res3 = await L.botResult(j3[0].id, { ok: true, images: [] });
  check('no photos → not created', [res3.status, (await L.listJobs())[0].error], ['failed', 'no product photos found on the page']);
  await L.retryJob(j3[0].id);
  const j4 = await L.botJobs(5);
  const res4 = await L.botResult(j4[0].id, { ok: false, error: 'blocked' });
  check('blocked page → tried again later', res4.status, 'queued');
  existingTagged = 'gid://shopify/Product/555';
  const j5 = await L.botJobs(5);
  calls.length = 0;
  await L.botResult(j5[0].id, { ok: true, images: ['https://img/1.jpeg'] });
  check('a product already carrying our tag is updated, not duplicated', calls.find(c => c.query.includes('productSet')).variables.identifier, { id: 'gid://shopify/Product/555' });

  console.log(failures ? `\n${failures} FAILED\n` : '\nAll passed\n');
  await pool.end(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
