/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Amazon is faked at fetch(). It wipes the products and Amazon tables of THAT database: never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/amazon/fba.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production'; process.env.AMAZON_POLL_MS = '20';
for (const k of ['AMAZON_CLIENT_ID', 'AMAZON_CLIENT_SECRET', 'AMAZON_REFRESH_TOKEN', 'AMAZON_SELLER_ID', 'AMAZON_ENV', 'AMAZON_ALLOW_LIVE']) delete process.env[k];
const B = require('path').join(__dirname, '..', '..');
const { Pool } = require(B + '/node_modules/pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
const prismaPath = require.resolve(B + '/src/config/prisma.ts');
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: { $queryRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rows, $executeRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rowCount } } } as any;

const IN = 'A21TJRUUN4KGV';
const calls: { method: string; path: string; q: URLSearchParams; body: any }[] = [];
const F: any = { prices: {}, perm: {}, catalogue: [], opFail: null, opPolls: 1, split: false, slots: 3, putStatus: 'ACCEPTED', die: null };
let ops = 0; const seen: Record<string, number> = {};
let lastPlanItems: any[] = [];
(globalThis as any).fetch = async (u: string, init: any = {}) => {
  const url = new URL(u); const method = init.method ?? 'GET'; const path = decodeURIComponent(url.pathname);
  const reply = (status: number, d: any) => ({ ok: status < 400, status, json: async () => d });
  if (url.hostname === 'api.amazon.com') return reply(200, { access_token: 't', expires_in: 3600 });
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ method, path, q: url.searchParams, body });
  if (F.die && path.endsWith(F.die)) return reply(503, {});
  const op = () => ({ operationId: `op${++ops}` });
  if (path.includes('/operations/')) {
    const id = path.split('/').pop()!; seen[id] = (seen[id] ?? 0) + 1;
    if (seen[id] <= F.opPolls) return reply(200, { operationId: id, operationStatus: 'IN_PROGRESS', operationProblems: [] });
    if (F.opFail) { const f = F.opFail; F.opFail = null; return reply(200, { operationId: id, operationStatus: 'FAILED', operationProblems: [{ severity: 'ERROR', code: 'X', message: f }] }); }
    return reply(200, { operationId: id, operationStatus: 'SUCCESS', operationProblems: [] });
  }
  if (path.startsWith('/batches/')) return reply(200, { responses: body.requests.map((r: any) => F.failPrices > 0 && F.failPrices-- ? { status: { statusCode: 500 }, body: { asin: r.asin, errors: [] } } : ({ status: { statusCode: 200 }, body: { asin: r.asin, ...(F.prices[r.asin] ? { featuredBuyingOptions: [{ buyingOptionType: 'New', segmentedFeaturedOffers: [{ listingPrice: { amount: F.prices[r.asin] }, promotions: F.promos?.[r.asin], featuredOfferSegments: [{ segmentDetails: { glanceViewWeightPercentage: 100 } }] }] }] } : {}) } })) });
  if (path.endsWith('/restrictions')) { const p = F.perm[url.searchParams.get('asin')!]; return reply(200, { restrictions: p ? [{ marketplaceId: IN, conditionType: 'new_new', reasons: [{ reasonCode: p, message: 'You need approval to list in this brand.', links: [{ resource: 'https://x', verb: 'GET' }] }] }] : [] }); }
  if (path.startsWith('/catalog')) { const ean = url.searchParams.get('identifiers'); return reply(200, { items: F.catalogue.filter((c: any) => !ean || c.ean === ean).map((c: any) => ({ asin: c.asin, summaries: [{ marketplaceId: IN, itemName: c.name, brand: c.brand ?? null }], identifiers: [{ marketplaceId: IN, identifiers: [{ identifierType: 'EAN', identifier: c.ean ?? '1' }] }], images: [], productTypes: [{ marketplaceId: IN, productType: 'CELLULAR_PHONE' }] })) }); }
  if (path.startsWith('/listings/') && method === 'PUT') return reply(200, { status: url.searchParams.get('mode') ? 'VALID' : F.putStatus, issues: [] });
  if (method === 'POST' && path.endsWith('/inboundPlans')) { lastPlanItems = body.items; return reply(202, { inboundPlanId: 'P1', ...op() }); }
  if (path.endsWith('/placementOptions')) return method === 'POST' ? reply(202, op()) : reply(200, { placementOptions: [{ placementOptionId: 'PO2', status: 'OFFERED', fees: [{ value: { amount: 50 } }], shipmentIds: ['S9'] }, { placementOptionId: 'PO1', status: 'OFFERED', fees: [], shipmentIds: F.split ? ['S1', 'S2'] : ['S1'] }] });
  if (/\/shipments\/[^/]+\/items$/.test(path)) { const n = path.includes('/S2/') ? 1 : 0; return reply(200, { items: (F.split ? [lastPlanItems[n]] : lastPlanItems).map(i => ({ msku: i.msku, quantity: i.quantity })) }); }
  if (/\/shipments\/[^/]+$/.test(path)) return reply(200, { shipmentId: path.split('/').pop(), destination: { destinationType: 'AMAZON_WAREHOUSE', warehouseId: 'ATX1' }, shipmentConfirmationId: 'FBA15' });
  if (path.endsWith('/transportationOptions') && method === 'GET') return reply(200, { transportationOptions: [{ transportationOptionId: 'T0', shipmentId: url.searchParams.get('shipmentId'), shippingSolution: 'AMAZON_PARTNERED_CARRIER', shippingMode: 'GROUND_SMALL_PARCEL', carrier: {} }, { transportationOptionId: 'T1', shipmentId: url.searchParams.get('shipmentId'), shippingSolution: 'USE_YOUR_OWN_CARRIER', shippingMode: 'GROUND_SMALL_PARCEL', carrier: { name: 'Self' } }] });
  if (path.endsWith('/selfShipAppointmentSlots') && method === 'GET') return reply(200, { selfShipAppointmentSlotsAvailability: { slots: Array.from({ length: F.slots }, (_, i) => ({ slotId: 'L' + (F.slots - i), slotTime: { startTime: `2027-01-0${F.slots - i}T05:00:00Z`, endTime: `2027-01-0${F.slots - i}T06:00:00Z` } })) } });
  if (path.endsWith('/schedule')) return reply(200, { selfShipAppointmentDetails: { appointmentId: 77, appointmentStatus: 'CONFIRMED' } });
  if (method !== 'GET') return reply(202, op());
  throw new Error('unexpected ' + method + ' ' + path);
};
let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : `\n        expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`}`); };
const fails = async (f: () => Promise<any>) => { try { await f(); return 'no error'; } catch (e: any) { return String(e.message); } };
const writes = () => calls.filter(c => c.method !== 'GET' && c.q.get('mode') !== 'VALIDATION_PREVIEW');

(async () => {
  const svc = require(B + '/src/modules/amazon/listings.service.ts');
  const pages = require(B + '/src/modules/amazon/pages.service.ts');
  const sh = require(B + '/src/modules/amazon/shipments.service.ts');
  const { saveSettings } = require(B + '/src/modules/amazon/store.ts');
  const db = (s: string, ...p: any[]) => pool.query(s, p);
  for (const t of ['amazon_shipments', 'amazon_listings', 'amazon_brands', 'amazon_sync_log', 'amazon_links', 'amazon_settings', 'imei_inventory', 'stock_levels', 'products', 'warehouses']) await db(`DELETE FROM ${t}`);
  await db(`INSERT INTO warehouses (id, code, name) VALUES ('w1','W1','Main')`);
  const prod = async (id: string, model: string, brand: string, qty: number, ean = id, mrp = 50000, cost = 30000) => {
    await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ($1,$2,$1,$3,$4,$6,$5)`, id, ean, model, brand, mrp, cost);
    await db(`INSERT INTO stock_levels ("productId","warehouseId",quantity) VALUES ($1,'w1',$2)`, id, qty);
  };
  await prod('NEO', 'Moto Edge 70 Neo 8/128GB (Pantone Milky Blue)', 'Motorola', 5, '840493632889');
  await prod('G77', 'Moto G77 Power 5G 4/128GB (Pantone Impenetrable)', 'Motorola', 7);
  await prod('MAG', 'Infinix Magpad Wireless Magnetic Charger (Gray)', 'Infinix', 11, '4894947017148', 999, 400);
  await prod('SONY', 'Sony MDR-EX15AP (Black)', 'Sony', 3, '4905524938258', 999, 300);
  await prod('OUT', 'Moto G99 4/64GB (Red)', 'Motorola', 0);
  const st = async (id: string) => (await svc.stock()).products.find((p: any) => p.productId === id);
  const H = 'item-name\tseller-sku\tprice\tquantity\tasin1\tproduct-id-type\tproduct-id\tfulfilment-channel\tstatus\n';
  const R1 = 'Motorola Edge 70 Neo 5G (Pantone Milky Blue, 8GB RAM, 128GB Storage) | 45W TurboPower\tMoto Edge 70 Neo 8/128GB (Milky Blue)\t36499\t\tB0HTVNCWYD\t1\tB0HTVNCWYD\tAMAZON_IN\tActive\n';
  const R2 = 'Motorola Moto g77 Power 5G (Pantone Impenetrable, 4GB RAM, 128GB Storage)\tMoto g77 Power black 4/128GB\t18899\t\tB0HJZK7W94\t1\tB0HJZK7W94\tAMAZON_IN\tActive\n';
  const R3 = 'Motorola Moto g77 Power 5G Pantone Impenetrable 4GB RAM 128GB\tg77 old\t18000\t\tB0OLD00000\t1\tB0OLD00000\tAMAZON_IN\tInactive\n';

  console.log('\nListings report, no Amazon connection:\n');
  check('before the report everything is "none", known=false', [(await st('NEO')).state, (await svc.stock()).known], ['none', false]);
  check('read', (await svc.importReport(H + R1 + R2 + R3)).listings, 3);
  check('only products in stock are shown', (await svc.stock()).products.length, 4);
  check('listed product found by name, memory and colour', [(await st('NEO')).state, (await st('NEO')).listing.asin], ['listed', 'B0HTVNCWYD']);
  check('live offer comes before the old one', [(await st('G77')).listing.asin, (await st('G77')).options.length], ['B0HJZK7W94', 2]);
  check('not listed', (await st('MAG')).state, 'none');
  check('one page → fixed; two pages → left for the admin', [...(await svc.sureMatches()).entries()].length, 1);
  check('only what was shown and ticked is fixed', [await svc.fixAll('u', [{ productId: 'G77', sku: 'g77 old' }]), await svc.fixAll('u', [{ productId: 'NEO', sku: 'Moto Edge 70 Neo 8/128GB (Milky Blue)' }])], [{ fixed: 0, changed: 1 }, { fixed: 1, changed: 0 }]);
  check('fixed', [(await st('NEO')).state, (await st('G77')).state], ['fixed', 'listed']);
  await svc.fixListing('G77', 'Moto g77 Power black 4/128GB', 'u');
  check('another product cannot take the same listing', /already used/.test(await fails(() => svc.fixListing('MAG', 'Moto g77 Power black 4/128GB', 'u'))), true);
  check('no calls to Amazon so far', calls.length, 0);
  await svc.setBrand('Sony', 'approval', 'need approval');
  check('brand answer set by hand', (await svc.brands()).find((b: any) => b.brand === 'Sony').status, 'approval');
  check('brand check needs the connection', /not connected/.test(await fails(() => pages.checkPages())), true);

  console.log('\nDraft shipment, no Amazon connection:\n');
  check('unfixed product refused', /Choose the Amazon listing/.test(await fails(() => sh.create({ items: [{ productId: 'MAG', quantity: 1 }] }, 'u'))), true);
  check('more than stock refused', /Not enough stock/.test(await fails(() => sh.create({ items: [{ productId: 'NEO', quantity: 6 }] }, 'u'))), true);
  const { id } = await sh.create({ items: [{ productId: 'NEO', quantity: 2 }, { productId: 'G77', quantity: 3 }] }, 'u');
  const get = async (i = id) => (await db(`SELECT * FROM amazon_shipments WHERE id=$1`, i)).rows[0];
  const until = async (step: string, i = id) => { for (let k = 0; k < 400; k++) { const s = await get(i); if (s.step === step) return s; await new Promise(r => setTimeout(r, 25)); } return get(i); };
  check('nearest warehouse in the list is the default', [(await get()).warehouse, (await get()).step], ['ATX1', 'draft']);
  check('address is asked for first', /address/.test(await fails(() => sh.plan(id))), true);
  await saveSettings({ address: { name: 'A', addressLine1: 'x', city: 'Chandigarh', stateOrProvinceCode: 'Chandigarh', postalCode: '160022', phoneNumber: '1' } });
  check('locked until live is allowed', [/not open yet/.test(await fails(() => sh.plan(id))), calls.length], [true, 0]);

  console.log('\nConnected. Finding pages, brands, new offer:\n');
  Object.assign(process.env, { AMAZON_CLIENT_ID: 'c', AMAZON_CLIENT_SECRET: 's', AMAZON_REFRESH_TOKEN: 'r', AMAZON_SELLER_ID: 'ME', AMAZON_ENV: 'production' });
  F.catalogue = [{ asin: 'B0WRONG0000', name: 'Infinix Note 40 5G (Titan Gold, 256 GB)', ean: '4894947017148' }, { asin: 'B0MAGPAD11', name: 'Infinix Magpad Wireless Magnetic Charger (Gray)' }, { asin: 'B0MAGPAD22', name: 'Infinix Magpad Magnetic Charger Gray' }];
  const f = await svc.findPages('MAG');
  check('barcode is tried first', !!calls.find(c => c.path.startsWith('/catalog')).q.get('identifiers'), true);
  F.catalogue.push({ asin: 'B0SONYEAN0', name: 'Sony MDR-EX15AP In-Ear Headphones with Mic (Black)', ean: '4905524938258' }); calls.length = 0;
  const e = await svc.findPages('SONY');
  check('right page by barcode → the name is not searched', [e.by, e.suggested, calls.filter(c => c.path.startsWith('/catalog')).length], ['ean', 'B0SONYEAN0', 1]);
  check('and by name when asked', (await svc.findPages('SONY', { by: 'name' })).by, 'name');
  check('first right page in Amazon\'s order is suggested, not the wrong one with our barcode', f.suggested, 'B0MAGPAD11');
  check('the wrong page carries a reason', !!f.results.find((r: any) => r.asin === 'B0WRONG0000').note, true);
  F.perm.B0MAGPAD22 = 'APPROVAL_REQUIRED';
  check('approval needed → no offer', /approval/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD22', price: 700, send: true, battery: 'none' }, 'u'))), true);
  check('above MRP refused', /MRP/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 1200, send: false, battery: 'none' }, 'u'))), true);
  check('no second listing on a page we already use', /already have a listing/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0HTVNCWYD', price: 700, send: false, battery: 'none' }, 'u'))), true);
  calls.length = 0;
  const pv = await svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, productType: 'CHARGER', send: false, battery: 'none' }, 'u');
  check('check only: valid, nothing written', [pv.valid, pv.sent, writes().length], [true, false, 0]);
  check('battery must be answered', /battery/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, send: false }, 'u'))), true);
  check('battery details are needed', /watt-hours/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, send: false, battery: 'inside', batteryInfo: { wh: 0, grams: 5, count: 1, cells: 1 } }, 'u'))), true);
  await svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, productType: 'CHARGER', send: false, battery: 'inside', batteryInfo: { wh: 5.5, grams: 30, count: 1, cells: 1 } }, 'u');
  check('impossible battery weight refused', /cannot come from/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, send: false, battery: 'inside', batteryInfo: { wh: 25.9, grams: 3.7, count: 1, cells: 1 } }, 'u'))), true);
  check('sending is locked', /locked/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, send: true, battery: 'none' }, 'u'))), true);
  process.env.AMAZON_ALLOW_LIVE = 'yes';
  check('below cost needs a yes', /below cost/.test(await fails(() => svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 300, send: true, battery: 'none' }, 'u'))), true);
  calls.length = 0;
  const of = await svc.offer({ productId: 'MAG', asin: 'B0MAGPAD11', price: 700, send: true, battery: 'none' }, 'u');
  const put = writes()[0];
  check('offer sent as FBA on that page', [of.sent, writes().length, put.body.requirements, put.body.attributes.merchant_suggested_asin[0].value, put.body.attributes.fulfillment_availability[0].fulfillment_channel_code, put.body.attributes.purchasable_offer[0].our_price[0].schedule[0].value_with_tax], [true, 1, 'LISTING_OFFER_ONLY', 'B0MAGPAD11', 'AMAZON_IN', 700]);
  check('and becomes the fixed listing', [(await st('MAG')).state, of.sku.length <= 40], ['fixed', true]);
  F.perm.B0HTVNCWYD = 'APPROVAL_REQUIRED';
  const checked = async (o: any) => { await pages.checkPages(o); for (let i = 0; i < 400 && (await svc.status()).checkingBrands; i++) await new Promise(r => setTimeout(r, 50)); };
  await checked({ brands: ['Motorola'], force: true });
  check('brand with both answers is "mixed"', (await svc.brands()).find((b: any) => b.brand === 'Motorola').status, 'mixed');
  F.perm.B0SONYEAN0 = 'APPROVAL_REQUIRED';
  await checked({});
  check('daily check: page found and its answer kept', [(await st('SONY')).page.asin, (await st('SONY')).page.permission, (await st('SONY')).page.openedAt], ['B0SONYEAN0', 'approval', null]);
  calls.length = 0; await checked({});
  check('not asked twice on one day', calls.length, 0);
  delete F.perm.B0SONYEAN0; await db(`UPDATE amazon_pages SET "checkedAt"=now()-interval '1 day'`); await checked({});
  check('Amazon opened it: noticed the next day', [(await st('SONY')).page.permission, !!(await st('SONY')).page.openedAt], ['ok', true]);
  const pr = require(B + '/src/modules/amazon/prices.service.ts'); F.prices = { B0SONYEAN0: 799 };
  for (const t of ['price_snapshots', 'price_watch_links', 'price_watch_group_products', 'price_watch_items', 'price_watch_settings']) await db(`DELETE FROM ${t}`);
  await db(`INSERT INTO price_watch_items (id, "productId", name, brand) VALUES ('W1','SONY','Sony MDR-EX15AP','Sony')`);
  await pr.readPrices();
  const snap = (await db(`SELECT price::float, status, "inStock", method FROM price_snapshots WHERE "itemId"='W1'`)).rows;
  check('Market Prices gets the price from the API', snap, [{ price: 799, status: 'ok', inStock: true, method: 'amazon-api' }]);
  check('and the product shows it', (await st('SONY')).page.price, 799);
  // A Market Prices product that is NOT in stock gets its Amazon page from the API too.
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('JBLOUT','6925281999994','JBLOUT','JBL Go 4 Portable Speaker (Blue)','JBL',2500,3999)`);
  await db(`INSERT INTO price_watch_items (id, "productId", name, brand) VALUES ('W2','JBLOUT','JBL Go 4','JBL')`);
  F.catalogue.push({ asin: 'B0JBLGO4BL', name: 'JBL Go 4 Portable Bluetooth Speaker (Blue)', ean: '6925281999994' });
  F.prices.B0JBLGO4BL = 3499;
  calls.length = 0;
  const cw = await pages.searchMissing({ onlyNew: true });
  const jblPage = (await db(`SELECT asin, verdict, "foundBy", permission FROM amazon_pages WHERE "productId"='JBLOUT'`)).rows[0];
  check('not-in-stock Market Prices product: page found by EAN through the API, no selling permission asked', [cw.found >= 1, jblPage, calls.some(c => c.path.endsWith('/restrictions'))],
    [true, { asin: 'B0JBLGO4BL', verdict: 'same', foundBy: 'ean', permission: null }, false]);
  calls.length = 0;
  check('searched once: not searched again while the page is known', [(await pages.searchMissing({ onlyNew: true })).checked, calls.filter(c => c.path.startsWith('/catalog')).length], [0, 0]);
  await pr.readPrices(['W2']);
  // (a read started by the page search may still be running: this one waits for it — Amazon's rate limit makes that a few seconds)
  for (let i = 0; i < 400 && !(await db(`SELECT 1 FROM price_snapshots WHERE "itemId"='W2'`)).rows.length; i++) await new Promise(r => setTimeout(r, 100));
  check('and Market Prices gets its Amazon price from the API', (await db(`SELECT price::float, method FROM price_snapshots WHERE "itemId"='W2' ORDER BY "fetchedAt" DESC LIMIT 1`)).rows, [{ price: 3499, method: 'amazon-api' }]);
  // Every run looks again for a page that is still missing.
  await db(`DELETE FROM price_watch_rejected`); await db(`DELETE FROM amazon_bank_offers`); await db(`DELETE FROM price_watch_settings WHERE key LIKE 'bankOffer%'`);
  await db(`INSERT INTO products (id, ean, sku, model, brand, "costPrice", "sellingPrice") VALUES ('JBLLATE','6925281999987','JBLLATE','JBL Clip 5 Portable Speaker (Red)','JBL',2500,4999)`);
  await db(`INSERT INTO price_watch_items (id, "productId", name, brand) VALUES ('W3','JBLLATE','JBL Clip 5','JBL')`);
  await pages.searchMissing({ ids: ['W3'] });
  const late = async () => (await db(`SELECT asin FROM amazon_pages WHERE "productId"='JBLLATE'`)).rows[0]?.asin ?? null;
  check('not on Amazon yet', await late(), null);
  F.catalogue.push({ asin: 'B0JBLCLIP5', name: 'JBL Clip 5 Portable Bluetooth Speaker (Red)', ean: '6925281999987' });
  check('asked a moment ago: not again', (await pages.searchMissing({ ids: ['W3'] })).checked, 0);
  await db(`UPDATE amazon_pages SET "searchedAt"=now()-interval '3 hours'`);
  await pages.searchMissing();
  check('the next run finds it', await late(), 'B0JBLCLIP5');
  await db(`UPDATE amazon_pages SET "searchedAt"=now()-interval '3 hours'`);
  await db(`INSERT INTO price_watch_rejected ("itemId",store,url) VALUES ('W3','amazon','https://www.amazon.in/dp/B0JBLCLIP5')`);
  F.catalogue.push({ asin: 'B0JBLCLIPR', name: 'JBL Clip 5 Portable Bluetooth Speaker (Red)', ean: '6925281999987' });
  await pages.searchMissing();
  check('a page removed as wrong is replaced by another one', await late(), 'B0JBLCLIPR');

  // Bank offers: pasted once, worked out on every Amazon price until the last day.
  const bank = require(B + '/src/modules/pricewatch/amazonOffers.ts'), pw = require(B + '/src/modules/pricewatch/pricewatch.service.ts');
  const read = await bank.read('10% instant discount up to ₹1,250 on SBI Credit Card. Minimum purchase value ₹3,000\nFlat ₹200 Instant Discount on HDFC Bank Credit Card. Min purchase value ₹1,000');
  check('pasted text understood', read.map((o: any) => [o.bank, o.percent, o.amount, o.maxDiscount, o.minTxn]), [['SBI Card', 10, null, 1250, 3000], ['HDFC Bank', null, 200, null, 1000]]);
  const dayFrom = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  check('no last day: refused', /last day/.test(await fails(() => bank.save(read[0], 'u'))), true);
  const { id: sbi } = await bank.save({ ...read[0], brands: ['jbl'], endsOn: dayFrom(0) }, 'u');
  const amazonOf = async (id: string) => { pw.forgetList(); const l = (await pw.listItems()).find((i: any) => i.id === id).stores.amazon.latest; return [l.price, l.effectivePrice, l.bestOffer, l.offers.length]; };
  check('shown on a price already read, on its last day', await amazonOf('W2'), [3499, 3149, '₹350 off · SBI Card · Credit Card', 1]);
  check('not on another brand', await amazonOf('W1'), [799, null, null, 0]);
  await bank.save({ ...read[1], itemId: 'W2', endsOn: dayFrom(5) }, 'u');
  check('the better one leads', await amazonOf('W2'), [3499, 3149, '₹350 off · SBI Card · Credit Card', 2]);
  await bank.save({ ...read[0], brands: ['JBL'], endsOn: dayFrom(-1) }, 'u', sbi);
  check('ended: gone by itself', await amazonOf('W2'), [3499, 3299, '₹200 off · HDFC Bank · Credit Card', 1]);
  await bank.save({ ...read[0], startsOn: dayFrom(1), endsOn: dayFrom(3) }, 'u', sbi);
  check('not before its first day', (await amazonOf('W2'))[3], 1);
  check('ended ones stay in the list for renewal', (await bank.list()).length, 2);

  // Offers read from bank websites: complete ones are used at once, others wait for one OK.
  await db(`DELETE FROM amazon_bank_offers`);
  check('websites are off unless switched on', [await bank.ingest([{ name: 'SBI Card', ok: true, offers: [{ bank: 'SBI Card' }] }]), await bank.sites()], [{ added: 0, renewed: 0, skipped: 0, off: true }, false]);
  await bank.setSites(true);
  const web = (o: any) => ({ bank: 'SBI Card', cardType: 'Credit Card', offerType: 'instant_discount', mode: 'Full swipe', percent: 10, amount: null, maxDiscount: 300, minTxn: 3000, tiers: [{ min: 3400, off: 50 }, { min: 9000, off: 500 }], startsOn: null, endsOn: dayFrom(1), url: 'https://www.sbicard.com/x', ask: null, summary: 's', ...o });
  const kotak = web({ bank: 'Kotak', percent: 7.5, maxDiscount: null, tiers: [], ask: 'the page does not say the most it gives' });
  const third = web({ bank: 'HDFC Bank', percent: null, maxDiscount: null, minTxn: null, tiers: [{ min: 1000, off: 100 }], ask: 'from SaveMoneyIndia' });
  const feed = (o: any = {}) => [{ name: 'SaveMoneyIndia', ok: true, offers: [third, web({ percent: 9, ask: 'x' })] }, { name: 'SBI Card', ok: true, offers: [web(o)] }, { name: 'Kotak', ok: true, offers: [kotak] }, { name: 'RBL Bank', ok: false, error: 'the page answered 503', offers: [] }];
  check('read from the web: SBI from the bank itself only', await bank.ingest(feed()), { added: 3, renewed: 0, skipped: 0 });
  check('complete one used at once, with its extra amount', await amazonOf('W2'), [3499, 3149, '₹350 off · SBI Card · Credit Card · Full swipe', 1]);
  const all = async () => Object.fromEntries((await bank.list()).map((o: any) => [o.bank, o]));
  check('the others wait', [(await all())['Kotak'].status, (await all())['HDFC Bank'].status, (await pw.status()).offersToOk], ['wait', 'wait', 2]);
  await bank.answer((await all())['HDFC Bank'].id, false); await bank.answer((await all())['Kotak'].id, true);
  check('OK given: used', (await amazonOf('W2'))[3], 2);
  await db(`UPDATE amazon_bank_offers SET "endsOn"=CURRENT_DATE - 2`);
  check('month over: none', (await amazonOf('W2'))[3], 0);
  check('same terms again next month: no question asked again', [await bank.ingest(feed()), (await all())['Kotak'].status, (await all())['HDFC Bank'] ?? null, (await amazonOf('W2'))[3]], [{ added: 0, renewed: 3, skipped: 0 }, 'on', null, 2]);
  await bank.ingest(feed({ maxDiscount: 100 }));
  check('terms changed on the bank page: the old one ends', await amazonOf('W2'), [3499, 3237, '₹262 off · Kotak · Credit Card · Full swipe', 2]);
  await bank.ingest([{ name: 'SBI Card', ok: false, error: 'x', offers: [] }, { name: 'Kotak', ok: true, offers: [web({ percent: 90 })] }]);
  check('a page not read or misread changes nothing', (await amazonOf('W2'))[3], 2);
  await bank.remove((await all())['Kotak'].id); await bank.ingest(feed());
  check('deleted: does not come back', (await all())['Kotak'] ?? null, null);
  await db(`DELETE FROM amazon_bank_offers`);
  const list3 = [{ name: 'SaveMoneyIndia', ok: true, offers: [{ ...third, third: true }, web({ bank: 'HSBC', ask: 'certain cards', third: false })] }];
  await bank.ingest(list3);
  check('deals site: asked first', [(await all())['HDFC Bank'].status, (await all())['HSBC'].status], ['wait', 'wait']);
  await bank.trust(true);
  check('trusted: used, but not the one for certain cards', [(await all())['HDFC Bank'].status, (await all())['HSBC'].status], ['on', 'wait']);
  await bank.ingest([{ ...list3[0], offers: [{ ...third, third: true, tiers: [{ min: 1000, off: 120 }] }] }]);
  check('and new ones at once', await amazonOf('W2'), [3499, 3379, '₹120 off · HDFC Bank · Credit Card · Full swipe', 1]);
  await bank.setSites(false);
  check('switched off: nothing from websites is used', [(await amazonOf('W2'))[3], (await bank.list()).length, (await pw.status()).offersToOk], [0, 0, 0]);
  check('EMI offer refused', /full-payment/.test(await fails(() => bank.save({ bank: 'SBI Card', mode: 'EMI', percent: 10, endsOn: dayFrom(2) }, 'u'))), true);
  check('EMI left out of pasted text', (await bank.read('10% instant discount up to ₹1,250 on SBI Credit Card EMI Trxn. Minimum purchase value ₹3,000\nFlat ₹200 Instant Discount on HDFC Bank Credit Card. Min purchase value ₹1,000')).map((o: any) => o.bank), ['HDFC Bank']);

  // Coupons and deals inside Amazon's own price answer.
  const { netOffer } = require(B + '/src/modules/amazon/client.ts');
  const promo = (promotionType: string, savings: any) => ({ promotionType, promotionSavings: savings });
  const at = (amount: number, ...promotions: any[]) => netOffer({ listingPrice: { amount }, promotions });
  check('plain price', at(1000), { price: 1000, before: null, coupon: null });
  check('coupon in rupees', at(1000, promo('COUPON', { discount: { type: 'AMOUNT_OFF', amountOff: { amount: 100 } }, discountedPrice: { amount: 900 } })), { price: 1000, before: null, coupon: { off: 100, percent: null } });
  check('coupon in percent', at(1999, promo('COUPON', { discount: { type: 'PERCENTAGE_OFF', percentOff: 5 } })), { price: 1999, before: null, coupon: { off: 100, percent: 5 } });
  check('deal lowers the price itself', at(1000, promo('DEAL', { discountedPrice: { amount: 850 } })), { price: 850, before: 1000, coupon: null });
  check('deal already in the price: not taken off twice', at(850, promo('DEAL', { discount: { type: 'PERCENTAGE_OFF', percentOff: 15 }, discountedPrice: { amount: 850 } })), { price: 850, before: null, coupon: null });
  check('buy-2 offers and unbelievable ones do not count', at(1000, promo('BASKET_BUILDING', { discount: { percentOff: 10 } }), promo('COUPON', { discount: { amountOff: { amount: 900 } } }), promo('DEAL', { discountedPrice: { amount: 10 } })), { price: 1000, before: null, coupon: null });
  F.promos = { B0JBLGO4BL: [promo('COUPON', { discount: { type: 'AMOUNT_OFF', amountOff: { amount: 200 } }, discountedPrice: { amount: 3299 } })] };
  F.failPrices = 1;   // the first call fails for these pages: they are asked again
  await pr.readPrices(['W2']);
  check('coupon shown on Market Prices, after a page that failed once', [await amazonOf('W2'), F.failPrices], [[3499, 3299, '₹200 off · Coupon', 1], 0]);
  await bank.save({ bank: 'HDFC Bank', cardType: 'Credit Card', mode: 'Full swipe', amount: 300, endsOn: dayFrom(2), itemId: 'W2' }, 'u');
  check('a bigger bank offer leads, both listed', await amazonOf('W2'), [3499, 3199, '₹300 off · HDFC Bank · Credit Card · Full swipe', 2]);
  delete F.promos;

  process.env.AMAZON_ALLOW_LIVE = 'listings';
  check('"listings" opens listings, not shipments', [(await svc.status()).listingAllowed, (await svc.status()).liveAllowed], [true, false]);
  process.env.AMAZON_ALLOW_LIVE = 'yes';

  console.log('\nShipment, step by step:\n');
  calls.length = 0; F.opFail = 'ERROR: Moto Edge 70 Neo 8/128GB (Milky Blue) does not require labelOwner but SELLER was assigned. Accepted values: [NONE]';
  await sh.plan(id);
  check('double click does nothing twice', /worked on|another step/.test(await fails(() => sh.plan(id))), true);
  const a = await until('boxes');
  check('label owner corrected from Amazon\'s answer, then planned', calls.filter(c => c.method === 'POST' && c.path.endsWith('/inboundPlans')).map(c => c.body.items[0].labelOwner), ['SELLER', 'NONE']);
  check('chosen warehouse is asked for', calls.find(c => c.method === 'POST' && c.path.endsWith('/placementOptions'))!.body.customPlacement[0].warehouseId, 'ATX1');
  check('cheapest placement taken, nothing confirmed yet', [a.state.placementOptionId, calls.some(c => c.path.endsWith('/confirmation'))], ['PO1', false]);
  const N = 'Moto Edge 70 Neo 8/128GB (Milky Blue)', G = 'Moto g77 Power black 4/128GB';
  const box = (n: number, g: number, more = {}) => ({ shipmentId: 'S1', count: 1, length: 30, width: 20, height: 20, weight: 3, items: [{ sku: N, quantity: n }, { sku: G, quantity: g }], ...more });
  check('boxes must add up', /must be equal/.test(await fails(() => sh.boxes(id, [box(2, 2)]))), true);
  check('box sizes are needed', /Fill in/.test(await fails(() => sh.boxes(id, [box(2, 3, { weight: 0 })]))), true);
  await sh.boxes(id, [box(2, 3)]); await until('ready');
  check('waits for the admin before the final step', [calls.some(c => c.path.endsWith('/confirmation')), (await get()).step], [false, 'ready']);
  F.die = '/confirmation';
  check('unclear answer: not sent again by itself, goes back with the reason', [/not certain/.test(await fails(() => sh.confirm(id))), calls.filter(c => c.path.endsWith('/confirmation')).length, (await get()).step], [true, 1, 'ready']);
  F.die = null;
  await sh.confirm(id);
  const t = await until('transport');
  check('FBA number noted, only own transport offered', [t.state.parts[0].confirmationId, t.state.transport.S1.map((o: any) => o.id)], ['FBA15', ['T1']]);
  check('can no longer be cancelled here', /Seller Central/.test(await fails(() => sh.cancel(id))), true);
  check('unknown transport refused', /Choose how/.test(await fails(() => sh.transport(id, { S1: 'T0' }))), true);
  await sh.transport(id, { S1: 'T1' });
  const sl = await until('slots');
  check('earliest time first', sl.state.slots.S1.map((o: any) => o.slotId), ['L1', 'L2', 'L3']);
  await sh.book(id, 'S1', 'L1');
  check('booked', [(await get()).step, (await get()).state.booked.S1.appointmentId], ['booked', 77]);
  check('ERP stock untouched', (await st('NEO')).stock, 5);

  console.log('\nOther cases:\n');
  F.split = true;
  const two = await sh.create({ items: [{ productId: 'NEO', quantity: 1 }, { productId: 'G77', quantity: 1 }], warehouse: 'ldx1' }, 'u');
  await sh.plan(two.id); const b2 = await until('boxes', two.id);
  check('Amazon splits it in two: both parts shown', b2.state.parts.map((p: any) => p.items.length), [1, 1]);
  await sh.cancel(two.id);
  check('cancelled before the final step, on Amazon too', [(await get(two.id)).step, calls.some(c => c.path.endsWith('/cancellation'))], ['cancelled', true]);
  F.split = false;
  const three = await sh.create({ items: [{ productId: 'NEO', quantity: 1 }], warehouse: 'DEL5' }, 'u');
  F.opFail = 'Warehouse DEL5 is not available for this seller'; F.opPolls = 0;
  await sh.plan(three.id); await new Promise(r => setTimeout(r, 1500));
  check('Amazon refuses the warehouse → back to draft with why', [(await get(three.id)).step, /DEL5/.test((await get(three.id)).problem)], ['draft', true]);
  await sh.setWarehouse(three.id, 'LDX1');
  check('another warehouse can be tried', (await get(three.id)).warehouse, 'LDX1');
  await db(`UPDATE amazon_shipments SET step='confirming', state='{"planId":"P1","ops":[]}' WHERE id=$1`, three.id);
  await sh.list(); await new Promise(r => setTimeout(r, 300));
  check('server stopped mid-step → not repeated, admin told', [(await get(three.id)).step, /interrupted/.test((await get(three.id)).problem)], ['ready', true]);

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  await pool.end(); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
