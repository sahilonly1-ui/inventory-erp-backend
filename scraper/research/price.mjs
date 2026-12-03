// Flipkart price block: leaf texts near the top with digits.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(6000);
  console.log('\n===== ' + await page.title());
  const rows = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => e.childElementCount === 0 && /\d/.test(e.innerText || '') && (e.innerText || '').trim().length < 30).map(e => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return [Math.round(r.left), Math.round(r.top + scrollY), (e.innerText || '').trim(), cs.fontSize, cs.textDecorationLine, e.tagName]; }).filter(x => x[1] < 900 && x[1] > 50));
  console.log('ROWS ' + JSON.stringify(rows));
  await page.close();
}
await browser.close();
