// Flipkart: where on the page a price comes from (SITES = [{url, name, brand}]) — first visit, no location.
process.env.SCRAPER_TEST = '1';
const { launch, scrapeStore } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const it of LIST) {
  const r = await scrapeStore(context, { itemId: 't', name: it.name, brand: it.brand, variant: null, stores: [] }, { store: 'flipkart', url: it.url, locked: true }).catch(e => ({ err: e.message }));
  console.log('PROBE read ' + JSON.stringify({ name: it.name, status: r.status, price: r.price, mrp: r.mrp, text: r.priceText, inStock: r.inStock, title: r.title, note: r.note, err: r.err }));
  const c2 = await browser.newContext({ locale: 'en-IN', viewport: { width: 1366, height: 900 } });
  const p = await c2.newPage(); await p.goto(it.url, { waitUntil: 'domcontentloaded' }).catch(() => {}); await p.waitForTimeout(6000);
  const d = await p.evaluate(() => {
    const t = document.body.innerText; const near = s => { const i = t.indexOf(s); return i < 0 ? null : t.slice(Math.max(0, i - 130), i + 60).replace(/\n/g, '¶'); };
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map(x => (x.textContent.match(/"price":\s*"?[\d.]+/g) || []).join()).join('|');
    const h = document.documentElement.innerHTML;
    return { title: document.title, prices: (t.match(/₹[\d,]+/g) || []).slice(0, 14).join(' '), ld, ppd: (h.match(/"ppd":\{[^}]*\}/) || [])[0], loc: near('elivery details') , sel: near('Seller'), pin: (h.match(/"pincode":"?\d{6}/g) || []).slice(0, 3).join(), head: t.slice(0, 700).replace(/\n/g, '¶') };
  });
  console.log('PROBE page ' + JSON.stringify(d));
  await c2.close();
}
await browser.close();
