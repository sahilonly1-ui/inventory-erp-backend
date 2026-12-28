import * as M from '../modules/shopify/listing.meta';
/** Run: npx ts-node --transpile-only src/__tests__/shopifyRules.test.ts */
import { websiteQuantity, decidePrice, usableStatus, compareAtFor, brandKey, PriceInput } from '../modules/shopify/rules';
import { suggest, isExact, norm, VariantLite } from '../modules/shopify/match';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}`);
  if (!ok) console.log(`        expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('\nWebsite stock:\n');
check('ERP 3, no open orders → 3', websiteQuantity(3, 0), 3);
check('ERP 3, 1 unit in an open website order → 2', websiteQuantity(3, 1), 2);
check('never negative', websiteQuantity(1, 4), 0);
check('ERP 0 → 0', websiteQuantity(0, 0), 0);
check('bad numbers count as 0', websiteQuantity(NaN, NaN), 0);
check('fractions rounded down', websiteQuantity(2.9, 0), 2);

const base: PriceInput = { current: 20000, market: 19500, marketStatus: 'ok', marketAgeHours: 2, mrp: 24999, cost: 17000, maxAgeHours: 36 };
console.log('\nPrice decisions:\n');
check('a small drop is held (every drop needs approval)', decidePrice(base).action, 'hold');
check('a ₹1 drop is held', decidePrice({ ...base, market: 19999 }).action, 'hold');
check('a small rise applies', decidePrice({ ...base, market: 20001 }).action, 'apply');
check('rounded to the rupee', (decidePrice({ ...base, market: 19499.6 }) as any).price, 19500);
check('same price → nothing', decidePrice({ ...base, market: 20000 }).action, 'none');
check('suspect reading is skipped', decidePrice({ ...base, marketStatus: 'suspect' }).action, 'skip');
check('error reading is skipped', decidePrice({ ...base, marketStatus: 'error' }).action, 'skip');
check('no reading is skipped', decidePrice({ ...base, marketStatus: null, market: null }).action, 'skip');
check('price 0 is skipped', decidePrice({ ...base, market: 0 }).action, 'skip');
check('old reading is skipped', decidePrice({ ...base, marketAgeHours: 40 }).action, 'skip');
check('rise above MRP applies (no approval for rises)', decidePrice({ ...base, market: 25999 }).action, 'apply');
check('below cost is held', decidePrice({ ...base, market: 16999 }).action, 'hold');
check('store out of stock: website price kept', [decidePrice({ ...base, market: 19000, marketInStock: false }).action, decidePrice({ ...base, market: 23500, marketInStock: false }).action], ['skip', 'skip']);
check('store out of stock, setting on: a LOWER price is neither applied nor sent for approval', [decidePrice({ ...base, market: 19000, marketInStock: false, followOutOfStock: true }).action, decidePrice({ ...base, market: 12000, marketInStock: false, followOutOfStock: true }).action], ['skip', 'skip']);
check('store out of stock, "follow out-of-stock prices" on: a rise is applied and says so', [decidePrice({ ...base, market: 23500, marketInStock: false, followOutOfStock: true }).action, /out of stock/.test(decidePrice({ ...base, market: 23500, marketInStock: false, followOutOfStock: true }).reason)], ['apply', true]);
check('big drop is held', decidePrice({ ...base, market: 16900, cost: 10000 }).action, 'hold');
check('big rise applies (no approval for rises)', decidePrice({ ...base, market: 23500 }).action, 'apply');
check('big drop is held', decidePrice({ ...base, current: 23500, market: 19000 }).action, 'hold');
check('no website price yet is held', decidePrice({ ...base, current: null }).action, 'hold');
check('no cost/MRP in ERP: a drop is still held', decidePrice({ ...base, mrp: null, cost: null, market: 19000 }).action, 'hold');

console.log('\nCompare-at price:\n');
check('MRP above price shows MRP', compareAtFor(19500, 24999), 24999);
check('MRP equal to price shows none', compareAtFor(24999, 24999), null);
check('no MRP shows none', compareAtFor(19500, null), null);

console.log('\nBrand keys:\n');
check('case and spaces ignored', brandKey('  OnePlus  '), 'oneplus');
check('Ai+ kept as typed', brandKey('Ai+'), 'ai+');

