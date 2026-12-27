// Research: set Flipkart's delivery pincode once through its page API, then read product pages normally.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const P = (k, v) => console.log('PROBE ' + JSON.stringify({ k, v }));
const before = (await context.cookies('https://www.flipkart.com')).map(c => c.name + '=' + String(c.value).slice(0, 20));
let first = true;
for (const it of LIST) {
  const page = await context.newPage();
  let xua = null;
  page.on('request', r => { const h = r.headers()['x-user-agent']; if (h && /rome\.api/.test(r.url())) xua = h; });
  await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);
  if (first) {
    first = false;
    P('xua', xua);
    const r = await page.evaluate(async xua => {
      const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-User-Agent': xua || (navigator.userAgent + ' FKUA/website/42/website/Desktop') },
        body: JSON.stringify({ pageUri: location.pathname + location.search, locationContext: { pincode: '160022' }, isReloadRequest: true }) });
      return res.status;
    }, xua).catch(e => 'ERR ' + e.message);
    P('set', r);
    const after = (await context.cookies('https://www.flipkart.com')).map(c => c.name + '=' + String(c.value).slice(0, 20));
    P('cookie-diff', after.filter(c => !before.includes(c)));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(6000);
  }
  P('page', await page.evaluate(() => {
    const b = document.body.innerText; const i = b.search(/delivery & installation|deliver to|location not set|delivery details/i);
    return { url: location.pathname.slice(0, 60), nd: /not deliverable|not serviceable/i.test(b), ndText: (b.match(/.{0,60}not deliverable.{0,60}/i) || [''])[0], text: b.slice(Math.max(0, i - 40), i + 220) };
  }));
  await page.close();
}
await browser.close();
