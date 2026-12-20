// What the price reader takes from a Flipkart page vs. what the page shows as its main price.
process.env.SCRAPER_TEST = '1';
const { launch, openPage, readPage } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await openPage(page, url).catch(e => console.log('OPEN', e.message));
  await sleep(4000);
  const r = await page.evaluate(readPage, 'flipkart').catch(e => ({ err: e.message }));
  const top = await page.evaluate(() => {
    const leaves = [...document.querySelectorAll('body *')].filter(e => e.childElementCount === 0 && /₹\s?[\d,]+/.test(e.textContent || '') && (e.textContent || '').trim().length < 20);
    return leaves.map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.top + scrollY), Math.round(b.left), (e.textContent || '').trim(), getComputedStyle(e).fontSize, !!e.closest('a[href*="/p/"]')]; }).filter(x => x[0] < 1300).slice(0, 40);
  });
  const h1 = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim());
  console.log('\n===== ' + url.split('?')[0] + '\nH1 ' + h1 + '\nREAD ' + JSON.stringify({ price: r.price, mrp: r.mrp, priceText: r.priceText, inStock: r.inStock, ldPrice: r.ldPrice, ldName: r.ldName, title: r.title, err: r.err }) + '\nRUPEES ' + JSON.stringify(top));
  await page.close();
}
await browser.close();
