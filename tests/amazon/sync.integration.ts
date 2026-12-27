/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Amazon is faked at fetch(). It wipes the products and Amazon tables of THAT database: never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/amazon/sync.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production';
for (const k of ['AMAZON_CLIENT_ID', 'AMAZON_CLIENT_SECRET', 'AMAZON_REFRESH_TOKEN', 'AMAZON_SELLER_ID', 'AMAZON_ENV', 'AMAZON_ALLOW_LIVE']) delete process.env[k];
const B = require('path').join(__dirname, '..', '..');
const { Pool } = require(B + '/node_modules/pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
const prismaPath = require.resolve(B + '/src/config/prisma.ts');
const shim = { $queryRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rows, $executeRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rowCount };
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: shim } } as any;

const IN = 'A21TJRUUN4KGV';
const calls: { method: string; url: URL; body: any; headers: any }[] = [];
let items: any[] = [], orders: any[] = [], patchStatus = 'ACCEPTED', ordersFail = false, expireOnce = false, busy = 0, tokens = 0;
const L = (sku: string, name: string, code: string | null, qty: number | null, ean?: string, brand = 'Samsung', created = '2026-01-01T00:00:00Z') => ({
  sku, summaries: [{ marketplaceId: IN, asin: 'B0' + sku, productType: 'CELLULAR_PHONE', status: ['BUYABLE'], itemName: name, createdDate: created }],
  offers: [{ marketplaceId: IN, offerType: 'B2C', price: { amount: '19999.00' } }],
  attributes: { brand: [{ value: brand }], ...(ean ? { externally_assigned_product_identifier: [{ type: 'ean', value: ean }] } : {}) },
  fulfillmentAvailability: code ? [{ fulfillmentChannelCode: code, ...(qty === null ? {} : { quantity: qty }) }] : [], issues: [] });
