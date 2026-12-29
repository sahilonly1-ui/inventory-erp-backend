// Read-only: model number, price at the showroom's pincode and stock of each listing found. SITES=[shard,shards]
process.env.SCRAPER_TEST = '1';
import fs from 'node:fs';
const { launch, openPage, readPage, flipkartAtPin } = await import('../index.mjs');
const [shard, shards] = JSON.parse(process.env.SITES);
const list = JSON.parse(fs.readFileSync(new URL('./por-fk.json', import.meta.url))).filter((_, i) => i % shards === shard);
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let i = 0;
const run = async () => { for (;;) { const e = list[i++]; if (!e) return; const [id, h] = e; await Promise.race([one(id, h), sleep(75000).then(() => console.log('SLOW ' + id))]); } };
const one = async (id, h) => { const u = 'https://www.flipkart.com' + h; let out = null;
  for (let k = 0; k < 2 && !out; k++) { const page = await context.newPage(); try {
    if (k) await sleep(6000);
    await openPage(page, u); await page.waitForFunction(() => /Model (Number|Name)|POR[- ]?\d{3}/.test(document.body.innerText), null, { timeout: 6000 }).catch(() => {});
    const x = await page.evaluate(() => { const L = document.body.innerText.split('\n').map(s => s.trim()); const v = k => { const n = L.findIndex(l => l.toLowerCase() === k); return n >= 0 ? L[n + 1] : null; };
      const pre = document.querySelector('link[rel=preload][as=image]'); return { brand: v('brand'), num: v('model number'), name: v('model name'), nm2: v('model id') || v('model'), color: v('color') || v('brand color'), type: v('type'), len: v('cable length') || v('length'), sales: v('sales package'), alone: [...new Set(L.filter(l => l.length < 60 && /POR[\s-]?\d{3,5}/i.test(l)))].slice(0, 4), img: (pre?.href || '').split('/').pop().split('?')[0], blocked: L.length < 30 ? L.join(' ').slice(0, 150) : undefined }; });
    const r = await page.evaluate(readPage, 'flipkart');
    if (r.price || r.inStock === false || k) out = { id, ...x, title: r.title, price: r.price, inStock: r.inStock };
  } catch (er) { if (k) out = { id, err: er.message.slice(0, 100) }; } finally { await page.close().catch(() => {}); } }
  if (!out.err) out.pin = await flipkartAtPin(context, u).catch(() => null);
  console.log('PROBE ' + JSON.stringify(out)); };
await Promise.all([run(), run(), run()]); console.log('DONE'); process.exit(0);
