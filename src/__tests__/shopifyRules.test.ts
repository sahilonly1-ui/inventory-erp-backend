/** Run: npx ts-node --transpile-only src/__tests__/shopifyRules.test.ts */
import { websiteQuantity, decidePrice, compareAtFor, brandKey, PriceInput } from '../modules/shopify/rules';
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

const base: PriceInput = { current: 20000, market: 19500, marketStatus: 'ok', marketAgeHours: 2, mrp: 24999, cost: 17000, maxChangePct: 15, maxAgeHours: 36 };
console.log('\nPrice decisions:\n');
check('clean small change applies', decidePrice(base).action, 'apply');
check('rounded to the rupee', (decidePrice({ ...base, market: 19499.6 }) as any).price, 19500);
check('same price → nothing', decidePrice({ ...base, market: 20000 }).action, 'none');
check('suspect reading is skipped', decidePrice({ ...base, marketStatus: 'suspect' }).action, 'skip');
check('error reading is skipped', decidePrice({ ...base, marketStatus: 'error' }).action, 'skip');
check('no reading is skipped', decidePrice({ ...base, marketStatus: null, market: null }).action, 'skip');
check('price 0 is skipped', decidePrice({ ...base, market: 0 }).action, 'skip');
check('old reading is skipped', decidePrice({ ...base, marketAgeHours: 40 }).action, 'skip');
check('above MRP is held', decidePrice({ ...base, market: 25999 }).action, 'hold');
check('below cost is held', decidePrice({ ...base, market: 16999 }).action, 'hold');
check('big drop is held', decidePrice({ ...base, market: 16900, cost: 10000 }).action, 'hold');
check('big rise is held', decidePrice({ ...base, market: 23500 }).action, 'hold');
check('no website price yet is held', decidePrice({ ...base, current: null }).action, 'hold');
check('no cost/MRP in ERP: only the % limit applies', decidePrice({ ...base, mrp: null, cost: null, market: 19000 }).action, 'apply');
check('exactly at the limit applies', decidePrice({ ...base, market: 17000, cost: 0 }).action, 'apply');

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

console.log(failures ? `\n${failures} FAILED\n` : '\nAll passed\n');
process.exit(failures ? 1 : 0);
