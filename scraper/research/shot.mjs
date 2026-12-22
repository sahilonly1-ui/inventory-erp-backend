// Screenshot pages (SITES = [{url, width, height, full, wait}]) → PROBE lines with base64 JPEG chunks.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const [i, it] of LIST.entries()) {
  const page = await context.newPage();
  await page.setViewportSize({ width: it.width || 1366, height: it.height || 900 });
  await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('goto', e.message));
  await page.waitForTimeout(it.wait || 8000);
  for (let k = 0; k < 6; k++) { await page.mouse.wheel(0, 1200); await page.waitForTimeout(400); }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(800);
  const b = (await page.screenshot({ type: 'jpeg', quality: 70, fullPage: !!it.full })).toString('base64');
  const parts = b.match(/.{1,60000}/g) || [];
  parts.forEach((p, k) => console.log(`PROBE ${i} ${k}/${parts.length} 200 ${p}`));
  await page.close();
}
await browser.close();
