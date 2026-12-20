// Every colour × RAM/storage page of a Flipkart model: its title and price.
process.env.SCRAPER_TEST = '1';
const { launch, openPage, readPage } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const start of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  const seen = new Set(), queue = [start];
  console.log('\n##### ' + start.split('?')[0]);
  while (queue.length && seen.size < 16) {
    const url = queue.shift();
    const pid = (url.match(/pid=([A-Z0-9]+)/) || [])[1];
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    await openPage(page, url).catch(() => {});
    await sleep(2500);
    const r = await page.evaluate(readPage, 'flipkart').catch(e => ({ err: e.message }));
    const h1 = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim());
    console.log('VAR ' + JSON.stringify({ h1, price: r.price, inStock: r.inStock, pid }));
    const links = await page.evaluate(() => [...document.querySelectorAll('a[href*="/p/"]')].filter(a => { const b = a.getBoundingClientRect(); return b.top + scrollY < 520 && b.top + scrollY > 300 && b.left > 700; }).map(a => new URL(a.getAttribute('href'), location.href).href));
    for (const l of links) if (/nova-2-pro/.test(l) || /nova-2-neo/.test(l) || /nova-2-5g/.test(l)) queue.push(l);
  }
  await page.close();
}
await browser.close();
