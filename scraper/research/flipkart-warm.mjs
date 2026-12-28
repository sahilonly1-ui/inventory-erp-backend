// Flipkart: how many times must a product be asked with a pincode before the answer is that pincode's
// seller? Fresh session; first product asked 3x; the rest 3x in the then-warm session; then the page.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const ask = (page, pageUri) => page.evaluate(async pageUri => {
  const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-User-Agent': navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile' }, body: JSON.stringify({ pageUri, locationContext: { pincode: '160022' }, isReloadRequest: true }) });
  if (res.status !== 200) return res.status;
  const t = await res.text(); const g = r => (t.match(r) || [])[1] ?? '-';
  const near = (t.match(/"text":"(Not deliverable[^"]*|Delivery by[^"]*|Currently out of stock[^"]*)"/g) || []).slice(0, 2).join();
  return [g(/"ppd":\{"fsp":([\d.]+)/), g(/"nonBuyable":(true|false)/) === 'true' ? 'NB' : 'buy', g(/"availabilityStatus":"([^"]+)"/), g(/"listingId":"([^"]+)"/).slice(-9), near].join(' ');
}, pageUri).catch(e => 'ERR ' + e.message.slice(0, 50));
const p0 = await context.newPage(); let xua = null;
context.on('request', r => { const h = r.headers()['x-user-agent']; if (/rome\.api/.test(r.url()) && h) xua = h; });
await p0.goto(LIST[0].url, { waitUntil: 'domcontentloaded' }).catch(() => {}); await p0.waitForTimeout(5000);
console.log('PROBE same header ' + (xua === await p0.evaluate(() => navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile')) + ' first ' + await ask(p0, new URL(LIST[0].url).pathname + new URL(LIST[0].url).search)); await p0.close();
const page = await context.newPage();
await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
await page.waitForTimeout(5000);
for (const it of LIST) {
  const u = new URL(it.url), a = [];
  for (let k = 0; k < 3; k++) { a.push(await ask(page, u.pathname + u.search)); await page.waitForTimeout(800); }
  const p2 = await context.newPage(); await p2.goto(it.url, { waitUntil: 'domcontentloaded' }).catch(() => {}); await p2.waitForTimeout(5000);
  const seen = await p2.evaluate(() => { const t = document.body.innerText; const i = t.search(/delivery details/i); return { p: (t.match(/₹[\d,]+/g) || []).slice(0, 4).join(' '), d: i < 0 ? t.slice(0, 90) : t.slice(i, i + 170).replace(/\n/g, '¶') }; }).catch(e => e.message);
  await p2.close();
  console.log('PROBE ' + it.name + ' ' + JSON.stringify(a) + ' SEEN ' + JSON.stringify(seen));
}
await browser.close();
