// Listing test: read a store page the way New listings does (SITES = [{store, url, name}]); prints a summary.
process.env.SCRAPER_TEST = '1';
const { launch, readListing } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const j of LIST) {
  const r = await readListing(context, { store: j.store, url: j.url, name: j.name, brand: j.brand }).catch(e => ({ ok: false, error: e.message }));
  console.log('PROBE ' + JSON.stringify({ ok: r.ok, error: r.error, title: r.title, family: r.family, showcase: r.showcase, images: (r.images || []).length,
    variants: (r.variants || []).map(v => ({ colour: v.colour, ram: v.ram, storage: v.storage, price: v.price, mrp: v.mrp, inStock: v.inStock, n: v.images.length, img0: v.images[0] })) }));
}
await browser.close();
