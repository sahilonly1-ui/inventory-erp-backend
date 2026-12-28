// Which location do Reliance and Croma use in the scraper's own browser, and what does it read? (SITES = [{store,url,name,brand}])
process.env.SCRAPER_TEST = '1';
const { launch, scrapeStore } = await import('../index.mjs');
const { browser, context } = await launch();
for (const it of JSON.parse(process.env.SITES || '[]')) {
  const r = await scrapeStore(context, { itemId: 't', name: it.name, brand: it.brand, variant: null, stores: [] }, { store: it.store, url: it.url, locked: true }).catch(e => ({ err: e.message }));
  const p = await context.newPage(); await p.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}); await p.waitForTimeout(7000);
  const seen = await p.evaluate(() => { const t = document.body.innerText; return { pins: [...new Set(t.match(/\b[1-9]\d{5}\b/g) || [])].slice(0, 4), un: (t.match(/[^\n]*(unavailable online|not available for|deliver(y|ed)? (by|at)|out of stock)[^\n]*/gi) || []).slice(0, 3).map(x => x.slice(0, 80)) }; }).catch(e => e.message);
  await p.close();
  console.log('PROBE ' + it.store + ' ' + it.name + ' ' + JSON.stringify({ price: r.price, inStock: r.inStock, status: r.status, err: r.err }) + ' SEEN ' + JSON.stringify(seen));
}
await browser.close();