console.log('\nMatching suggestions:\n');
const V = (id: string, sku: string, displayName: string, vendor: string, barcodes: string[] = []): VariantLite => ({ variantId: id, sku, displayName, productTitle: displayName, vendor, barcodes });
const variants = [
  V('v1', 'Marshall Motif 2 A.N.C Ture Wireless Headphones ( Black)', 'Marshall Motif II ANC – Black', 'Marshall'),
  V('v2', 'JBL PartyBox 320 (Black)', 'JBL Partybox 320 Portable Bluetooth Speaker (Black) - Black', 'JBL', ['1200130008801']),
  V('v3', 'JBL Party Box Club 120 (Black)', 'JBL Partybox 120 Speaker - Black', 'JBL'),
  V('v4', 'Samsung Galaxy S25 256GB (Black)', 'Samsung Galaxy S25 256GB - Black', 'Samsung'),
];
check('punctuation ignored in names', norm('A.N.C ( Black)'), 'anc black');
check('same name as website SKU is exact', suggest({ id: 'p', model: 'Marshall Motif 2 A.N.C Ture Wireless Headphones (Black)', sku: 'x', brand: 'Marshall' }, variants)[0], { variantId: 'v1', score: 99, why: 'same name as website SKU' });
check('same EAN is exact', suggest({ id: 'p', model: 'Something else', sku: 'x', brand: 'JBL', ean: '1200130008801' }, variants)[0].variantId, 'v2');
check('320 is never matched to 120 as exact', suggest({ id: 'p', model: 'JBL PartyBox 120 (Black)', sku: 'x', brand: 'JBL' }, variants).filter(isExact).length, 0);
check('numbers that differ lower the score', (suggest({ id: 'p', model: 'JBL PartyBox 320 (Black)', sku: 'y', brand: 'JBL' }, variants.filter(v => v.variantId !== 'v2')).find(s => s.variantId === 'v3')?.score ?? 0) < 45, true);
check('similar but not same name is suggested, not exact', suggest({ id: 'p', model: 'Samsung Galaxy S25 5G 256GB Black', sku: 'z', brand: 'Samsung' }, variants).map(s => isExact(s)), [false]);
check('other brands never suggested', suggest({ id: 'p', model: 'Galaxy S25 256GB Black', sku: 'z', brand: 'Apple' }, variants).length, 0);
check('same words in a different punctuation still count as exact', suggest({ id: 'p', model: 'Samsung Galaxy S25 256GB Black', sku: 'z', brand: 'Samsung' }, variants).map(s => [s.variantId, isExact(s)])[0], ['v4', true]);

const go3 = [
  V('red', 'JBL GO3 Portable Bluetooth Speaker (Red)', 'JBL GO3 - Red', 'JBL', ['6925281975691']),
  V('green', 'JBL GO3 Portable Bluetooth Speaker (Green)', 'JBL GO3 - Green', 'JBL', ['6925281975691']),
  V('ip', 'iPhone15-128-blk', 'Apple iPhone 15 - 128GB / Black', 'Apple', ['195949035937']),
];
check('EAN + matching colour is exact', suggest({ id: 'p', model: 'Apple iPhone 15 (128GB, Black)', sku: 'x', brand: 'Apple', ean: '195949035937' }, go3).filter(isExact).map(s => s.variantId), ['ip']);
check('EAN on the wrong colour is not exact', suggest({ id: 'p', model: 'JBL Go 3 (Green)', sku: 'x', brand: 'JBL', ean: '6925281975691' }, go3).filter(isExact).map(s => s.variantId), ['green']);
check('EAN with a different storage is not exact', suggest({ id: 'p', model: 'Apple iPhone 15 (256GB, Black)', sku: 'x', brand: 'Apple', ean: '195949035937' }, go3).filter(isExact).length, 0);

console.log('\nFlipkart price needs the showroom pincode:\n');
{
  const base = { current: 12999, marketAgeHours: 1, marketInStock: true, followOutOfStock: true, mrp: 16999, cost: 5000, maxAgeHours: 36 };
  check('a lower price without pincode is not used', decidePrice({ ...base, market: 8999, marketStatus: usableStatus('flipkart', 'ok', null) }).action, 'skip');
  check('a higher price without pincode is not used', decidePrice({ ...base, market: 15999, marketStatus: usableStatus('flipkart', 'ok', null) }).action, 'skip');
  check('another pincode is not used', usableStatus('flipkart', 'ok', '110001'), 'no_pincode');
  check('read for 160022 is used', usableStatus('flipkart', 'ok', '160022'), 'ok');
  check('other stores unaffected', usableStatus('amazon', 'ok', null), 'ok');
}

