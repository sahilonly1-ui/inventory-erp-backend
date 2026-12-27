/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Shopify is faked at fetch(). It wipes the products and Shopify tables of THAT database — never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/shopify/listing.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.PRICE_WATCH_AMAZON = 'on'; process.env.NODE_ENV = 'production'; process.env.SHOPIFY_API_SECRET = 'test-secret-0123456789'; process.env.SHOPIFY_API_KEY = 'k';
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
let handleOwner: { id: string; tags: string[] } | null = null;
(globalThis as any).fetch = async (_url: string, init: any) => {
  const body = JSON.parse(init.body); calls.push(body);
  const qy: string = body.query;
  const json = (d: any) => ({ ok: true, status: 200, json: async () => ({ data: d }) });
  if (qy.includes('productByIdentifier')) return json({ productByIdentifier: handleOwner });
  if (qy.includes('taxonomy')) return json({ taxonomy: { categories: { nodes: [{ id: 'gid://shopify/TaxonomyCategory/el-4-8-5-2', fullName: 'Electronics > Communications > Telephony > Mobile & Smart Phones > Smart Phones' }] } } });
  if (qy.includes('fileCreate')) return json({ fileCreate: { files: body.variables.files.map((_: any, i: number) => ({ id: `gid://shopify/MediaImage/${i}` })), userErrors: [] } });
  if (qy.includes('nodes(ids')) return json({ nodes: body.variables.ids.map((id: string) => ({ id, fileStatus: 'READY', image: { url: `https://cdn.shopify.com/${id.split('/').pop()}.jpg` } })) });
  if (qy.includes('productSet')) {
    const v = body.variables.input.variants;
    return json({ productSet: { userErrors: [], product: { id: 'gid://shopify/Product/777', handle: 'h', variants: { nodes: v.map((x: any, i: number) => ({ id: x.id ?? `gid://shopify/ProductVariant/77${i}`, sku: x.sku ?? null, inventoryItem: { id: `gid://shopify/InventoryItem/77${i}` }, selectedOptions: x.optionValues.map((o: any) => ({ name: o.optionName, value: o.name })) })) } } } });
  }
  if (qy.includes('publications(first: 20)')) return json({ publications: { nodes: [{ id: 'gid://shopify/Publication/1' }, { id: 'gid://shopify/Publication/2' }] } });
  if (qy.includes('publishablePublish')) return json({ publishablePublish: { userErrors: [] } });
  if (qy.includes('productVariants(first: 100')) return json({ productVariants: { pageInfo: { hasNextPage: false }, nodes: [] } });
  throw new Error('unexpected ' + qy.slice(0, 80));
};
let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : `\n        expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`}`); };
const pv = (colour: string, ram: number, storage: number, price: number | null) => ({ url: `https://www.flipkart.com/x-${colour}-${storage}`, colour, ram, storage, price, mrp: null, inStock: true, images: [`https://rukminim2.flixcart.com/image/832/832/xif0q/${colour}-${ram}-${storage}-1.jpeg`, `https://rukminim2.flixcart.com/image/832/832/xif0q/${colour}-${ram}-${storage}-2.jpeg`] });
const PAGE = {
  ok: true, title: 'Ai+ Nova 2 5G (Black, 64 GB)', family: 'Ai+ Nova 2 5G', highlights: ['6000 mAh Battery'],
  showcase: ['https://rukminim2.flixcart.com/image/1620/910/cms-rpd-img/a_5G.jpg'],
  specs: [{ group: 'Display Features', rows: [['Display Size', '17.13 cm (6.745 inch)']] }],
  variants: [pv('Black', 4, 64, 13999), pv('Blue', 4, 64, 13999), pv('Black', 6, 128, 14999), pv('Blue', 6, 128, 14999), pv('Pink', 6, 128, null)],
};

