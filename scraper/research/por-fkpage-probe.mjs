process.env.SCRAPER_TEST = '1';
const { launch, openPage, readPage } = await import('../index.mjs');
const { browser, context } = await launch();
for (const u of JSON.parse(process.env.SITES)) {
  const page = await context.newPage(); await openPage(page, u); await new Promise(r => setTimeout(r, 2500));
  const html = await page.content(); const txt = await page.evaluate(() => document.body.innerText);
  const near = (t, re) => [...t.matchAll(re)].slice(0, 4).map(m => t.slice(Math.max(0, m.index - 60), m.index + 160));
  const r = await page.evaluate(readPage, 'flipkart').catch(e => ({ e: e.message }));
  console.log('PROBE ' + JSON.stringify({ u, h: near(html, /Model (Number|Name)|"model/gi), t: near(txt, /Model (Number|Name)|Model ID/gi), por: near(html, /POR[- ]?\d{3,4}/gi).slice(0, 3), r: { price: r.price, mrp: r.mrp, inStock: r.inStock, title: r.title }, url: page.url() }));
}
await browser.close();