console.log('\nNew listings:\n');
const L = require('../modules/shopify/listing.rules');
check('colour from brackets', L.colourOf('Ai+ Nova 2 5G 6/128GB (Blue)'), 'Blue');
check('colour skips storage', L.colourOf('Apple iPhone 15 (128GB, Black)'), 'Black');
check('two bracket parts', L.colourOf('Ai+ Nova 2 Ultra 5G 8/128GB (Without Buds) (Blue)'), 'Without Buds · Blue');
check('option values unique', L.optionValues(['X (Blue)', 'X (Black)', 'X']), ['Blue', 'Black', 'Standard']);
check('repeated colour falls back to full name', L.optionValues(['X 4/64 (Blue)', 'X 4/64 (With Buds) (Blue)', 'Y (Blue)']), ['X 4/64 (Blue)', 'With Buds · Blue', 'Y (Blue)']);
check('identical names numbered', L.optionValues(['Z', 'Z']), ['Z', 'Z (2)']);
check('valid EAN-13', L.validBarcode('8906202670732'), true);
check('bad check digit refused', L.validBarcode('8906202670733'), false);
check('internal code refused', L.validBarcode('ABC123'), false);
check('price ok', L.newListingPrice({ price: 14999, status: 'ok', ageHours: 2, maxAgeHours: 36, mrp: 17999, cost: 13000 }), { ok: true, price: 14999 });
check('price above MRP refused', L.newListingPrice({ price: 18999, status: 'ok', ageHours: 2, maxAgeHours: 36, mrp: 17999, cost: 13000 }).ok, false);
check('price below cost refused', L.newListingPrice({ price: 12000, status: 'ok', ageHours: 2, maxAgeHours: 36, mrp: 17999, cost: 13000 }).ok, false);
check('old price refused', L.newListingPrice({ price: 14999, status: 'ok', ageHours: 40, maxAgeHours: 36, mrp: null, cost: null }).ok, false);
check('suspect price refused', L.newListingPrice({ price: 14999, status: 'suspect', ageHours: 1, maxAgeHours: 36, mrp: null, cost: null }).ok, false);
check('description escapes HTML and skips price rows', L.descriptionHtml(['<b>6 GB</b> RAM'], { Display: '6.7"', Price: '1' }, ''), '<h3>Highlights</h3><ul><li>&lt;b&gt;6 GB&lt;/b&gt; RAM</li></ul><h3>Specifications</h3><table><tr><th>Display</th><td>6.7&quot;</td></tr></table>');
check('images: https only, no logos, unique', L.cleanImages(['http://a/x.jpg', 'https://a/logo.png', 'https://a/1.jpg', 'https://a/1.jpg?v=2', 'https://a/2.webp']), ['https://a/1.jpg', 'https://a/2.webp']);

