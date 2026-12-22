// Read-only: show candidate photos in a labelled grid and print it (JPEG, base64) plus each photo's size.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const SETS = JSON.parse(process.env.SITES || '{}');
const { browser, context } = await launch();
for (const [name, urls] of Object.entries(SETS)) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1500, height: 900 });
  const html = `<html><body style="margin:0;font:14px sans-serif;background:#fff"><h3 style="margin:6px">${name}</h3><div style="display:flex;flex-wrap:wrap">` +
    urls.map((u, i) => `<div style="width:240px;margin:4px;border:1px solid #ccc"><img src="${u}" style="width:240px;height:240px;object-fit:contain" referrerpolicy="no-referrer"><div>#${i} <span id="s${i}"></span></div></div>`).join('') + '</div></body></html>';
  await page.setContent(html, { waitUntil: 'load', timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(4000);
  const sizes = await page.evaluate(() => [...document.images].map(i => `${i.naturalWidth}x${i.naturalHeight}`));
  const buf = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 60 });
  console.log('SIZES ' + JSON.stringify({ name, sizes }));
  console.log('SHEET ' + name.replace(/\s+/g, '_') + ' ' + buf.toString('base64'));
  await page.close();
}
await browser.close();
