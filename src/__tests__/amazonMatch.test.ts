import { describe, it, expect } from 'vitest';
import { judge, ListingIndex, parseReport } from '../modules/amazon/match';

const v = (model: string, brand: string, name: string, sku = '', ean?: [string, string]) => judge({ model, brand, ean: ean?.[0] }, { name, sku, ean: ean?.[1] }).verdict;
const NEO = 'Motorola Edge 70 Neo 5G (Pantone Milky Blue, 8GB RAM, 128GB Storage) | 6.8-inch 144Hz | 45W TurboPower Charger | Android 16';

describe('same product or not', () => {
  it('matches how the shop names its SKUs', () => {
    expect(v('Moto Edge 70 Neo 8/128GB (Pantone Milky Blue)', 'Motorola', NEO, 'Moto Edge 70 Neo 8/128GB (Milky Blue)')).toBe('same');
    expect(v('OPPO Reno 16C 5G 8/256GB (Violet)', 'OPPO', 'OPPO Reno 16 C 5G 8GB+256GB Twilight Violet', 'OPPO Reno 16C 5G 8/256GB (Violet)')).toBe('same');
    expect(v('Jbl Tune 310C USB-C Wired Headphone (Black) (JBLT310CBLK)', 'JBL', 'JBL Tune 310 Wired in Ear Type C Headphones (Black)', 'JBL Tune 310 Wired (Black)', ['1200130011146', '1200130011146'])).not.toBe('no');
  });
  it('another model, memory or colour is refused', () => {
    expect(v('Moto Edge 70 8/128GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Pro 8/128GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Neo 8/256GB (Milky Blue)', 'Motorola', NEO)).toBe('no');
    expect(v('Moto Edge 70 Neo 8/128GB (Red)', 'Motorola', NEO)).toBe('no');
    expect(v('Samsung A26 5G 8/128GB (White)', 'Samsung', 'Samsung Galaxy A56 5G (Awesome White, 8GB, 128GB)')).toBe('no');
  });
  it('a barcode on the wrong Amazon page is only a "maybe", with the reason', () => {
    const r = judge({ model: 'Infinix Magpad Wireless Magnetic Charger (Gray)', brand: 'Infinix', ean: '4894947017148' }, { name: 'Infinix Note 40 5G (Titan Gold, 256 GB) (8 GB RAM)', ean: '4894947017148' });
    expect(r.verdict).toBe('maybe'); expect(r.problem).toBeTruthy();
  });
  it('leading zeros in a barcode do not matter', () => {
    expect(judge({ model: 'Moto Edge 70 Neo 8/128GB (Milky Blue)', brand: 'Motorola', ean: '840493632889' }, { name: NEO, ean: '0840493632889' }).byBarcode).toBe(true);
  });
  it('colour not named by Amazon → maybe', () => {
    expect(v('Moto Edge 70 Neo 8/128GB (Blue)', 'Motorola', 'Motorola Edge 70 Neo 5G (8GB RAM, 128GB Storage)')).toBe('maybe');
  });
});

describe('finding listings quickly', () => {
  it('700 products against 3,000 listings', () => {
    const list = Array.from({ length: 3000 }, (_, i) => ({ sku: `Moto G${i % 90} Power ${4 + (i % 3) * 4}/${128 * (1 + (i % 2))}GB (${['Black', 'Blue', 'Green'][i % 3]})`, name: `Motorola Moto G${i % 90} Power 5G`, asin: `B0${i}` }));
    const t = Date.now(); const ix = new ListingIndex(list);
    let n = 0; for (let i = 0; i < 700; i++) n += ix.find({ model: `Moto G${i % 90} Power 4/128GB (Black)`, brand: 'Motorola' }).length;
    expect(n).toBeGreaterThan(0); expect(Date.now() - t).toBeLessThan(6000);
  });
});

describe('listings report', () => {
  const H = 'item-name\titem-description\tlisting-id\tseller-sku\tprice\tquantity\topen-date\tproduct-id-type\tasin1\tproduct-id\tfulfilment-channel\tstatus';
  it('reads SKUs, ASINs, EANs, FBA and status', () => {
    const r = parseReport(`\uFEFF${H}\r\n${NEO}\tx\t1\tMoto Edge 70 Neo 8/128GB (Milky Blue)\t36499\t\t26/12/2026\t4\tB0HTVNCWYD\t0840493632889\tAMAZON_IN\tActive\r\nOther\t\t2\tS2\t1,299.00\t4\t\t1\tB0AAAAAAAA\tB0AAAAAAAA\tDEFAULT\tInactive\r\n`);
    expect(r.full).toBe(true);
    expect(r.rows[0]).toEqual({ sku: 'Moto Edge 70 Neo 8/128GB (Milky Blue)', name: NEO, asin: 'B0HTVNCWYD', ean: '0840493632889', price: 36499, quantity: null, channel: 'fba', status: 'Active' });
    expect(r.rows[1]).toMatchObject({ price: 1299, quantity: 4, channel: 'merchant', ean: null });
  });
  it('refuses another file', () => { expect(() => parseReport('a\tb\n1\t2')).toThrow(/not a listings report/); });
});