console.log('\nWhole-model listings:\n');
check('mem 6/128GB', L.memOf('Ai+ Nova 2 5G 6/128GB (Blue)'), { ram: 6, storage: 128 });
check('mem (128GB, Black)', L.memOf('Apple iPhone 15 (128GB, Black)'), { ram: null, storage: 128 });
check('mem 12GB RAM 256GB', L.memOf('Samsung S24 12GB RAM 256GB (Grey)'), { ram: 12, storage: 256 });
check('mem 8+256', L.memOf('Moto Edge 50 8+256GB (Green)'), { ram: 8, storage: 256 });
check('mem 1TB', L.memOf('iPhone 16 Pro (1TB, Black)'), { ram: null, storage: 1024 });
check('family name', L.familyName('Ai+ Nova 2 5G 6/128GB (Blue)'), 'Ai+ Nova 2 5G');
check('family name with brackets', L.familyName('Apple iPhone 15 (128GB, Black)'), 'Apple iPhone 15');
check('same family across variants', L.familyKey('Ai+', 'Ai+ Nova 2 5G 4/64GB (Black)') === L.familyKey('Ai+', 'Ai+ Nova 2 5G 6/128GB (Blue)'), true);
check('Neo is another model', L.familyKey('Ai+', 'Ai+ Nova 2 Neo 5G 4/128GB (Black)') === L.familyKey('Ai+', 'Ai+ Nova 2 5G 4/128GB (Black)'), false);
check('colour Black ~ Midnight Black', L.colourScore('Black', 'Midnight Black'), 2);
check('colour Blue ≠ Green', L.colourScore('Blue', 'Green'), 0);
check('mem label', L.memLabel(6, 128), '6 GB RAM + 128 GB');
check('handle', L.handleOf('Ai+ Nova 2 5G'), 'ai-plus-nova-2-5g');
check('taxonomy smartphone', L.taxonomyTerm('Smartphone'), 'Smart Phones');
check('taxonomy earbuds', L.taxonomyTerm('EarBuds'), 'Headphones');
const pv = (colour: string, ram: number, storage: number, price: number | null) => ({ colour, ram, storage, price, mrp: null, inStock: true, images: [`https://x/${colour}-${ram}-${storage}.jpg`] });
const page = [pv('Black', 4, 64, 13999), pv('Blue', 4, 64, 13999), pv('Blue', 6, 128, 14999), pv('Pink', 6, 128, null)];
const erp = [{ id: 'e1', model: 'Ai+ Nova 2 5G 6/128GB (Blue)', ean: '8906202670732', mrp: 17999, cost: 13000, stock: 1 }];
const plan = L.planVariants(erp, page, 36);
check('plan: ERP variant matched to its page variant', plan.ok && plan.variants.find((v: any) => v.erpId === 'e1'), { erpId: 'e1', mem: '6 GB RAM + 128 GB', colour: 'Blue', price: 14999, compareAt: 17999, qty: 1, sku: 'Ai+ Nova 2 5G 6/128GB (Blue)', barcode: '8906202670732', image: 'https://x/Blue-6-128.jpg', existingVariantId: null });
check('plan: all variants, smallest first, others with 0 stock', plan.ok && plan.variants.map((v: any) => [v.colour, v.mem, v.qty, v.price]), [['Black', '4 GB RAM + 64 GB', 0, 13999], ['Blue', '4 GB RAM + 64 GB', 0, 13999], ['Blue', '6 GB RAM + 128 GB', 1, 14999]]);
check('plan: variant without a price left out with a note', plan.ok && plan.notes.some((n: string) => /Pink/.test(n)), true);
check('plan: unsafe ERP price stops the listing', L.planVariants([{ ...erp[0], mrp: 14000 }], page, 36).ok, false);
check('plan: ERP product not on the page still listed (Market Prices price)', (() => { const r = L.planVariants([{ id: 'e2', model: 'Ai+ Nova 2 5G 8/256GB (Gold)', ean: null, mrp: 20000, cost: 15000, stock: 2, marketPrice: { price: 17999, status: 'ok', ageHours: 3 } }], page, 36); const g = r.ok && r.variants.find((v: any) => v.erpId === 'e2'); return !!g && g.colour === 'Gold' && g.price === 17999 && g.qty === 2; })(), true);
check('MRP for a colour not in the ERP comes from the Product Master of the same RAM/storage', plan.ok && plan.variants.map((v: any) => [v.colour, v.mem, v.compareAt]), [['Black', '4 GB RAM + 64 GB', null], ['Blue', '4 GB RAM + 64 GB', null], ['Blue', '6 GB RAM + 128 GB', 17999]]);
check('… so Pink 6/128 (not in ERP) shows the ERP MRP', (() => { const r = L.planVariants(erp, [...page.slice(0, 3), pv('Pink', 6, 128, 14999)], 36); return r.ok && r.variants.find((v: any) => v.colour === 'Pink')?.compareAt; })(), 17999);
const plan2 = L.planVariants(erp, [...page.slice(0, 3).map((p: any) => ({ ...p, mrp: p.storage === 64 ? 16999 : null })), pv('Pink', 6, 128, 14999)], 36, 'Ai+ Nova 2 5G');
check('every variant has a SKU in the ERP style (even sold-out ones)', plan2.ok && plan2.variants.map((v: any) => v.sku), ['Ai+ Nova 2 5G 4/64GB (Black)', 'Ai+ Nova 2 5G 4/64GB (Blue)', 'Ai+ Nova 2 5G 6/128GB (Blue)', 'Ai+ Nova 2 5G 6/128GB (Pink)']);
check('every variant has its MRP as compare-at (store MRP when the ERP has none)', plan2.ok && plan2.variants.map((v: any) => v.compareAt), [16999, 16999, 17999, 17999]);
check('missing MRP is reported', plan.ok && plan.notes.some((n: string) => /no MRP/.test(n)), true);
check('SKU without RAM', M.skuFor('Apple iPhone 15', null, 128, 'Black'), 'Apple iPhone 15 (128GB, Black)');
const metaRows: [string, string][] = [['Display Size', '17.13 cm (6.745 inch)'], ['Display Type', 'HD+ IPS LCD'], ['Operating System', 'Android 15'], ['Processor Brand', 'Unisoc'], ['Primary Camera', '50MP + 0.08MP'], ['Secondary Camera', '8MP'], ['Battery Capacity', '5000 mAh'], ['Network Type', '5G, 4G VoLTE'], ['SIM Type', 'Dual Sim'], ['Expandable Storage', '1 TB'], ['Audio Jack', '3.5 mm']];
const sm = Object.fromEntries(M.specsMetafields({ category: 'Smartphone', rows: metaRows, title: 'Ai+ Nova 2 5G', highlights: ['IP54 splash proof'], mems: [{ ram: 4, storage: 64 }, { ram: 6, storage: 128 }] }).map((m: any) => [m.key, m.value]));
check('specs filters filled from store page', [sm.ram, sm.storage, sm.screen_size, sm.display_type, sm.os, sm.processor, sm.rear_camera_setup, sm.rear_camera, sm.front_camera, sm.battery, sm.network, sm.water_resistance, sm.expandable_storage, sm.headphone_jack],
  ['["4 GB","6 GB"]', '["64 GB","128 GB"]', '6.5 - 6.7 inch', 'LCD', 'Android 15', 'Unisoc', 'Dual Camera', '50 MP', '8 MP', '5000 - 5999 mAh', '5G', 'IP54', 'Yes', 'Yes']);
