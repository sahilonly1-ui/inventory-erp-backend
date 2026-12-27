// Research: where "Not deliverable" sits in Flipkart's page API answer for pincode 160022.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const P = (k, v) => console.log('PROBE ' + JSON.stringify({ k, v }));
const page = await context.newPage();
let xua = null;
page.on('request', r => { const h = r.headers()['x-user-agent']; if (h && /rome\.api/.test(r.url())) xua = h; });
await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(6000);
for (const it of LIST) {
  const u = new URL(it.url);
  let r = null;
  for (let k = 0; k < 4 && !(r && r.status === 200); k++) {
  if (k) await page.waitForTimeout(3000);
  r = await page.evaluate(async ({ pageUri, xua }) => {
    const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-User-Agent': xua || (navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile') },
      body: JSON.stringify({ pageUri, locationContext: { pincode: '160022' }, isReloadRequest: true }) });
    const t = await res.text();
    const hits = []; const re = /not deliverable|delivery by|not serviceable|"serviceable"|deliverable"/gi; let m;
    while ((m = re.exec(t)) && hits.length < 10) hits.push(t.slice(Math.max(0, m.index - 260), m.index + 120));
    return { status: res.status, len: t.length, hits };
  }, { pageUri: u.pathname + u.search, xua }).catch(e => ({ status: 'ERR ' + e.message }));
  }
  P(it.name, r);
}
await browser.close();
