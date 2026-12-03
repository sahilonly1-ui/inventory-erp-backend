// Amazon: find a product page and run the real listing reader on it.
process.env.SCRAPER_TEST = '1';
const { launch, readListing, openPage } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const q of LIST) {
  const page = await context.newPage();
  await openPage(page, `https://www.amazon.in/s?k=${encodeURIComponent(q)}`, { waitPrice: false }).catch(e => console.log('OPEN', e.message));
  await new Promise(r => setTimeout(r, 4000));
  const url = await page.evaluate(() => { const a = [...document.querySelectorAll('a[href*="/dp/"]')][0]; return a ? new URL(a.getAttribute('href'), location.href).href.split('?')[0] : null; });
  console.log('URL ' + url + ' title=' + await page.title());
  await page.close();
  if (!url) continue;
  const r = await readListing(context, { id: 'x', name: q, store: 'amazon', url });
  console.log('AMZ ' + JSON.stringify({ ok: r.ok, error: r.error, images: r.images?.length, showcase: r.showcase?.length, sc: r.showcase?.slice(0, 3), img: r.images?.slice(0, 3), variants: r.variants?.map(v => [v.colour, v.ram, v.storage, v.price, v.images.length]) }));
}
await browser.close();
