/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Shopify is faked at fetch(). It wipes the products and Shopify tables of THAT database — never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/shopify/sync.integration.ts
 */
// Integration test: real Postgres + the real sync service, Shopify faked at fetch().
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production'; process.env.SHOPIFY_API_SECRET = 'test-secret-0123456789'; process.env.SHOPIFY_API_KEY = 'k';
const B = require('path').join(__dirname, '..', '..');
const { Pool } = require(B + '/node_modules/pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
// Replace the Prisma client with pg for raw SQL (Prisma engines can't be downloaded here).
const prismaPath = require.resolve(B + '/src/config/prisma.ts');
const shim = { $queryRawUnsafe: async (sql: string, ...p: any[]) => (await pool.query(sql, p)).rows, $executeRawUnsafe: async (sql: string, ...p: any[]) => (await pool.query(sql, p)).rowCount };
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: shim, inTransaction: () => false, inOneTransaction: (f: any) => f(), outsideTransaction: (f: any) => f() } } as any;

const calls: { query: string; variables: any }[] = [];
let shop: any = {};
(globalThis as any).fetch = async (url: string, init: any) => {
  const body = JSON.parse(init.body);
  calls.push(body);
  const qy: string = body.query;
  const json = (d: any) => ({ ok: true, status: 200, json: async () => ({ data: d }) });
  if (qy.includes('productVariants(first: 100')) return json({ productVariants: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: shop.variants } });
  if (qy.includes('orders(first: 50')) return json({ orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: shop.orders } });
  if (qy.includes('inventorySetQuantities')) return json({ inventorySetQuantities: { userErrors: shop.invErrors ?? [] } });
  if (qy.includes('productVariantsBulkUpdate')) return json({ productVariantsBulkUpdate: { userErrors: [] } });
  if (qy.includes('product(id: $id)')) return json({ product: shop.product });
  if (qy.includes('productVariantsBulkCreate')) { shop.created = body.variables; return json({ productVariantsBulkCreate: { productVariants: [{ id: 'gid://shopify/ProductVariant/99', displayName: 'Moto G67 - new' }], userErrors: [] } }); }
  if (qy.includes('productVariant(id')) return json({ productVariant: { id: body.variables.id, displayName: 'X', product: { id: 'gid://shopify/Product/9' }, inventoryItem: { id: 'gid://shopify/InventoryItem/9' } } });
  throw new Error('unexpected query ' + qy.slice(0, 60));
};

let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : `\n        expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`}`); };
const V = (n: number, avail: number, price: number, vendor = 'Samsung') => ({ id: `gid://shopify/ProductVariant/${n}`, sku: `sku${n}`, displayName: `Var ${n}`, price: String(price), compareAtPrice: null, barcodes: { nodes: [] }, product: { id: `gid://shopify/Product/${n}`, title: `P${n}`, vendor, status: 'ACTIVE' }, inventoryItem: { id: `gid://shopify/InventoryItem/${n}`, tracked: true, inventoryLevel: { quantities: [{ quantity: avail }] } } });