const ent = { 'shopify--color-pattern': [{ id: 'c1', label: 'Black' }, { id: 'c2', label: 'Mist Blue' }], 'shopify--operating-system': [{ id: 'o1', label: 'Android' }], 'shopify--data-network': [{ id: 'n5', label: '5G' }, { id: 'n4', label: '4G' }], 'shopify--sim-card-capability': [{ id: 's2', label: 'Dual' }], 'shopify--cosmetic-condition': [{ id: 'new', label: 'New' }] };
const cm = Object.fromEntries(M.categoryMetafields({ category: 'Smartphone', rows: metaRows, title: 'Ai+ Nova 2 5G', colours: ['Midnight Black', 'Mist Blue', 'Gold'], entries: ent }).map((m: any) => [m.key, JSON.parse(m.value)]));
check('category fields use only existing store entries', cm, { 'color-pattern': ['c1', 'c2'], 'cosmetic-condition': ['new'], 'operating-system': ['o1'], 'data-network': ['n5', 'n4'], 'sim-card-capability': ['s2'] });
check('base colours of marketing names', ['Midnight Black', 'Mist Blue', 'Lavender', 'Titanium Grey', 'Sage Green', 'Cosmic Orange'].map(c => M.baseColour(c)?.base), ['Black', 'Blue', 'Purple', 'Gray', 'Green', 'Orange']);
const wants = Object.fromEntries(M.categoryWants({ category: 'Smartphone', rows: [...metaRows, ['Battery Type', 'Lithium Polymer']], title: 'Ai+ Nova 2 5G', colours: ['Black', 'Sage Green'] }).map((w: any) => [w.key, w.values.map((v: any) => v.base ? `${v.label}>${v.base}` : v.label)]));
check('category wants for a phone', wants, { 'color-pattern': ['Black>Black', 'Sage Green>Green'], 'cosmetic-condition': ['New'], 'operating-system': ['Android'], 'data-network': ['5G', '4G', 'LTE'], 'sim-card-capability': ['Dual'], 'power-source': ['Rechargeable'], 'battery-technology': ['Lithium-ion polymer (LiPo)'], 'removable-storage-formats-supported': ['microSD'] });
const cheap = L.planVariants([{ id: 'a', model: 'Apple iPhone 14 (128GB, Midnight)', ean: null, mrp: 69900, cost: 63010, stock: 1, marketPrice: null, existingVariantId: null },
  { id: 'b', model: 'Apple iPhone 14 (128GB, Blue)', ean: null, mrp: 69900, cost: 63010, stock: 0, marketPrice: null, existingVariantId: null }],
  [{ colour: 'Midnight', ram: null, storage: 128, price: 54900, mrp: null, inStock: true, images: [] }, { colour: 'Blue', ram: null, storage: 128, price: 54900, mrp: null, inStock: true, images: [] }], 36, 'Apple iPhone 14');