(globalThis as any).fetch = async (u: string, init: any = {}) => {
  const url = new URL(u); const method = init.method ?? 'GET';
  const reply = (status: number, d: any) => ({ ok: status < 400, status, json: async () => d });
  if (url.hostname === 'api.amazon.com') { tokens++; return reply(200, { access_token: 'tok' + tokens, expires_in: 3600 }); }
  calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
  if (busy > 0) { busy--; return reply(429, { errors: [{ code: 'QuotaExceeded' }] }); }
  if (expireOnce) { expireOnce = false; return reply(403, { errors: [{ code: 'Unauthorized', message: 'expired' }] }); }
  if (url.pathname.startsWith('/sellers')) return reply(200, { payload: [{ marketplace: { id: url.hostname.startsWith('sandbox') ? 'ATVPDKIKX0DER' : IN }, storeName: 'AmazCart', participation: { isParticipating: true } }] });
  if (url.pathname.startsWith('/orders')) return ordersFail ? reply(400, { errors: [{ message: 'no orders today' }] }) : reply(200, { orders });
  if (url.pathname.startsWith('/catalog')) return reply(200, { items: [{ asin: 'B0CAT', summaries: [{ marketplaceId: IN, itemName: 'Found', brand: 'X' }], identifiers: [{ marketplaceId: IN, identifiers: [{ identifierType: 'EAN', identifier: '04006381333931' }] }] }] });
  if (method === 'PATCH') return reply(200, { status: url.searchParams.get('mode') ? 'VALID' : patchStatus, issues: patchStatus === 'INVALID' ? [{ severity: 'ERROR', message: 'bad' }] : [] });
  const ids = url.searchParams.get('identifiers')?.split(',');
  const after = url.searchParams.get('createdAfter');
  const all = items.filter(i => (!ids || ids.includes(i.sku)) && (!after || i.summaries[0].createdDate >= after));
  const at = Number(url.searchParams.get('pageToken') ?? 0);
  const page = all.slice(at, at + 20); const next = at + 20;
  return reply(200, { numberOfResults: all.length, items: page, pagination: next < Math.min(all.length, 1000) ? { nextToken: String(next) } : {} });
};
let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : `\n        expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`}`); };
const fails = async (f: () => Promise<any>) => { try { await f(); return 'no error'; } catch (e: any) { return String(e.message); } };
const patches = () => calls.filter(c => c.method === 'PATCH');

(async () => {
  const svc = require(B + '/src/modules/amazon/sync.service.ts');
  const amz = require(B + '/src/modules/amazon/client.ts');
  const db = (s: string, ...p: any[]) => pool.query(s, p);
  for (const t of ['amazon_sync_log', 'amazon_links', 'amazon_settings', 'imei_inventory', 'stock_levels', 'products', 'warehouses']) await db(`DELETE FROM ${t}`);
  await db(`INSERT INTO warehouses (id, code, name) VALUES ('w1','W1','Main')`);
  const prod = async (id: string, model: string, qty: number, ean = id, brand = 'Samsung', del = false) => {
    await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice", "isDeleted") VALUES ($1,$2,$1,$3,$4,1,1,$5)`, id, ean, model, brand, del);
    await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ($1,'w1',$2)`, id, qty);
  };
  await prod('A', 'Galaxy A17 (Black, 128GB)', 6, '4006381333931');
  await prod('F', 'Galaxy F70 (Blue, 128GB)', 9, '036000291452');
  await prod('D', 'Old phone', 4, 'D', 'Samsung', false);
  await prod('N', 'Buds N1', 2, '4006381333931X', 'Noise');

  console.log('\nBefore the keys are set:\n');
  check('status lists the missing keys', (await svc.status()).missingKeys.length, 4);
  check('test says so, no call made', [(await svc.testConnection()).ok, calls.length], [false, 0]);

  console.log('\nSandbox:\n');
  Object.assign(process.env, { AMAZON_CLIENT_ID: 'cid', AMAZON_CLIENT_SECRET: 'SECRET-VALUE', AMAZON_REFRESH_TOKEN: 'REFRESH-VALUE', AMAZON_SELLER_ID: 'SELLER' });
  const t = await svc.testConnection();
  check('sandbox host is the default, says it is a sample', [t.ok, /sample/.test(t.message), calls[0].url.hostname], [true, true, 'sandbox.sellingpartnerapi-eu.amazon.com']);
  check('listings are not read in sandbox', /sandbox/.test(await fails(() => svc.candidates())), true);

  console.log('\nProduction, linking:\n');
  process.env.AMAZON_ENV = 'production';
  items = [L('SKU-A', 'Samsung Galaxy A17 Black 128GB', 'DEFAULT', 2, '4006381333931'), L('SKU-F', 'Samsung Galaxy F70 Blue 128GB', 'AMAZON_IN', null, '036000291452'), L('SKU/D 1', 'Old phone', 'DEFAULT', 4)];
  check('connected to the India store', (await svc.testConnection()).message, 'Connected to AmazCart on amazon.in');
  const c = await svc.candidates();
  check('exact match by EAN', c.products.find((p: any) => p.productId === 'A').suggestions[0].sku, 'SKU-A');
  check('links the exact ones', (await svc.linkExact('u1')).linked >= 2, true);
  await svc.link('D', 'SKU/D 1', 'u1');
  check('one listing cannot have two products', /already linked/.test(await fails(() => svc.link('N', 'SKU-A', 'u1'))), true);
  check('a SKU that is not ours is refused', /not in your Amazon/.test(await fails(() => svc.link('N', 'NOPE', 'u1'))), true);

  console.log('\nDry run:\n');
  await db(`UPDATE products SET "isDeleted"=true WHERE id='D'`);
  orders = [{ fulfillment: { fulfillmentStatus: 'UNSHIPPED', fulfilledBy: 'MERCHANT' }, orderItems: [{ product: { sellerSku: 'SKU-A' }, quantityOrdered: 2 }] }];
  calls.length = 0;
  const dry = await svc.run({ dry: true, userId: 'u1' });
  const row = (r: any, id: string) => r.rows.find((x: any) => x.productId === id);
  check('nothing sent', patches().length, 0);
  check('A: 6 − 2 open − 1 kept back = 3', [row(dry, 'A').oldValue, row(dry, 'A').newValue, row(dry, 'A').status], [2, 3, 'planned']);
  check('FBA listing is left alone', [row(dry, 'F').status, /FBA/.test(row(dry, 'F').reason)], ['skipped', true]);
  check('deleted in ERP → 0', row(dry, 'D').newValue, 0);
  check('no customer data asked for', calls.find(x => x.url.pathname.startsWith('/orders'))!.url.searchParams.get('includedData'), 'FULFILLMENT');
  await svc.run({ dry: true, check: true, userId: 'u1' });
  check('"check with Amazon" only previews', [patches().length, patches().every(p => p.url.searchParams.get('mode') === 'VALIDATION_PREVIEW')], [2, true]);

  console.log('\nReal run:\n');
  calls.length = 0;
  check('locked by default', [/locked/.test(await fails(() => svc.run({ dry: false, userId: 'u1' }))), calls.length], [true, 0]);
  check('locked in the client too', /locked/.test(await fails(() => amz.setQuantity('SKU-A', 'X', 1, false))), true);
  process.env.AMAZON_ALLOW_LIVE = 'yes';
  ordersFail = true;
  check('orders cannot be read → nothing sent', [/no orders/.test(await fails(() => svc.run({ dry: false, userId: 'u1' }))), patches().length], [true, 0]);
  ordersFail = false; calls.length = 0; expireOnce = true; busy = 0;
  const before = tokens;
  const live = await svc.run({ dry: false, userId: 'u1' });
  check('expired token is renewed once', tokens - before, 1);
  check('2 sent, FBA not', [live.sent, live.skipped, patches().length], [2, 1, 2]);
  const pa = patches().find(p => p.url.pathname.endsWith('/SKU-A'))!;
  check('only the seller quantity is merged', pa.body, { productType: 'CELLULAR_PHONE', patches: [{ op: 'merge', path: '/attributes/fulfillment_availability', value: [{ fulfillment_channel_code: 'DEFAULT', quantity: 3 }] }] });
  check('SKU with a slash is escaped', patches().some(p => p.url.pathname.endsWith('/SKU%2FD%201')), true);
  check('only amazon.in', patches().every(p => p.url.searchParams.get('marketplaceIds') === IN), true);
  patchStatus = 'INVALID';
  check('refused by Amazon → failed, with why', [(await svc.run({ dry: false, userId: 'u1' })).failed, /bad/.test((await svc.history())[0].reason)], [2, true]);
  patchStatus = 'ACCEPTED'; busy = 1;
  check('"slow down" is retried', (await svc.run({ dry: true, userId: 'u1' })).planned, 2);
  await svc.setSyncStock('A', false);
  check('stock sync off → product left out', row(await svc.run({ dry: true, userId: 'u1' }), 'A'), undefined);

  console.log('\nMany listings to zero:\n');
  await db(`DELETE FROM amazon_links`);
  items = []; for (let i = 0; i < 8; i++) { await prod('Z' + i, 'Zed ' + i, 0); items.push(L('Z' + i, 'Zed ' + i, 'DEFAULT', 5)); await db(`INSERT INTO amazon_links ("productId", sku) VALUES ($1,$1)`, 'Z' + i); }
  calls.length = 0;
  check('stops and asks', [/off sale/.test(await fails(() => svc.run({ dry: false, userId: 'u1' }))), patches().length], [true, 0]);
  check('goes ahead once confirmed', (await svc.run({ dry: false, confirmZeros: true, userId: 'u1' })).sent, 8);

  console.log('\nMore than 1,000 listings:\n');
  items = Array.from({ length: 1130 }, (_, i) => L('B' + i, 'Item ' + i, 'DEFAULT', 1, undefined, 'X', new Date(1.7e12 + i * 60_000).toISOString()));
  // The pacing is real time, so it is skipped here by jumping the clock.
  const now = Date.now; let skew = 0; Date.now = () => now() + (skew += 1000);
  const big = await amz.allListings(); Date.now = now;
  check('all of them are read', [big.listings.length, big.complete], [1130, true]);

  console.log('\nNot on Amazon yet:\n');
  check('in stock and unlinked, barcode checked', (await svc.notListed()).map((r: any) => [r.productId, r.barcodeOk]).sort(), [['A', true], ['F', true], ['N', false]]);
  const cat = await svc.checkCatalogue(['A', 'N']);
  check('found by EAN, leading zero ignored; bad barcode not asked', [cat.find((r: any) => r.productId === 'A').matches[0].asin, cat.find((r: any) => r.productId === 'N').checked], ['B0CAT', false]);

  const dump = JSON.stringify([(await db(`SELECT * FROM amazon_settings`)).rows, (await db(`SELECT * FROM amazon_sync_log`)).rows, await svc.status()]);
  check('keys never reach the database or the browser', /SECRET-VALUE|REFRESH-VALUE/.test(dump), false);
  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  await pool.end(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
