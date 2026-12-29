// Read-only: what can the cloud runner read for Portronics?
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const P = o => console.log('PROBE ' + JSON.stringify(o));
for (const u of ['https://www.portronics.com/products.json?limit=250&page=1','https://www.portronics.com/products.json?limit=250&page=2','https://www.portronics.com/products.json?limit=250&page=5']) {
  const r = await context.request.get(u).catch(e => ({ status: () => e.message, text: async () => '' }));
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch {}
  P({ u, s: r.status(), n: j?.products?.length, ex: j?.products?.slice(0, 3).map(p => ({ t: p.title, h: p.handle, v: p.variants.slice(0, 3).map(v => [v.title, v.sku, v.price, v.compare_at_price, v.available]) })), head: j ? undefined : t.slice(0, 200) });
}
const page = await context.newPage();
for (const u of ['https://www.flipkart.com/search?q=portronics', 'https://www.flipkart.com/search?q=portronics%20toad%2023&page=1', 'https://www.flipkart.com/search?q=POR%202341', 'https://blinkit.com/s/?q=portronics']) {
  await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(e => P({ u, e: e.message.slice(0, 100) }));
  await sleep(5000);
  const d = await page.evaluate(() => ({ title: document.title, txt: document.body.innerText.slice(0, 500), cards: [...document.querySelectorAll('[data-id]')].slice(0, 4).map(c => ({ txt: c.innerText.slice(0, 250), titles: [...c.querySelectorAll('[title]')].map(e => e.title).slice(0, 3), href: c.querySelector('a[href*="/p/"]')?.href })), n: document.querySelectorAll('[data-id]').length })).catch(e => ({ e: e.message }));
  P({ u, ...d });
}
await browser.close();