check('below cost: every variant listed for approval, nothing made', cheap.ok === false && [(cheap as any).approval?.codes, (cheap as any).approval?.items.length], [['below_cost'], 2]);
const cheapOk = L.planVariants([{ id: 'a', model: 'Apple iPhone 14 (128GB, Midnight)', ean: null, mrp: 69900, cost: 63010, stock: 1, marketPrice: null, existingVariantId: null }],
  [{ colour: 'Midnight', ram: null, storage: 128, price: 54900, mrp: null, inStock: true, images: [] }], 36, 'Apple iPhone 14', ['below_cost']);
check('below cost accepted: listed at the store price', cheapOk.ok && cheapOk.variants[0].price, 54900);
check('stale price can never be accepted', L.newListingPrice({ price: 100, status: 'ok', ageHours: 99, maxAgeHours: 36, mrp: null, cost: 200, allow: ['below_cost'] }).ok, false);
check('no store price asks to list at MRP', (L.newListingPrice({ price: null, status: null, ageHours: null, maxAgeHours: 36, mrp: 69900, cost: 60000 }) as any).code, 'no_price');
check('no store price accepted → MRP', L.newListingPrice({ price: null, status: null, ageHours: null, maxAgeHours: 36, mrp: 69900, cost: 60000, allow: ['no_price'] }), { ok: true, price: 69900, atMrp: true });
check('no store price and no MRP: asks', (L.newListingPrice({ price: null, status: 'error', ageHours: null, maxAgeHours: 36, mrp: null, cost: 60000 }) as any).code, 'no_price');
check('no store price and no MRP accepted: left out', (L.newListingPrice({ price: null, status: 'error', ageHours: null, maxAgeHours: 36, mrp: null, cost: 60000, allow: ['no_price'] }) as any).leaveOut, true);
{
  const LP = require('../modules/shopify/match').linkProblem;
  check('memory written storage-first is read right', L.memOf('Nothing Phone (4a) Pro - 128GB + 8GB RAM / Silver'), { ram: 8, storage: 128 });
  check('right variant: no problem', [LP('Ai+ Nova 2 5G 4/64GB (Black)', 'Ai+ Nova 2 5G - 4 GB RAM + 64 GB / Black', null), LP('Samsung Galaxy A17 5G (Blue, 128 GB) (8 GB RAM)', 'Samsung Galaxy A17 5G - 8GB/128GB / Blue', null), LP('Galaxy S25 (Titanium Grey, 256GB)', 'Galaxy S25 - 256GB / Titanium Gray', null)], [null, null, null]);
  check('other storage flagged', /storage differs/.test(LP('Ai+ Nova 2 5G 6/128GB (Black)', 'Ai+ Nova 2 5G - 4 GB RAM + 64 GB / Black', null)), true);
  check('other RAM flagged', /RAM differs/.test(LP('Galaxy A17 8/128GB (Blue)', 'Galaxy A17 - 6GB/128GB / Blue', null)), true);
  check('marketing colour names with the same base colour are fine', [LP('Boat Stone 135 Bluetooth Speaker (Space Grey)', 'Boat Stone 135 Portable Wireless Speaker - Grey', 'Boat Stone 135 Bluetooth Speaker (Grey)'),
    LP('Boat Rockerz 650 Pro Wireless Headphone (Silver Frost)', 'Boat Rockerz 650 Pro Bluetooth Over Ear Headphones with Mic - Silver', null), LP('Boat Stone 358 Pro Bluetooth Speaker (Raging Black)', 'Boat Stone 358 Pro Bluetooth Speaker - Black', null)], [null, null, null]);
  check('different base colour still flagged, with the full colour name', LP('Boat Stone 358 Pro Bluetooth Speaker (Groovy Grey)', 'Boat Stone 358 Pro Bluetooth Speaker - Ice Melt', null), 'colour "Groovy Grey" (Gray) but the website item is Blue');
  check('other colour flagged', /colour "blue"/i.test(LP('Galaxy A17 8/128GB (Blue)', 'Galaxy A17 - 8GB/128GB / Black', null)), true);
}
{
  const { websiteMrp } = require('../modules/shopify/rules');
  check('price under ERP MRP → ERP MRP', websiteMrp(17999, 18999, 24999), { mrp: 18999, from: 'erp' });
  check('price above ERP MRP → the store page MRP', websiteMrp(22999, 18999, 24999), { mrp: 24999, from: 'store' });
  check('store MRP not believable (below price / far above) → none', [websiteMrp(22999, 18999, 21999).mrp, websiteMrp(13999, 12999, 104999).mrp], [null, null]);
}
check('SEO description ≤160', M.seoDescription('Ai+ Nova 2 5G', ['6000 mAh Battery', '50MP Camera', '4 GB RAM | 64 GB ROM']).length <= 160, true);
check('spec labels readable', [L.specLabel('ramStorage'), L.specLabel('os'), L.specLabel('frontCamera'), L.specLabel('Display')], ['RAM & Storage', 'OS', 'Front Camera', 'Display']);
check('RAM/storage row left out when several variants', /RAM/.test(L.descriptionHtml([], { ramStorage: '4GB RAM, 64GB', display: '6.7' }, '', { manyVariants: true })), false);
const storeSpecs = L.cleanSpecs([{ group: 'Display Features', rows: [['Display Size', '17.13 cm (6.745 inch)'], ['Price', '₹13,999']] }, { group: 'Memory & Storage Features', rows: [['Internal Storage', '64 GB'], ['RAM', '4 GB'], ['Expandable Storage', '1 TB']] }, { group: 'General', rows: [['Color', 'Black'], ['Model Name', 'Nova 2 5G']] }]);
check('store specs cleaned (no prices)', storeSpecs[0].rows, [['Display Size', '17.13 cm (6.745 inch)']]);
const dsc = L.listingDescription({ highlights: ['6000 mAh Battery'], storeSpecs, erpSpecs: { os: 'Android' }, fallback: '', manyVariants: true, manyColours: true });
check('description: Key Features + store specs by section', [/>Key Features<\/h3>/.test(dsc), />Display Features<\/p>/.test(dsc), /Android/.test(dsc)], [true, true, false]);
check('variant-only rows left out when the listing has several', [/Internal Storage|<th>RAM<\/th>|<th>Color<\/th>/.test(dsc), /Expandable Storage/.test(dsc)], [false, true]);
check('spec cards: label/value rows in a table, styled inline', [/<table style="[^"]*border-collapse/.test(dsc), /<th scope="row" style="[^"]*">Display Size<\/th><td style="[^"]*">17\.13 cm/.test(dsc)], [true, true]);
check('RAM/ROM highlight left out when several variants', /64 GB ROM/.test(L.listingDescription({ highlights: ['4 GB RAM | 64 GB ROM', '6000 mAh Battery'], storeSpecs, erpSpecs: null, fallback: '', manyVariants: true })), false);
check('ERP specs used only when the store has none', /Android/.test(L.listingDescription({ highlights: [], storeSpecs: [], erpSpecs: { os: 'Android' }, fallback: '', manyVariants: false })), true);
check('tags', L.tagsFor('Ai+', 'Smartphone', 'Ai+ Nova 2 5G', [{ mem: '6 GB RAM + 128 GB', colour: 'Blue' }]), ['Ai+', 'Smartphone', 'Ai+ Nova 2 5G', '5G', '6 GB RAM', '128 GB', 'Blue']);
check('images: same picture from rukminim1/2 or other size counted once', L.cleanImages(['https://rukminim1.flixcart.com/image/832/832/a/x.jpg', 'https://rukminim2.flixcart.com/image/416/416/a/x.jpg']).length, 1);

console.log(failures ? `\n${failures} FAILED\n` : '\nAll passed\n');
process.exit(failures ? 1 : 0);