(async () => {
  const svc = require(B + '/src/modules/shopify/sync.service.ts');
  const { seal } = require(B + '/src/modules/shopify/client.ts');
  const db = (s: string, ...p: any[]) => pool.query(s, p);
  for (const t of ['shopify_sync_log', 'shopify_price_holds', 'shopify_link_extras', 'shopify_links', 'shopify_price_rules', 'shopify_settings', 'shopify_auth', 'price_snapshots', 'price_watch_group_products', 'price_watch_items', 'imei_inventory', 'stock_levels', 'products', 'warehouses']) await db(`DELETE FROM ${t}`);
  await db(`INSERT INTO warehouses (id, code, name) VALUES ('w1','W1','Main')`).catch(async e => { console.log('wh', e.message); });
  const prod = (id: string, model: string, brand: string, mrp: number, cost: number, del = false) => db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice", "isDeleted") VALUES ($1,$1,$1,$2,$3,$5,$4,$6)`, id, model, brand, mrp, cost, del);
  await prod('A', 'Galaxy A', 'Samsung', 25000, 17000);
  await prod('B', 'JBL B', 'JBL', 1500, 800);
  await prod('C', 'Old C', 'Samsung', 9000, 5000, true);
  await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ('A','w1',3),('B','w1',0),('C','w1',4)`);
  await db(`INSERT INTO price_watch_items (id,"productId",name,brand) VALUES ('iA','A','Galaxy A','Samsung')`);
  const snap = (price: number, status = 'ok', hoursAgo = 1) => db(`INSERT INTO price_snapshots ("itemId",store,status,price,"fetchedAt") VALUES ('iA','flipkart',$2,$1, now() - ($3 || ' hours')::interval)`, price, status, String(hoursAgo));
  await snap(19500);
  await db(`INSERT INTO shopify_auth (shop,"accessToken",scope) VALUES ('t.myshopify.com',$1,'write_products')`, seal('shpat_test'));
  await svc.saveSettings({ shop: 't.myshopify.com' });
  await svc.saveSettings({ locationId: 'gid://shopify/Location/1', mode: 'live' });
  await svc.setRule('Samsung', 'flipkart', null);
  for (const [p, n] of [['A', 1], ['B', 2], ['C', 3]] as const) await db(`INSERT INTO shopify_links ("productId",shop,"variantId","inventoryItemId","shopifyProductId") VALUES ($1,'t.myshopify.com',$2,$3,$4)`, p, `gid://shopify/ProductVariant/${n}`, `gid://shopify/InventoryItem/${n}`, `gid://shopify/Product/${n}`);

  shop = { variants: [V(1, 5, 20000), V(2, 2, 999, 'JBL'), V(3, 1, 9000)], orders: [{ cancelledAt: null, lineItems: { nodes: [{ unfulfilledQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/1' } }] } }, { cancelledAt: '2026-01-01', lineItems: { nodes: [{ unfulfilledQuantity: 5, variant: { id: 'gid://shopify/ProductVariant/1' } }] } }] };

  console.log('\nDry run:\n');
  calls.length = 0;
  const dry = await svc.run({ dry: true, trigger: 'test' });
  const writes = () => calls.filter(c => c.query.trim().startsWith('mutation'));
  check('dry run sends no change to Shopify', writes().length, 0);
  check('plans 3 stock changes and 1 price change', [dry.stockChanges, dry.priceChanges], [3, 1]);
  const log = await svc.runLog(dry.runId);
  const row = (k: string, p: string) => log.find((r: any) => r.kind === k && r.productId === p);
  check('A: 3 in ERP − 1 open order (cancelled order ignored) = 2', [row('stock', 'A').oldValue, row('stock', 'A').newValue], ['5', '2']);
  check('B: ERP 0 → website 0', row('stock', 'B').newValue, '0');
  check('C: deleted in ERP → website 0', row('stock', 'C').newValue, '0');
  check('A price follows Flipkart', [row('price', 'A').oldValue, row('price', 'A').newValue, row('price', 'A').status], ['20000', '19500', 'planned']);
  check('JBL has no rule → no price row', row('price', 'B'), undefined);
  check('dry rows are marked dry', log.every((r: any) => r.dry === true), true);

  console.log('\nLive run:\n');
  calls.length = 0;
  const live = await svc.run({ dry: false, trigger: 'test' });
  const inv = writes().find(c => c.query.includes('inventorySetQuantities'))!;
  check('one stock call, idempotency key present', [writes().filter(c => c.query.includes('inventorySetQuantities')).length, /@idempotent\(key: "[0-9a-f-]+-s0"\)/.test(inv.query)], [1, true]);
  check('compare-and-set uses the figure read from Shopify', inv.variables.input.quantities.map((q: any) => [q.quantity, q.changeFromQuantity]), [[2, 5], [0, 2], [0, 1]]);
  const pr = writes().find(c => c.query.includes('productVariantsBulkUpdate'))!;
  check('price call: 19500 with MRP as compare-at', pr.variables.variants, [{ id: 'gid://shopify/ProductVariant/1', price: '19500.00', compareAtPrice: '25000.00' }]);
  check('live summary', [live.stockChanges, live.priceChanges, live.failed], [3, 1, 0]);
  check('live rows applied', (await svc.runLog(live.runId)).map((r: any) => r.status).sort(), ['applied', 'applied', 'applied', 'applied']);

  console.log('\nStock changed on Shopify mid-run (compare fails):\n');
  shop.invErrors = [{ code: 'COMPARE_QUANTITY_STALE', message: 'stale' }];
  calls.length = 0;
  const stale = await svc.run({ dry: false, price: false, trigger: 'test' });
  check('nothing counted as applied, all failed, retried one by one', [stale.stockChanges, stale.failed, writes().length], [0, 3, 4]);
  shop.invErrors = [];

  console.log('\nPrice safety:\n');
  shop.variants = [V(1, 2, 19500)];
  await snap(15000);
  calls.length = 0;
  const held = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('drop below cost is held, nothing written', [held.held, writes().length], [1, 0]);
  const holds = await svc.listHolds();
  check('hold listed with reason', [holds.length, holds[0].proposedPrice, /cost/.test(holds[0].reason)], [1, 15000, true]);
  await svc.rejectHold('A');
  const again = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('rejected price is not held again', [again.held, (await svc.listHolds()).length], [0, 0]);
  await snap(19000, 'suspect');
  const sus = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('suspect reading → skipped, no write', [sus.skipped >= 1, sus.priceChanges], [true, 0]);
  await snap(19000, 'ok', 50);
  const old = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('reading older than 36h → skipped', old.priceChanges, 0);
  await snap(16500);
  await svc.run({ dry: false, stock: false, trigger: 'test' });
  calls.length = 0;
  await svc.approveHold('A');
  check('approve writes the held price', writes()[0]?.variables?.variants?.[0]?.price, '16500.00');
  check('hold gone after approve', (await svc.listHolds()).length, 0);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,mrp,"fetchedAt") VALUES ('iA','flipkart','ok',27000,29999, now())`);
  shop.variants = [V(1, 2, 16500)];
  calls.length = 0;
  const rise = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('rise above ERP MRP: applied at once, no approval', [rise.priceChanges, rise.held, (await svc.listHolds()).length], [1, 0, 0]);
  check('…and the website MRP follows the store page', [writes()[0]?.variables?.variants?.[0]?.price, writes()[0]?.variables?.variants?.[0]?.compareAtPrice], ['27000.00', '29999.00']);

  console.log('\nLinking:\n');
  let err = '';
  try { await svc.link('B', 'gid://shopify/ProductVariant/1', null); } catch (e: any) { err = e.message; }
  check('one variant cannot be linked to two products', /already linked/.test(err), true);
  err = '';
  try { await svc.link('A', 'not-an-id', null); } catch (e: any) { err = e.message; }
  check('bad variant id refused', /Not a Shopify variant/.test(err), true);
  err = '';
  try { await svc.saveSettings({ shop: 'other.myshopify.com' }); } catch (e: any) { err = e.message; }
  check('cannot point the sync at a store that has not installed the app', /not installed/.test(err), true);

  console.log('\nLink list:\n');
  shop.variants = [V(1, 2, 19500), V(2, 0, 999, 'JBL'), V(3, 0, 9000), { ...V(4, 0, 500), sku: 'Galaxy New' }];
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('D','D','D','Galaxy New','Samsung',1,2)`);
  const cands = await svc.candidates({ fresh: true });
  let callsBefore = 0;
  const d = cands.products.find((p: any) => p.productId === 'D');
  check('unlinked product gets the exact website match', [d.suggestions[0]?.variantId, d.suggestions[0]?.score], ['gid://shopify/ProductVariant/4', 99]);
  check('linked products show their link, a deleted one stays listed so it can be unlinked', [!!cands.products.find((p: any) => p.productId === 'A').linked, cands.products.find((p: any) => p.productId === 'C')?.stock], [true, 0]);
  check('Choose… lists every website item; linked ones say to which ERP product', cands.variants.map((v: any) => [v.variantId.split('/').pop(), v.linkedTo?.productId ?? null]), [['1', 'A'], ['2', 'B'], ['3', 'C'], ['4', null]]);
  callsBefore = calls.length;
  const ex = await svc.linkAllExact(null);
  const cached = await svc.candidates();
  check('Link page reuses the Shopify read (no new Shopify call)', calls.slice(-1)[0]?.query.includes('productVariants') && calls.length === callsBefore, true);
  check('link all exact links it', ex.linked, 1);

  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('E','E','E','Galaxy E','Samsung',1,2),('F','F','F','Galaxy F','Samsung',1,2)`);
  shop.variants.push(V(5, 0, 100), V(6, 0, 100));
  const bulk = await svc.linkMany([{ productId: 'E', variantId: 'gid://shopify/ProductVariant/5' }, { productId: 'F', variantId: 'gid://shopify/ProductVariant/5' }, { productId: 'F', variantId: 'gid://shopify/ProductVariant/1' }, { productId: 'C', variantId: 'gid://shopify/ProductVariant/6' }], null);
  check('bulk: links good pairs, refuses duplicate variant, taken variant and deleted product', [bulk.linked, bulk.skipped], [1, 3]);

  console.log('\nStock figure on the Link page = sync figure:\n');
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('G','G','G','Phone G','Samsung',1,2),('H','H','H','Phone H','Samsung',1,2)`);
  await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ('G','w1',4),('H','w1',1)`);
  const unit = (p: string, imei: string, type: string, status: string) => db(`INSERT INTO imei_inventory ("productId","warehouseId",imei1,"imeiType",status) VALUES ($1,'w1',$2,$3,$4::"ImeiStatus")`, p, imei, type, status).catch(e => console.log('unit', e.message));
  await unit('G', '111', 'NIL', 'IN_STOCK'); await unit('G', '112', 'NIL', 'IN_STOCK'); await unit('G', '113', 'DEMO', 'IN_STOCK'); await unit('G', '114', 'NIL', 'SOLD');
  await unit('H', '121', 'DEMO', 'IN_STOCK');
  const { sellableStockSql } = require(B + '/src/common/sellableStock.ts');
  const truth = (await db(`SELECT p.id, ${sellableStockSql('p')}::int AS s FROM products p WHERE p."isDeleted"=false ORDER BY p.id`)).rows.map((r: any) => [r.id, r.s]);
  const c2 = await svc.candidates();
  const mine = c2.products.filter((p: any) => !/deleted/.test(p.model)).map((p: any) => [p.productId, p.stock]).sort((a: any, b: any) => a[0].localeCompare(b[0]));
  check('grouped stock matches sellableStockSql for every product', JSON.stringify(mine), JSON.stringify(truth));
  check('IMEI product: 2 regular in stock (demo and sold not counted)', truth.find((t: any) => t[0] === 'G')[1], 2);
  check('only a demo unit → 0', truth.find((t: any) => t[0] === 'H')[1], 0);

  console.log('\nMismatches:\n');
  shop.variants = [V(1, 5, 30000), V(2, 0, 999, 'JBL'), V(3, 0, 9000), { ...V(4, 0, 500), sku: 'Galaxy New' }, V(5, 0, 100), V(6, 0, 100), { ...V(7, 3, 700), sku: 'Phone G', displayName: 'Phone G - Black' },
    { ...V(8, 0, 100), inventoryItem: { id: 'gid://shopify/InventoryItem/8', tracked: false, inventoryLevel: null } }];
  await db(`INSERT INTO shopify_links ("productId",shop,"variantId","inventoryItemId","shopifyProductId") VALUES ('F','t.myshopify.com','gid://shopify/ProductVariant/8','gid://shopify/InventoryItem/8','gid://shopify/Product/8'),
            ('H','t.myshopify.com','gid://shopify/ProductVariant/99','gid://shopify/InventoryItem/99','gid://shopify/Product/99')`);
  await db(`UPDATE products SET "sellingPrice"=100000 WHERE id IN ('D','E','F','G','H')`);
  calls.length = 0;
  const mm = await svc.mismatches({ fresh: true });
  const of = (t: string) => mm.rows.filter((r: any) => r.type === t);
  check('reading mismatches writes nothing to Shopify', calls.filter(c => c.query.trim().startsWith('mutation')).length, 0);
  check('stock: website 5, inventory 3 with 1 open order → should be 2', of('stock').map((r: any) => [r.productId, r.websiteQty, r.erpStock, r.target]), [['A', 5, 3, 2]]);
  check('price above MRP flagged', of('price_above_mrp').map((r: any) => r.productId), ['A']);
  check('in stock in ERP, not on the website — with the likely website item', of('erp_only').map((r: any) => [r.productId, r.suggestion?.variantId]), [['G', 'gid://shopify/ProductVariant/7']]);
  check('on sale on the website, not in inventory — with the likely ERP product', of('website_only').map((r: any) => [r.variantId, r.suggestion?.productId]), [['gid://shopify/ProductVariant/7', 'G']]);
  check('untracked and deleted website items flagged', [of('not_tracked').map((r: any) => r.productId), of('variant_missing').map((r: any) => r.productId)], [['F'], ['H']]);
  check('in-sync products not listed', mm.rows.some((r: any) => ['B', 'D', 'E'].includes(r.productId)), false);
  calls.length = 0;
  const fx = await svc.fixStock(['A']);
  const inv2 = calls.find(c => c.query.includes('inventorySetQuantities'));
  check('Fix sets only the chosen product to the inventory figure', [fx.stockChanges, inv2?.variables.input.quantities.map((q: any) => [q.quantity, q.changeFromQuantity])], [1, [[2, 5]]]);

  console.log('\nHistory:\n');
  const hist = await svc.history({ limit: 2 });
  check('history: only real website changes, newest first, with what started them', [hist.rows.length, hist.more, hist.rows.every((r: any) => r.status === 'applied'), hist.rows[0].trigger], [2, true, true, 'mismatch-fix']);
  const page2 = await svc.history({ limit: 2, before: hist.rows[1].createdAt, beforeId: hist.rows[1].id });
  check('Load more continues without repeating rows', page2.rows.some((r: any) => hist.rows.some((h: any) => h.id === r.id)), false);
  check('filter by kind', (await svc.history({ kind: 'price' })).rows.every((r: any) => r.kind === 'price'), true);
  const pr1 = (await svc.history({ kind: 'price' })).rows[0];
  check('price change names the store it followed', pr1?.sourceStore, 'flipkart');
  check('no dry-run rows in history', (await db(`SELECT COUNT(*)::int n FROM shopify_sync_log WHERE dry`)).rows[0].n > 0 && !(await svc.history({ limit: 500 })).rows.some((r: any) => r.dry), true);

  console.log('\nPrice approvals in bulk:\n');
  await db(`INSERT INTO shopify_price_holds ("productId","currentPrice","proposedPrice",store,reason,status) VALUES ('A',20000,26000,'flipkart','above MRP','pending'),('B',999,1200,'flipkart','x','pending')
            ON CONFLICT ("productId") DO UPDATE SET status='pending', "proposedPrice"=EXCLUDED."proposedPrice"`);
  const hl = await svc.listHolds();
  check('held prices listed with the store they follow', hl.map((h: any) => [h.productId, h.store]).sort(), [['A', 'flipkart'], ['B', 'flipkart']]);
  const bulkR = await svc.holdsBulk(['A', 'B'], 'reject');
  check('reject selected: both rejected, none left waiting', [bulkR.done, (await svc.listHolds()).length], [2, 0]);

  console.log('\nCheck link marked as right:\n');
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('K','K','K','Phone K (Blue)','Samsung',1,100000)`);
  shop.variants.push({ ...V(9, 0, 100), displayName: 'Phone K - Black' }, { ...V(10, 0, 100), displayName: 'Phone K - Blue' });
  await db(`INSERT INTO shopify_links ("productId",shop,"variantId","inventoryItemId","shopifyProductId") VALUES ('K','t.myshopify.com','gid://shopify/ProductVariant/9','gid://shopify/InventoryItem/9','gid://shopify/Product/9')`);
  const ck = async () => (await svc.mismatches({ fresh: true })).rows.filter((r: any) => r.type === 'check_link' && r.productId === 'K').length;
  check('colour differs → Check link', await ck(), 1);
  await svc.verifyLink('K', 'u1');
  check('marked as right → not shown again', await ck(), 0);
  await svc.link('K', 'gid://shopify/ProductVariant/10', null);
  await svc.link('K', 'gid://shopify/ProductVariant/9', null);
  check('linked to another variant (even back again) → checked again', await ck(), 1);
  await db(`DELETE FROM shopify_links WHERE "productId"='K'`);

  console.log('\nSwitched off:\n');
  await svc.saveSettings({ mode: 'off' });
  await db(`DELETE FROM shopify_links WHERE "productId" IN ('F','H')`);
  calls.length = 0;
  await svc.tick();
  check('tick while off never writes to Shopify', calls.filter(c => c.query.trim().startsWith('mutation')).length, 0);
  const g = (await db(`SELECT "variantId" FROM shopify_links WHERE "productId"='G'`)).rows[0]?.variantId;
  check('…but attaches website products to the inventory (exact match)', g, 'gid://shopify/ProductVariant/7');

  console.log('\nChanges made on Shopify:\n');
  await db(`DELETE FROM shopify_variant_state`);
  shop.variants = [V(1, 2, 27000), V(2, 0, 999, 'JBL'), V(5, 0, 100)];
  const vm = await svc.loadVariants('t.myshopify.com', 'gid://shopify/Location/1', { fresh: true });
  check('first look: only remembered, nothing logged', await svc.detectShopifyChanges('t.myshopify.com', vm), 0);
  // ERP changes stock of A to 1 (logged), someone edits B's price by hand, an order sells variant 5? (no order → manual)
  await db(`INSERT INTO shopify_sync_log ("runId",kind,"productId","variantId",name,"oldValue","newValue",status,reason,dry,"trigger") VALUES ('r','stock','A','gid://shopify/ProductVariant/1','Galaxy A','2','1','applied','x',false,'schedule')`);
  shop.variants = [V(1, 1, 27000), V(2, 0, 1099, 'JBL'), V(5, 0, 100)];
  const vm2 = await svc.loadVariants('t.myshopify.com', 'gid://shopify/Location/1', { fresh: true });
  check('one hand edit found (the ERP\'s own change is not counted)', await svc.detectShopifyChanges('t.myshopify.com', vm2), 1);
  const man = (await svc.history({ limit: 5 })).rows[0];
  check('logged as changed on Shopify, with old → new', [man.kind, man.oldValue, man.newValue, man.trigger, man.name], ['price', '999', '1099', 'shopify-manual', 'JBL B']);
  check('nothing new next time', await svc.detectShopifyChanges('t.myshopify.com', vm2), 0);
  const mh = (await svc.history({ who: 'manual', limit: 500 })).rows;
  check('filter: changed by hand on Shopify (earlier test steps also edited the fake store)', [mh[0].newValue, mh.every((r: any) => r.trigger === 'shopify-manual')], ['1099', true]);
  check('filter: done by the ERP has no hand edits', (await svc.history({ who: 'erp', limit: 500 })).rows.some((r: any) => r.trigger === 'shopify-manual'), false);

  console.log('\nStore out of stock (setting "follow out-of-stock prices" off):\n');
  await svc.saveSettings({ mode: 'live', followOutOfStock: false });
  await db(`INSERT INTO shopify_price_holds ("productId","currentPrice","proposedPrice",store,reason,status) VALUES ('A',27000,15000,'flipkart','below cost','pending')
            ON CONFLICT ("productId") DO UPDATE SET status='pending', "proposedPrice"=15000`);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"inStock","fetchedAt") VALUES ('iA','flipkart','ok',12000,false, now())`);
  shop.variants = [V(1, 2, 27000)];
  calls.length = 0;
  const oos = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('store out of stock: website price not touched, waiting price dropped', [oos.priceChanges, oos.held, writes().length, (await svc.listHolds()).length], [0, 0, 0, 0]);
  await svc.saveSettings({ followOutOfStock: true });
  calls.length = 0;
  const oos2 = await svc.run({ dry: false, stock: false, trigger: 'test' });
  const oosHold = (await svc.listHolds())[0];
  check('setting on: a LOWER price from an out-of-stock store is not sent for approval (and an old waiting one goes)', [oos2.held, writes().length, oosHold ?? null], [0, 0, null]);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"inStock","fetchedAt") VALUES ('iA','flipkart','ok',28000,false, now() + interval '1 second')`);
  calls.length = 0;
  const oos3 = await svc.run({ dry: false, stock: false, trigger: 'test' });
  const oosLog = (await svc.runLog(oos3.runId)).find((r: any) => r.kind === 'price' && r.status === 'applied');
  check('a HIGHER price from an out-of-stock store is applied, and the log says so', [oos3.priceChanges, /store shows it out of stock/.test(oosLog?.reason ?? '')], [1, true]);
  await db(`DELETE FROM price_snapshots WHERE "itemId"='iA' AND price=28000`);
  shop.variants = [V(1, 2, 27000)];
  await db(`DELETE FROM shopify_price_holds`);
  console.log('\nMoving a link:\n');
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('M1','M1','M1','Speaker M (Black)','Marshall',1,2),('M2','M2','M2','Speaker M (Black&Brass)','Marshall',1,2)`);
  shop.variants = [{ ...V(20, 1, 100, 'Marshall'), displayName: 'Speaker M - Black', sku: 'Speaker M (Black & Brass)' }];
  await svc.loadVariants('t.myshopify.com', 'gid://shopify/Location/1', { fresh: true });
  await svc.link('M1', 'gid://shopify/ProductVariant/20', null);
  const cm = (await svc.candidates()).products.find((p: any) => p.productId === 'M2');
  check('best match already linked elsewhere is shown, with the ERP product holding it', [cm.suggestions.length, cm.takenMatch?.linkedTo?.productId], [0, 'M1']);
  await svc.link('M2', 'gid://shopify/ProductVariant/20', null, true);
  const owners = (await db(`SELECT "productId" FROM shopify_links WHERE "variantId"='gid://shopify/ProductVariant/20'`)).rows.map((r: any) => r.productId);
  check('moved: the website item now belongs to the chosen ERP product only', owners, ['M2']);
  console.log('\nStore page of another variant:\n');
  check('8/128 product, page of the 6 GB RAM model → other variant', svc.otherVariant('Ai+ Nova 2 Pro 5G 8/128GB (Blue)', 'Ai+ Nova 2 Pro 5G (Blue, 128 GB) (6 GB RAM)'), '6 GB RAM');
  check('same variant / nothing to compare → fine', [svc.otherVariant('Ai+ Nova 2 Pro 5G 8/128GB (Blue)', 'Ai+ Nova 2 Pro 5G (Blue, 128 GB) (8 GB RAM)'), svc.otherVariant('JBL Flip 6 (Black)', 'JBL Flip 6')], [null, null]);
  await db(`UPDATE products SET model='Galaxy A 8/128GB (Black)' WHERE id='A'`);
  await db(`INSERT INTO shopify_price_holds ("productId","currentPrice","proposedPrice",store,reason,status) VALUES ('A',27000,15000,'flipkart','x','pending') ON CONFLICT ("productId") DO UPDATE SET status='pending'`);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"inStock",title,"fetchedAt") VALUES ('iA','flipkart','ok',15000,true,'Galaxy A (Black, 128 GB) (6 GB RAM)', now())`);
  calls.length = 0;
  shop.variants = [V(1, 2, 27000)];
  const wv = await svc.run({ dry: false, stock: false, trigger: 'test' });
  check('price from another variant\'s page: not used, waiting price dropped', [wv.priceChanges, wv.held, writes().length, (await svc.listHolds()).length], [0, 0, 0, 0]);
  console.log('\nOut-of-date approvals:\n');
  await db(`UPDATE products SET model='Galaxy A' WHERE id='A'`);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"inStock","fetchedAt") VALUES ('iA','flipkart','ok',15000,true, now())`);
  shop.variants = [V(1, 2, 27000)];
  await svc.run({ dry: false, stock: false, trigger: 'test' });
  const h0 = (await svc.listHolds())[0];
  check('waiting price shows when it was proposed and when the store was read', [h0?.proposedPrice, !!h0?.firstAt, !!h0?.storeFetchedAt, h0?.storePriceNow], [15000, true, true, 15000]);
  await db(`INSERT INTO price_snapshots ("itemId",store,status,price,"inStock","fetchedAt") VALUES ('iA','flipkart','ok',15500,true, now())`);
  let changedErr = '';
  try { await svc.approveHold('A'); } catch (e: any) { changedErr = e.message; }
  check('store price changed since → approve refused, asks to refresh', /changed since \(now ₹15500\)/.test(changedErr), true);
  calls.length = 0;
  const rf = await svc.refreshHolds();
  check('Refresh re-checks: the waiting price is now the new store price', [rf.products, (await svc.listHolds())[0]?.proposedPrice, writes().length], [1, 15500, 0]);
  await db(`DELETE FROM price_snapshots WHERE "itemId"='iA' AND price <> 15500`);
  await db(`UPDATE price_snapshots SET "fetchedAt" = now() - interval '40 hours' WHERE "itemId"='iA'`);
  let oldErr = '';
  try { await svc.approveHold('A'); } catch (e: any) { oldErr = e.message; }
  check('store read too long ago → approve refused', /read \d+ h ago/.test(oldErr), true);

  console.log('\nSame phone under two EANs → both stocks count on the website:\n');
  await db(`DELETE FROM shopify_price_holds`); await db(`DELETE FROM shopify_links`);
  for (const [id, model, mrp, cost, qty] of [['G8B', 'Moto G67 Power 5G 8/128GB (Pantone Curacao Blue)', 26999, 21800, 1], ['G8B2', 'Moto G67 Power 5G 8/128GB (Pantone Curacao Blue)', 18999, 14000, 2],
    ['G8C', 'Moto G67 Power 5G 8/128GB (Pantone Cilantro)', 18999, 14353, 0], ['G12C', 'Moto G67 Power 5G 12/256GB (Pantone Cilantro)', 30999, 20490, 1]] as const) {
    await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ($1,$1||'ean',CASE WHEN $1='G8B2' THEN 'second-box' ELSE $2 END,$2,'Motorola',$4,$3)`, id, model, mrp, cost);
    await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ($1,'w1',$2)`, id, qty);
  }
  const G = (n: number, avail: number, title: string) => ({ ...V(n, avail, 27999, 'Motorola'), displayName: `Motorola G67 Power 5G - ${title}`, product: { id: 'gid://shopify/Product/67', title: 'Motorola G67 Power 5G', vendor: 'Motorola', status: 'ACTIVE', handle: 'g67' } });
  shop.variants = [G(11, 1, '8GB+128GB / Pantone Curacao Blue'), G(12, 0, '8GB+128GB / Grey')];
  shop.orders = [];
  for (const [pid, n] of [['G8B', 11], ['G8C', 12]] as const) await db(`INSERT INTO shopify_links ("productId",shop,"variantId","inventoryItemId","shopifyProductId") VALUES ($1,'t.myshopify.com',$2,$3,'gid://shopify/Product/67')`, pid, `gid://shopify/ProductVariant/${n}`, `gid://shopify/InventoryItem/${n}`);
  svc.forgetVariantCache();
  let extraErr = '';
  try { await svc.addExtra('G8B2', 'gid://shopify/ProductVariant/77', null); } catch (e: any) { extraErr = e.message; }
  check('adding stock to a website item nobody is linked to → refused', /No ERP product is linked/.test(extraErr), true);
  await svc.addExtra('G8B2', 'gid://shopify/ProductVariant/11', null);
  calls.length = 0;
  const exRun = await svc.run({ dry: false, price: false, productIds: ['G8B2'], trigger: 'test' });
  const exInv = writes().find(c => c.query.includes('inventorySetQuantities'));
  check('a stock change on the second EAN updates the website item: 1 + 2 = 3', [exRun.stockChanges, exInv?.variables.input.quantities.map((q: any) => q.quantity)], [1, [3]]);
  const exLog = (await svc.runLog(exRun.runId)).find((r: any) => r.productId === 'G8B');
  check('the log says where the stock comes from', /ERP sellable 3 \(1 \+ 2 under Moto G67 Power 5G 8\/128GB/.test(exLog?.reason), true);
  const cand = await svc.candidates({ fresh: true });
  const cB = cand.products.find((p: any) => p.productId === 'G8B'), cB2 = cand.products.find((p: any) => p.productId === 'G8B2');
  check('Link page: linked row lists the extra and the total; the extra row says where it counts', [cB.linked.totalStock, cB.linked.extras.length, cB2.linked, cB2.alsoIn?.main?.productId], [3, 1, null, 'G8B']);
  shop.variants = [G(11, 3, '8GB+128GB / Pantone Curacao Blue'), G(12, 0, '8GB+128GB / Grey')];
  const mmEx = await svc.mismatches({ fresh: true });
  check('Mismatches: no "in stock, not on website" for the second EAN, and no stock mismatch (3 = 3)', mmEx.rows.filter((r: any) => ['G8B', 'G8B2'].includes(r.productId) && ['stock', 'erp_only'].includes(r.type)).map((r: any) => r.type), []);
  check('Link page: the 12/256 Cilantro can be added to the website product of the same model', cand.products.find((p: any) => p.productId === 'G12C').addTo, { shopifyProductId: 'gid://shopify/Product/67', title: 'Motorola G67 Power 5G' });
  await svc.unlink('G8B');
  check('main product unlinked → the second EAN becomes the linked one', [(await db(`SELECT "productId" FROM shopify_links WHERE "variantId"='gid://shopify/ProductVariant/11'`)).rows[0]?.productId, (await db(`SELECT COUNT(*)::int n FROM shopify_link_extras`)).rows[0].n], ['G8B2', 0]);

  console.log('\nA size the website product doesn\'t have → added there as a new variant:\n');
  const { addAsVariant, memValueLike } = require(B + '/src/modules/shopify/addVariant.ts');
  check('memory written like the website does', [memValueLike({ value: '8GB+128GB', ram: 8, storage: 128 }, 12, 256), memValueLike({ value: '8 GB RAM + 128 GB', ram: 8, storage: 128 }, 12, 256), memValueLike(null, 6, 1024)], ['12GB+256GB', '12 GB RAM + 256 GB', '6GB+1TB']);
  shop.product = { id: 'gid://shopify/Product/67', title: 'Motorola G67 Power 5G', status: 'ACTIVE',
    options: [{ name: 'Storage', values: ['8GB+128GB'] }, { name: 'Color', values: ['Pantone Curacao Blue', 'Grey'] }],
    variants: { nodes: [
      { id: 'gid://shopify/ProductVariant/11', title: '8GB+128GB / Pantone Curacao Blue', sku: 'x', selectedOptions: [{ name: 'Storage', value: '8GB+128GB' }, { name: 'Color', value: 'Pantone Curacao Blue' }], media: { nodes: [{ id: 'gid://shopify/MediaImage/m11' }] } },
      { id: 'gid://shopify/ProductVariant/12', title: '8GB+128GB / Grey', sku: 'y', selectedOptions: [{ name: 'Storage', value: '8GB+128GB' }, { name: 'Color', value: 'Grey' }], media: { nodes: [{ id: 'gid://shopify/MediaImage/m12' }] } }] } };
  const av = await addAsVariant('G12C', 'gid://shopify/Product/67', 'u1');
  const nv = shop.created.variants[0];
  check('new variant: website wording ("12GB+256GB", Cilantro is "Grey" there), EAN, SKU, its colour photo, stock', [nv.optionValues, nv.barcodes, nv.inventoryItem, nv.mediaId, nv.inventoryQuantities[0].availableQuantity],
    [[{ optionName: 'Storage', name: '12GB+256GB' }, { optionName: 'Color', name: 'Grey' }], [{ value: 'G12Cean' }], { sku: 'Moto G67 Power 5G 12/256GB (Pantone Cilantro)', tracked: true }, 'gid://shopify/MediaImage/m12', 1]);
  check('no store price rule for the brand → listed at the ERP MRP, no compare-at above it', [av.price, av.priceFrom, nv.compareAtPrice], [30999, 'MRP', null]);
  check('and it is linked, marked correct (not flagged by Check links)', (await db(`SELECT "variantId", "verifiedVariantId" FROM shopify_links WHERE "productId"='G12C'`)).rows[0], { variantId: 'gid://shopify/ProductVariant/99', verifiedVariantId: 'gid://shopify/ProductVariant/99' });
  let clashErr = '';
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('G8C2','e','s','Moto G67 Power 5G 8/128GB (Pantone Cilantro)','Motorola',1,2)`);
  try { await addAsVariant('G8C2', 'gid://shopify/Product/67', 'u1'); } catch (e: any) { clashErr = e.message; }
  check('size + colour already on the website → refused, says to link it or add the stock', /already on the website: link it with Choose… \(or add this product’s stock to it\)/.test(clashErr), true);

  console.log('\nThe chain of one product:\n');
  const ch = await svc.chain('G12C');
  check('chain: ERP → website item → no price rule for the brand (price left alone)', [ch.erp.model, !!ch.website?.variantId, ch.rule, /no price rule/.test(ch.next.text)], ['Moto G67 Power 5G 12/256GB (Pantone Cilantro)', true, null, true]);
  const ch2 = await svc.chain('A');
  check('chain: Market Prices entry, rule store and what the next sync does', [!!ch2.item, ch2.rule?.store, typeof ch2.next.text], [true, 'flipkart', 'string']);
  console.log(failures ? `\n${failures} FAILED\n` : '\nAll passed\n');
  await pool.end();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
