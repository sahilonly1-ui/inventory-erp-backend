// Flipkart: stock as the scraper reads it, with the showroom pincode (SITES = [{url, name, brand}]).
process.env.SCRAPER_TEST = '1';
const { launch, scrapeStore } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const it of LIST) {
  const page0 = null;
  const r = await scrapeStore(context, { itemId: 't', name: it.name, brand: it.brand, variant: null, stores: [] }, { store: 'flipkart', url: it.url, locked: true }).catch(e => ({ err: e.message }));
  console.log('PROBE ' + JSON.stringify({ name: it.name, status: r.status, price: r.price, inStock: r.inStock, why: r.stockWhy, note: r.note, keys: Object.keys(r).join(','), err: r.err }));
}
await browser.close();
