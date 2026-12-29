import assert from 'node:assert/strict';
import { dates, axis, sbi, headline, hsbc, deals, complete } from './bankOffers.mjs';
// Page texts as they stood on 30-Dec-2026 (shortened).
assert.deepEqual(dates('31st December 2026 | December 31, 2026 | 15 Nov’26 – 31 Dec’26 | 31-01-2027 | 31 Feb 2027'), ['2026-12-31', '2026-12-31', '2026-11-15', '2026-12-31', '2027-01-31']);

const A = `10% instant discount up to ₹1,250 on Amazon\nValid Till: 31st December 2026\nAbout the Offer\n10% instant discount up to ₹1,250 on Axis Bank credit card EMI transactions on Amazon.\nThe offer is not valid on Axis Bank RuPay credit card transactions done via UPI and Corporate or Commercial credit cards.`;
const [a] = axis(A, 'u');
assert.deepEqual([a.bank, a.cardType, a.mode, a.percent, a.maxDiscount, a.endsOn, a.ask], ['Axis Bank', 'Credit Card', 'EMI', 10, 1250, '2026-12-31', null]);
assert.match(axis(A.replaceAll('up to ₹1,250 ', ''), 'u')[0].ask, /most it gives/);
assert.match(axis(A.replaceAll('10% instant', 'Up to 10% instant'), 'u')[0].ask, /differs by product/);
assert.deepEqual(axis('Page not found', 'u'), []);

const S = `Summary\n10% Instant Discount at Amazon.in/ Amazon India Mobile App (on select products) per the below table:\nBase Offers\nApplicable Categories\nMinimum Transaction Value (Rs)\nMaximum Discount per card EMI Trxn (Rs)\nMaximum Discount per card per reset (Rs)\n15 Nov’26 – 31 Dec’26\nHome, Kitchen, Furniture\n5000\n500\nRs 1000\nAll other categories\n5000\n1000\nBonus Offers\nBonus Offer 1*\nAdditional Instant Discount of Rs 250 on a single transaction worth Rs 14,990 and above\nBonus Offer 5*\nAdditional Instant Discount of Rs 1000 on a single transaction worth Rs 49,990 and above\nOffer is applicable only on EMI transactions.`;
const [s] = sbi(S, 'u');
assert.deepEqual([s.mode, s.percent, s.minTxn, s.maxDiscount, s.startsOn, s.endsOn, s.ask, s.tiers], ['EMI', 10, 5000, 1000, '2026-11-15', '2026-12-31', null, [{ off: 250, min: 14990 }, { off: 1000, min: 49990 }]]);
assert.match(sbi(S.replace('Offer is applicable only on EMI transactions.', ''), 'u')[0].ask, /different limits/);
assert.deepEqual(sbi('10% Instant Discount at Amazon.in', 'u'), []);

const [k] = headline('Kotak')('Amazon\nGet 7.5% Instant Discount on Kotak Mahindra Bank Credit card EMI only\nOffer Period: Valid Till 31 December 2026\nCustomers must make a transaction of ₹10,000 or above in the Fashion, Mobiles', 'u');
assert.deepEqual([k.percent, k.mode, k.minTxn, k.endsOn], [7.5, 'EMI', 10000, '2026-12-31']); assert.match(k.ask, /most it gives/);
const [r] = headline('RBL Bank')('Get Upto 10% Discount On EMI Transactions\nCredit Card\nAmazon\nExpiry date:\nDecember 31, 2026\nOffer Validity - December 01, 2026 to December 31, 2026', 'u');
assert.deepEqual([r.startsOn, r.endsOn, r.mode], ['2026-12-01', '2026-12-31', 'EMI']); assert.match(r.ask, /differs by product/);
const [h] = hsbc('Offer valid until 30 November 2026.\nAmazon\nEnjoy 20% off, up to INR3,000, when you spend INR10,000 or more.\nT&Cs apply (PDF)\nOffer valid until 31 December 2026.\nCleartrip\nEnjoy 20% off', 'u');
assert.deepEqual([h.percent, h.maxDiscount, h.minTxn, h.endsOn], [20, 3000, 10000, '2026-12-31']); assert.match(h.ask, /certain cards/);

const d = deals(`• Rs. 25 Cashback on Rs. 100+: Collect Now\n• SBI Debit Cards – Rs. 50 off on Rs. 1000+\n• Indian Credit Cards – 10% off upto Rs. 2000 on Rs. 2499+\n• HDFC Credit Cards EMI – 6 Months+ – Rs. 1000 off on Rs. 15000+, Rs. 2000 off on Rs. 30000+\n• HDFC Credit Cards EMI – 9 Months+ – Rs. 1250 off on Rs. 15000+\n• Axis Credit Cards EMI – 10% off upto Rs. 1250 on Rs. 4990+\n• Axis Credit Cards EMI – Rs. 250 off on Rs. 19990+, Rs. 500 off on Rs. 24990+`, 'u', { title: 'Year End', till: '2027-01-02' });
assert.deepEqual(d.map(o => [o.bank, o.cardType, o.mode, o.percent, o.maxDiscount, o.minTxn, o.tiers.length]), [
  ['SBI Card', 'Debit Card', null, null, null, null, 1], ['Indian Bank', 'Credit Card', null, 10, 2000, 2499, 0], ['HDFC Bank', 'Credit Card', 'EMI', null, null, null, 2], ['Axis Bank', 'Credit Card', 'EMI', 10, 1250, 4990, 2]]);
assert.ok(d.every(o => /SaveMoneyIndia/.test(o.ask)));
assert.ok(d.every(o => o.third));
const L = deals('• Kotak Credit Cards EMI – 7.5% off upto Rs. 1500 on Rs. 10000+\n• HSBC Credit Cards – 20% off upto Rs. 3000 on Rs. 10000+\n• J&K Mastercard Credit Cards – 10% off upto Rs. 1500 on Rs. 3000+', 'u', { title: 'x', till: '2027-01-02' });
assert.deepEqual(L.map(o => [o.bank, o.third]), [['Kotak', true], ['HSBC', false], ['J&K Mastercard', true]]);
const [k2] = complete([k], L);
assert.deepEqual([k2.maxDiscount, k2.minTxn, k2.endsOn, k2.ask], [1500, 10000, '2026-12-31', null]);
assert.equal(complete([{ ...k, percent: 5 }], L)[0].ask, k.ask);       // they do not agree
assert.equal(complete([h], L)[0].ask, h.ask);                          // certain cards only: still asked
console.log('bank offers ok');
