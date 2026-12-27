// Research: does Flipkart's page API answer for a pincode? Replay the product page fetch with a location.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const P = (k, v) => console.log('PROBE ' + JSON.stringify({ k, v }));
for (const it of LIST) {
  const page = await context.newPage();
  const rome = [];
  page.on('request', r => { if (/rome\.api\.flipkart\.com/.test(r.url())) rome.push({ u: r.url(), h: r.headers(), b: r.postData() || '' }); });
  await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(8000);
  P('rome', rome.map(x => ({ u: x.u.slice(0, 120), b: x.b.slice(0, 400), h: Object.fromEntries(Object.entries(x.h).filter(([k]) => /^x-|content-type|flipkart/i.test(k))) })));
  const pf = rome.find(x => x.h['x-user-agent']);
  // Ask for the same page with the showroom pincode, in a few shapes.
  const path = new URL(it.url).pathname + new URL(it.url).search;
  const tries = [
    { pageUri: path, locationContext: { pincode: '160022' }, isReloadRequest: true },
    { pageUri: path, pageContext: { fetchSeoData: false }, locationContext: { pincode: '160022', changed: true } },
    { pageUri: path, pageContext: { fetchSeoData: false } },
  ];
  for (const body of tries) {
    const r = await page.evaluate(async ({ body, headers }) => {
      const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const t = await res.text();
      const i = t.search(/deliverable|serviceab|deliver by|delivery by/i);
      return { status: res.status, len: t.length, nd: /not deliverable|not serviceable/i.test(t), around: t.slice(Math.max(0, i - 300), i + 300), pins: (t.match(/.{0,80}160022.{0,80}/g) || []).slice(0, 3) };
    }, { body, headers: pf ? Object.fromEntries(Object.entries(pf.h).filter(([k]) => /^x-user-agent$/i.test(k))) : {} }).catch(e => 'ERR ' + e.message);
    P('try', { body, r });
  }
  await page.close();
}
await browser.close();
