// Read-only: show candidate photos in a labelled grid and print it (JPEG, base64) plus each photo's size.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const SETS = JSON.parse(process.env.SITES || '{}');
const { browser, context } = await launch();
for (const [name, urls] of Object.entries(SETS)) {
  const data = [];
  for (const u of urls) {
    try { const r = await context.request.get(u, { timeout: 30000, headers: { referer: new URL(u).origin + '/' } }); const b = await r.body(); data.push(r.ok() ? `data:${r.headers()['content-type'] || 'image/jpeg'};base64,${b.toString('base64')}` : ''); console.log('GET', r.status(), b.length, u); }
    catch (e) { data.push(''); console.log('GET fail', u, String(e).slice(0, 80)); }
  }
  const page = await context.newPage();
  await page.route('**/*', r => r.continue());
  await page.setViewportSize({ width: 1500, height: 900 });
  const html = `<html><body style="margin:0;font:14px sans-serif;background:#fff"><h3 style="margin:6px">${name}</h3><div style="display:flex;flex-wrap:wrap">` +
    urls.map((u, i) => `<div style="width:240px;margin:4px;border:1px solid #ccc"><img src="${data[i]}" style="width:240px;height:240px;object-fit:contain" referrerpolicy="no-referrer"><div>#${i} <span id="s${i}"></span></div></div>`).join('') + '</div></body></html>';
  await page.setContent(html, { waitUntil: 'load', timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(4000);
  const sizes = await page.evaluate(() => [...document.images].map(i => `${i.naturalWidth}x${i.naturalHeight}`));
  const buf = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 55 });
  console.log('SIZES ' + JSON.stringify({ name, sizes }));
  const b64 = buf.toString('base64'), key = name.replace(/\s+/g, '_');
  for (let o = 0, n = 0; o < b64.length; o += 4000, n++) console.log(`SHEET ${key} ${n} ${b64.slice(o, o + 4000)}`);
  await page.close();
}
await browser.close();
