// Flipkart: full gallery (viewer) and the Showcase tab.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const big = page => page.evaluate(() => {
  const m = document.documentElement.innerHTML.match(/https?:\/\/rukminim\d*\.flixcart\.com\/image\/\d+\/\d+\/[^"'\s\\)]+/g) || [];
  const by = {};
  for (const u of m) { const [w, h] = u.split('/image/')[1].split('/'); const f = u.replace(/\?.*$/, '').split('/').pop(); const seg = u.split('/image/')[1].split('/')[2]; (by[seg + ' ' + f] ??= new Set()).add(w + 'x' + h); }
  return Object.entries(by).map(([k, v]) => k + ' ' + [...v].sort().join(','));
});
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await sleep(6000);
  console.log('\n===== ' + await page.title());
  const gal = await page.evaluate(() => [...document.images].filter(i => /xif0q/.test(i.currentSrc || i.src)).map(i => { const r = i.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height), (i.currentSrc || i.src).split('/').pop().slice(0, 40), !!i.closest('a[href*="/p/"]')]; }));
  console.log('GALIMGS ' + JSON.stringify(gal));
  const ui = await page.evaluate(() => [...document.querySelectorAll('div,span,button')].filter(e => e.childElementCount === 0 && /^\+\s?\d+$|^\d+\s?\/\s?\d+$/.test((e.innerText || '').trim())).map(e => (e.innerText || '').trim()));
  console.log('COUNTERS ' + JSON.stringify(ui));
  const clicked = await page.evaluate(() => { const i = [...document.images].filter(i => /xif0q/.test(i.currentSrc || i.src) && !i.closest('a[href*="/p/"]')).sort((a, b) => b.width * b.height - a.width * a.height)[0]; if (!i) return false; i.click(); return true; });
  await sleep(3000);
  console.log('VIEWER ' + clicked + ' url=' + page.url().slice(0, 100));
  const v = await page.evaluate(() => [...document.images].filter(i => /xif0q/.test(i.currentSrc || i.src)).map(i => [Math.round(i.width), (i.currentSrc || i.src).split('/image/')[1]?.slice(0, 80)]));
  console.log('VIEWERIMGS ' + v.length + ' ' + JSON.stringify(v.slice(0, 60)));
  for (let k = 0; k < 25; k++) { await page.keyboard.press('ArrowRight').catch(() => {}); await sleep(250); }
  console.log('BIG_AFTER_VIEWER ' + JSON.stringify(await big(page)));
  await page.keyboard.press('Escape').catch(() => {});
  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(5000);
  for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 600); await sleep(300); }
  const sc = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => x.childElementCount === 0 && (x.innerText || '').trim() === 'Showcase').pop(); if (!e) return false; e.scrollIntoView(); (e.closest('a,button,[role=button]') || e).click(); return true; });
  await sleep(2500);
  for (let i = 0; i < 25; i++) { await page.mouse.wheel(0, 500); await sleep(350); }
  const cms = await page.evaluate(() => [...document.images].filter(i => /cms-rpd/.test(i.currentSrc || i.src)).map(i => [Math.round(i.getBoundingClientRect().top + scrollY), Math.round(i.width), (i.currentSrc || i.src).split('/').pop().slice(0, 50)]));
  console.log('SHOWCASE ' + sc + ' CMSIMGS ' + cms.length + ' ' + JSON.stringify(cms));
  const cmsHtml = await page.evaluate(() => [...new Set((document.documentElement.innerHTML.match(/cms-rpd-img\/[^"'\s\\)?]+/g) || []))]);
  console.log('CMSHTML ' + cmsHtml.length + ' ' + JSON.stringify(cmsHtml));
  const scrollers = await page.evaluate(() => [...document.querySelectorAll('div')].filter(d => d.scrollWidth > d.clientWidth + 50 && d.querySelector('img[src*="cms-rpd"]')).length);
  console.log('HSCROLLERS ' + scrollers);
  await page.close();
}
await browser.close();