(async () => {
  const db = (s: string, ...p: any[]) => pool.query(s, p);
  for (const t of ['shopify_listing_jobs', 'shopify_sync_log', 'shopify_price_holds', 'shopify_links', 'shopify_price_rules', 'shopify_settings', 'shopify_auth', 'price_snapshots', 'price_watch_links', 'price_watch_group_products', 'price_watch_items', 'spec_entries', 'imei_inventory', 'stock_levels', 'products', 'product_categories', 'warehouses']) await db(`DELETE FROM ${t}`);
  const { seal } = require(B + '/src/modules/shopify/client.ts');
  const sync = require(B + '/src/modules/shopify/sync.service.ts');
  const L = require(B + '/src/modules/shopify/listing.service.ts');
  await db(`INSERT INTO warehouses (id, code, name) VALUES ('w1','W1','Main')`);
  await db(`INSERT INTO product_categories (id, name) VALUES ('c1','Smartphone')`).catch((e: any) => console.log('cat', e.message));
  await db(`INSERT INTO shopify_auth (shop,"accessToken",scope) VALUES ('t.myshopify.com',$1,'')`, seal('tok'));
  await sync.saveSettings({ shop: 't.myshopify.com' }); await sync.saveSettings({ locationId: 'gid://shopify/Location/1' });
  const prod = (id: string, model: string, ean: string, mrp = 17999, cost = 13000, brand = 'Ai+') => db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice", "categoryId") VALUES ($1,$2,$1,$3,$4,$6,$5,'c1')`, id, ean, model, brand, mrp, cost);
  await prod('blue', 'Ai+ Nova 2 5G 6/128GB (Blue)', '8906202670732');
  await prod('black', 'Ai+ Nova 2 5G 6/128GB (Black)', '123');
  await prod('black64', 'Ai+ Nova 2 5G 4/64GB (Black)', '9', 15999, 11000);
  await prod('solo', 'Ai+ Pulse 2 4/64GB (Green)', '1', 12999, 9000);
  await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ('blue','w1',1),('black','w1',3),('black64','w1',0),('solo','w1',2)`);
  await db(`INSERT INTO price_watch_items (id,"productId",name,brand,"groupKey") VALUES ('nova',NULL,'Ai+ Nova 2 5G 6/128GB','Ai+','g1'),('nova64',NULL,'Ai+ Nova 2 5G 4/64GB','Ai+','g3'),('pulse',NULL,'Ai+ Pulse 2 4/64GB','Ai+','g2')`);
  await db(`INSERT INTO price_watch_group_products ("productId","itemId") VALUES ('blue','nova'),('black','nova'),('black64','nova64'),('solo','pulse')`);
  await db(`INSERT INTO price_watch_links ("itemId",store,url) VALUES ('nova','flipkart','https://www.flipkart.com/ai-nova/p/itm1')`);
  await db(`INSERT INTO spec_entries (key,title,specs) VALUES ('ai+ nova 2 5g 6/128gb','Ai+ Nova 2 5G 6/128GB','{"Display":"6.7 inch"}')`);

  console.log('\nRequesting:\n');
  let r = await L.requestListings(['solo'], null);
  check('model with no store page on Market Prices → refused with reason', [r.queued, /no store page/.test(r.problems[0]?.reason)], [0, true]);
  await sync.setRule('Ai+', 'flipkart', null);
  r = await L.requestListings(['blue', 'black', 'black64', 'solo'], null);
  check('all variants of one model make ONE job; model without a Flipkart page refused', [r.queued, r.problems.map((p: any) => p.name)], [1, ['Ai+ Pulse 2']]);
  check('scraper started', dispatched, 1);
  r = await L.requestListings(['black64'], null);
  check('another variant of the same model while it runs does not duplicate', [r.queued, /already/.test(r.problems[0]?.reason)], [0, true]);

  console.log('\nScraper reads every variant, ERP builds the listing:\n');
  const jobs = await L.botJobs(5);
  check('scraper gets the Flipkart page', [jobs.length, jobs[0].store, jobs[0].url], [1, 'flipkart', 'https://www.flipkart.com/ai-nova/p/itm1']);
  check('job is leased (not handed out twice)', (await L.botJobs(5)).length, 0);
  const res = await L.botResult(jobs[0].id, PAGE);
  check('listing created', [res.status, res.productId], ['done', 'gid://shopify/Product/777']);
  const set = calls.find(c => c.query.includes('productSet'));
  const inp = set.variables.input;
  check('title is the model, ACTIVE, handle from it', [inp.title, inp.status, inp.handle], ['Ai+ Nova 2 5G', 'ACTIVE', 'ai-plus-nova-2-5g']);
  check('Shopify category set from ERP category', inp.category, 'gid://shopify/TaxonomyCategory/el-4-8-5-2');
  check('real tags (no internal ids)', inp.tags, ['Ai+', 'Smartphone', 'Ai+ Nova 2 5G', '5G', '4 GB RAM', '64 GB', 'Black', 'Blue', '6 GB RAM', '128 GB', 'erp-created']);
  check('options: Storage and Colour', inp.productOptions.map((o: any) => [o.name, o.values.map((v: any) => v.name)]), [['Storage', ['4 GB RAM + 64 GB', '6 GB RAM + 128 GB']], ['Colour', ['Black', 'Blue']]]);
  const vs = inp.variants.map((v: any) => [v.optionValues.map((o: any) => o.name).join(' / '), v.price, v.compareAtPrice, v.inventoryQuantities[0].quantity]);
  check('every store variant listed; ERP ones carry stock; MRP from Product Master for every colour; others 0 stock', vs, [
    ['4 GB RAM + 64 GB / Black', '13999.00', '15999.00', 0], ['4 GB RAM + 64 GB / Blue', '13999.00', '15999.00', 0], ['6 GB RAM + 128 GB / Black', '14999.00', '17999.00', 3], ['6 GB RAM + 128 GB / Blue', '14999.00', '17999.00', 1]]);
  check('each variant gets its own photo', inp.variants.map((v: any) => v.file?.originalSource.split('/').pop()), ['Black-4-64-1.jpeg', 'Blue-4-64-1.jpeg', 'Black-6-128-1.jpeg', 'Blue-6-128-1.jpeg']);
  check('every variant photo is also in the product files (Shopify requires it), none twice', [inp.files.length, new Set(inp.files.map((f: any) => f.originalSource)).size, inp.variants.every((v: any) => inp.files.some((f: any) => f.originalSource === v.file.originalSource))], [8, 8, true]);
  check('Showcase pictures copied to Shopify and in the description', />Showcase<\/h3><div[^>]*><img src="https:\/\/cdn\.shopify\.com\/0\.jpg"/.test(inp.descriptionHtml), true);
  check('description: store Key Features and store Specifications (not the ERP sheet)', [/Key Features/.test(inp.descriptionHtml), /6000 mAh/.test(inp.descriptionHtml), /Display Features/.test(inp.descriptionHtml), /6\.7 inch/.test(inp.descriptionHtml)], [true, true, true, false]);
  check('published to every sales channel', calls.find(c => c.query.includes('publishablePublish')).variables.input.length, 2);
  const links = (await db(`SELECT "productId", "variantName" FROM shopify_links ORDER BY "productId"`)).rows;
  check('every ERP product of the model linked', links.map((l: any) => [l.productId, l.variantName]), [['black', 'Ai+ Nova 2 5G - 6 GB RAM + 128 GB / Black'], ['black64', 'Ai+ Nova 2 5G - 4 GB RAM + 64 GB / Black'], ['blue', 'Ai+ Nova 2 5G - 6 GB RAM + 128 GB / Blue']]);
  check('note about the variant without a price', /Pink/.test((await L.listJobs())[0].error || ''), true);

  console.log('\nAnother model mixed into the page:\n');
  calls.length = 0;
  await L.requestListings(['blue'], null);
  const jm = await L.botJobs(5);
  const mixed = { ...PAGE, family: 'Ai+ Nova 2 5G', variants: [...PAGE.variants.map((v: any) => ({ ...v, family: 'Ai+ Nova 2 5G' })), { ...pv('Thermo Orange', 6, 128, 24999), family: 'Infinix HOT 70 Pro 5G' }] };
  await L.botResult(jm[0].id, mixed);
  const setM = calls.find(c => c.query.includes('productSet'));
  check('variants of another model never reach the listing', setM.variables.input.variants.some((v: any) => /Thermo/.test(JSON.stringify(v.optionValues))), false);
  check('… and its price is not used', setM.variables.input.variants.some((v: any) => v.price === '24999.00'), false);

  console.log('\nRebuild & safety:\n');
  calls.length = 0;
  r = await L.requestListings(['blue'], null);
  check('rebuilding our own listing is allowed', r.queued, 1);
  const jr = await L.botJobs(5);
  await L.botResult(jr[0].id, PAGE);
  const set2 = calls.find(c => c.query.includes('productSet'));
  check('rebuild updates the same product and keeps variant ids', [set2.variables.identifier, set2.variables.input.variants.filter((v: any) => v.id).length], [{ id: 'gid://shopify/Product/777' }, 3]);

  await db(`UPDATE shopify_listing_jobs SET status='failed'`); await db(`UPDATE products SET "sellingPrice"=14000 WHERE id='blue'`);
  calls.length = 0;
  await L.retryJob((await L.listJobs())[0].id);
  const j2 = await L.botJobs(5);
  const res2 = await L.botResult(j2[0].id, PAGE);
  check('store price above an ERP MRP → nothing created', [res2.status, /above MRP/.test(res2.error), calls.some(c => c.query.includes('productSet'))], ['failed', true, false]);
  const shown = (await L.listJobs())[0];
  check('the warning is kept for the admin to accept', [shown.approval?.codes, shown.approval?.items.length], [['above_mrp'], 1]);
  let refused = '';
  try { await L.approveJob(j2[0].id, [], 'u1'); } catch (e: any) { refused = e.message; }
  check('approving without accepting the warning is refused', /Accept every warning/.test(refused), true);
  const res2b = await L.approveJob(j2[0].id, ['above_mrp'], 'u1');
  const setA = calls.find(c => c.query.includes('productSet'));
  check('accepted → listing created at the store price', [res2b.status, setA?.variables.input.variants.some((v: any) => v.price === '14999.00')], ['done', true]);
  check('the job notes who accepted it', /accepted by u1/.test((await L.listJobs())[0].error || ''), true);
  let again = '';
  try { await L.approveJob(j2[0].id, ['above_mrp'], 'u1'); } catch (e: any) { again = e.message; }
  check('nothing to approve twice', /Nothing to approve/.test(again), true);
  // A second warning after the first was accepted (an older row: first below/above, then "no store price"):
  // accepting it keeps the first acceptance too.
  await db(`UPDATE shopify_listing_jobs SET status='failed', approval=$2::jsonb WHERE id=$1`, j2[0].id, JSON.stringify({ codes: ['no_price'], items: ['x'] }));
  await L.approveJob(j2[0].id, ['no_price'], 'u1');
  check('a later warning adds to what was accepted', ((await db(`SELECT "allowed" FROM shopify_listing_jobs WHERE id=$1`, j2[0].id)).rows[0]?.allowed ?? []).sort(), ['above_mrp', 'no_price']);
  await db(`UPDATE shopify_listing_jobs SET status='failed'`);
  await db(`UPDATE products SET "sellingPrice"=17999 WHERE id='blue'`);
  await L.retryJob(j2[0].id);
  check('Try again forgets the accepted prices', (await db(`SELECT "allowed" FROM shopify_listing_jobs WHERE id=$1`, j2[0].id)).rows[0]?.allowed ?? [], []);
  const j3 = await L.botJobs(5);
  const res3 = await L.botResult(j3[0].id, { ok: true, variants: [{ colour: 'Blue', ram: 6, storage: 128, price: 14999, images: [] }] });
  check('no photos and no other store page → not created, says why', [res3.status, /no product photos found on the page — no other store page/.test((await L.listJobs())[0].error)], ['failed', true]);
  await L.retryJob(j3[0].id);
  const j4 = await L.botJobs(5);
  check('blocked page → tried again later', (await L.botResult(j4[0].id, { ok: false, error: 'blocked' })).status, 'queued');

  console.log('\nOne store page gives no listing → the next store\'s page is used:\n');
  await db(`INSERT INTO price_watch_links ("itemId",store,url) VALUES ('nova','amazon','https://www.amazon.in/dp/NOVA'),('nova64','reliance','https://www.reliancedigital.in/product/nova-64'),('nova','croma','https://www.croma.com/nova/p/1')`);
  await db(`UPDATE price_watch_links SET "notListed"=true WHERE store='croma'`);
  const j6 = await L.botJobs(5);   // the blocked Flipkart page again
  check('blocked a second time → moves to Amazon', [(await L.botResult(j6[0].id, { ok: false, error: 'store page blocked (captcha)' })).status, (await L.botJobs(5))[0]?.store], ['queued', 'amazon']);
  const j7 = (await db(`SELECT id FROM shopify_listing_jobs`)).rows;
  check('Amazon without photos → moves to Reliance (the 4/64 page of the same model)', [(await L.botResult(j7[0].id, { ok: true, variants: [{ colour: 'Blue', images: [] }] })).status, (await L.botJobs(5))[0]?.url], ['queued', 'https://www.reliancedigital.in/product/nova-64']);
  const lj = (await L.listJobs())[0];
  check('the row shows which pages failed and why', /Flipkart: store page blocked .*Amazon: no product photos/.test(lj.history), true);
  calls.length = 0;
  const res8 = await L.botResult(j7[0].id, { ...PAGE, variants: PAGE.variants.slice(0, 4) });
  check('Reliance page gives the listing', [res8.status, res8.error ?? null], ['done', null]);
  await db(`UPDATE shopify_listing_jobs SET status='failed', store='flipkart', url='https://www.flipkart.com/ai-nova/p/itm1'`);
  await L.retryJob(j7[0].id);
  check('Try again starts from the first page again', (await db(`SELECT tried, history FROM shopify_listing_jobs`)).rows[0], { tried: [], history: null });
  for (const st of ['flipkart', 'amazon', 'reliance']) {
    const jj = await L.botJobs(5);
    await L.botResult(jj[0].id, { ok: true, variants: [{ colour: 'Blue', images: [] }] });
  }
  const last = (await L.listJobs())[0];
  check('every page tried (croma not listed is skipped) → failed with each reason', [last.status, /no store page gave a listing — Flipkart: no product photos.*Amazon: no product photos.*Reliance Digital: no product photos/.test(last.error)], ['failed', true]);
  await db(`UPDATE shopify_listing_jobs SET tried='{}', history=NULL, error='no product photos found on the page', store='flipkart', url='https://www.flipkart.com/ai-nova/p/itm1'`);
  check('an older row that failed on one page is moved to the next store by itself', (await L.botJobs(5))[0]?.store, 'amazon');
  await db(`DELETE FROM price_watch_links WHERE store <> 'flipkart'`);

  // A product we did NOT create already sits at the same address: never overwritten.
  await db(`DELETE FROM shopify_links`); await db(`DELETE FROM shopify_listing_jobs`);
  handleOwner = { id: 'gid://shopify/Product/9', tags: [] };
  r = await L.requestListings(['blue'], null);
  const j5 = await L.botJobs(5);
  calls.length = 0;
  const res5 = await L.botResult(j5[0].id, PAGE);
  check('existing website product with the same name is left alone', [res5.status, /already has a product/.test(res5.error), calls.some(c => c.query.includes('productSet'))], ['failed', true, false]);

  console.log(failures ? `\n${failures} FAILED\n` : '\nAll passed\n');
  await pool.end(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
