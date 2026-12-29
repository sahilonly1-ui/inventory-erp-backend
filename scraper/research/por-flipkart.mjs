// Read-only: search each Portronics model on Flipkart, print the result cards. SITES = [shard, shards]
process.env.SCRAPER_TEST = '1';
import fs from 'node:fs';
const { launch } = await import('../index.mjs');
const [shard, shards] = JSON.parse(process.env.SITES || '[0,1]');
const all = JSON.parse(fs.readFileSync(new URL('./por-products.json', import.meta.url)));
const qs = new Set();
const KIND = { Cables: 'cable', 'Power Adapters': 'charger', 'Power Banks': 'power bank', Mouse: 'mouse', 'USB Hubs': 'usb hub', 'Car Chargers': 'car charger', 'Wireless Chargers': 'wireless charger' };
for (const p of all) {
  qs.add(`portronics ${p.model} ${KIND[p.cat] || ''}`.replace(/[^\w.+ -]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase());
  if (['Cables', 'Power Adapters'].includes(p.cat)) for (const c of p.por.match(/\d{3,4}/g) || []) qs.add(`portronics por ${c}`);
}
const list = [...qs].filter((_, i) => i % shards === shard);
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let i = 0, bad = 0;
const run = async () => {
  const page = await context.newPage();
  for (;;) {
    const q = list[i++]; if (!q || bad > 25) break;
    let d = null;
    for (let k = 0; k < 2 && !d; k++) {
      try {
        if (k) await sleep(8000);
        const r = await page.goto(`https://www.flipkart.com/search?q=${encodeURIComponent(q)}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForSelector('[data-id]', { timeout: 7000 }).catch(() => {});
        await sleep(700);
        const x = await page.evaluate(() => ({ body: document.body.innerText.slice(0, 200), cards: [...document.querySelectorAll('[data-id]')].slice(0, 24).map(c => ({ id: c.dataset.id, t: c.querySelector('a[title]')?.title || c.querySelector('img[alt]')?.alt || '', x: c.innerText.replace(/\n/g, ' | ').slice(0, 220), h: c.querySelector('a[href*="/p/"]')?.getAttribute('href')?.split('&')[0] })) }));
        if (x.cards.length || /no results|0 results/i.test(x.body)) d = x; else if (k) d = { ...x, s: r?.status() };
      } catch (e) { if (k) d = { e: e.message.slice(0, 120), cards: [] }; }
    }
    if (!d.cards.length) bad++; else bad = 0;
    console.log('PROBE ' + JSON.stringify({ q, n: d.cards.length, why: d.cards.length ? undefined : (d.e || `${d.s} ${d.body}`), cards: d.cards.filter(c => /portronics/i.test(c.t + c.x + c.h)) }));
    await sleep(500);
  }
};
await Promise.all([run(), run(), run()]);
console.log('DONE ' + list.length + ' bad ' + bad);
await browser.close();
