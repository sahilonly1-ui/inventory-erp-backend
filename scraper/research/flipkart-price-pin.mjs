// Flipkart: does the price depend on the delivery pincode? For each product, its page API is asked
// with several pincodes (SITES = [{url, name}]). Prints the page's own price block (ppd).
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const page = await context.newPage();
await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
await page.waitForTimeout(5000);
for (const it of LIST) {
  const u = new URL(it.url); const out = {};
  for (const pin of [null, '160022', '110001', '560001']) {
    await page.waitForTimeout(700);
    out[pin ?? 'none'] = await page.evaluate(async ({ pageUri, pin }) => {
      const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-User-Agent': navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile' },
        body: JSON.stringify({ pageUri, ...(pin ? { locationContext: { pincode: pin } } : {}), isReloadRequest: true }) });
      if (res.status !== 200) return res.status;
      const t = await res.text(); const g = r => (t.match(r) || [])[1] ?? null;
      return [g(/"ppd":\{"fsp":([\d.]+)/), g(/"ppd":\{[^}]*"mrp":([\d.]+)/), (t.match(/"ppd":\{/g) || []).length, g(/"availabilityStatus":"([^"]+)"/), g(/"nonBuyable":(true|false)/),
        [...new Set((t.match(/"primaryProductPrice":\d+/g) || []).map(x => x.split(':')[1]))].join('/'), /"text":"Not (deliverable|serviceable)/i.test(t) ? 'ND' : '', pin && t.includes(pin) ? 'pin' : ''].join(',');
    }, { pageUri: u.pathname + u.search, pin }).catch(e => 'ERR ' + e.message.slice(0, 60));
  }
  console.log('PROBE ' + it.name + ' ' + JSON.stringify(out));
}
await browser.close();
