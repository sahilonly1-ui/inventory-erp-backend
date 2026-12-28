// Flipkart: price and stock as the scraper reads them for the showroom pincode, next to what the
// page itself shows a customer with that pincode (SITES = [{url, name, brand}]).
process.env.SCRAPER_TEST = '1';
const { launch, scrapeStore } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const it of LIST) {
  const r = await scrapeStore(context, { itemId: 't', name: it.name, brand: it.brand, variant: null, stores: [] }, { store: 'flipkart', url: it.url, locked: true }).catch(e => ({ err: e.message }));
  const c = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
  const p = await c.newPage();
  await p.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded' }).catch(() => {}); await p.waitForTimeout(3000);
  const u = new URL(it.url);
  await p.evaluate(async pageUri => { await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-User-Agent': navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile' }, body: JSON.stringify({ pageUri, locationContext: { pincode: '160022' }, isReloadRequest: true }) }); }, u.pathname + u.search).catch(() => {});
  await p.goto(it.url, { waitUntil: 'domcontentloaded' }).catch(() => {}); await p.waitForTimeout(6000);
  const seen = await p.evaluate(() => { const t = document.body.innerText; const i = t.search(/delivery details/i); return { p: (t.match(/₹[\d,]+/g) || []).slice(0, 4).join(' '), d: i < 0 ? t.slice(0, 80) : t.slice(i, i + 170).replace(/\n/g, '¶'), btn: (t.match(/^(Buy now|Add to cart|Notify me|Sold out|Out of stock|Currently unavailable|Coming soon)[^\n]*/gim) || []).slice(0, 4).join('|') }; }).catch(e => e.message);
  console.log('PROBE ' + it.name + ' ' + JSON.stringify({ price: r.price, mrp: r.mrp, inStock: r.inStock, pin: r.pincode, note: r.note, offers: r.offers?.length, err: r.err }) + ' SEEN ' + JSON.stringify(seen));
  await c.close();
}
await browser.close();
