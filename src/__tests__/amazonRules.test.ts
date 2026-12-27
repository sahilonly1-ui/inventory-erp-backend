/** Run: npx ts-node --transpile-only src/__tests__/amazonRules.test.ts */
import { amazonQuantity, channelOf, decideStock, openUnits, tooManyZeros, validBarcode } from '../modules/amazon/rules';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}`);
  if (!ok) console.log(`        expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('\nQuantity:\n');
check('5 in ERP, 1 open order, 1 kept back → 3', amazonQuantity(5, 1, 1), 3);
check('never negative', amazonQuantity(1, 1, 1), 0);
check('last piece is kept back', amazonQuantity(1, 0, 1), 0);
check('bad numbers count as 0', amazonQuantity(NaN, 0, 0), 0);

console.log('\nWho ships it:\n');
check('DEFAULT = merchant', channelOf([{ fulfillmentChannelCode: 'DEFAULT' }]), 'merchant');
check('AMAZON_IN = FBA', channelOf([{ fulfillmentChannelCode: 'AMAZON_IN' }]), 'fba');
check('both = FBA (never written)', channelOf([{ fulfillmentChannelCode: 'DEFAULT' }, { fulfillmentChannelCode: 'AMAZON_IN' }]), 'fba');
check('nothing = unknown', channelOf([]), 'unknown');

console.log('\nDecision:\n');
const b = { erpSellable: 5, openOrders: 0, buffer: 1, current: 2 as number | null };
check('merchant, differs → set', decideStock({ ...b, channel: 'merchant' }), { action: 'set', target: 4 });
check('merchant, same → none', decideStock({ ...b, current: 4, channel: 'merchant' }), { action: 'none' });
check('FBA → skip', decideStock({ ...b, channel: 'fba' }).action, 'skip');
check('unknown → skip', decideStock({ ...b, channel: 'unknown' }).action, 'skip');

console.log('\nOpen orders:\n');
const o = (st: string, by: string, items: any[]) => ({ fulfillment: { fulfillmentStatus: st, fulfilledBy: by }, orderItems: items });
const i = (sku: string, ordered: number, f?: any) => ({ product: { sellerSku: sku }, quantityOrdered: ordered, fulfillment: f });
check('adds up unshipped, ignores shipped, cancelled and FBA', [...openUnits([
  o('UNSHIPPED', 'MERCHANT', [i('A', 2)]), o('PENDING', 'MERCHANT', [i('A', 1)]),
  o('PARTIALLY_SHIPPED', 'MERCHANT', [i('B', 3, { quantityFulfilled: 1, quantityUnfulfilled: 2 })]),
  o('SHIPPED', 'MERCHANT', [i('A', 9)]), o('CANCELLED', 'MERCHANT', [i('A', 9)]), o('UNSHIPPED', 'AMAZON', [i('A', 9)]),
])], [['A', 3], ['B', 2]]);

console.log('\nMany listings going to zero:\n');
const z = (n: number) => Array.from({ length: n }, () => ({ from: 3, to: 0 }));
check('6 of 10 → stop', tooManyZeros(z(6), 10), true);
check('4 of 10 → fine', tooManyZeros(z(4), 10), false);
check('6 of 100 → fine', tooManyZeros(z(6), 100), false);

console.log('\nBarcodes:\n');
check('good EAN-13', validBarcode('4006381333931'), true);
check('good UPC-A', validBarcode('036000291452'), true);
check('wrong check digit', validBarcode('4006381333932'), false);
check('in-house code', validBarcode('ACC-101'), false);

console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
if (failures) process.exit(1);
