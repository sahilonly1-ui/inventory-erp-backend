// Flipkart: what "All details" / "Features, description and more" opens, and where the Showcase pictures are.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const imgs = page => page.evaluate(() => [...new Set([...document.querySelectorAll('img')].map(i => (i.currentSrc || i.src || '').replace(/\?.*$/, '')).filter(s => /rukminim/.test(s)))]);
const htmlImgs = page => page.evaluate(() => [...new Set((document.documentElement.innerHTML.match(/https?:\/\/rukminim\d*\.flixcart\.com\/image\/[^"'\s\\)]+/g) || []).map(u => u.replace(/\?.*$/, '')))]);
const buttons = page => page.evaluate(() => [...document.querySelectorAll('div,span,a,button')].filter(e => e.childElementCount === 0 && (e.innerText || '').trim().length > 2 && (e.innerText || '').trim().length < 40 && /detail|descri|feature|specif|showcase|manufacturer|more/i.test(e.innerText)).map(e => [(e.innerText || '').trim(), Math.round(e.getBoundingClientRect().top + scrollY)]).slice(0, 40));
const click = (page, re) => page.evaluate(src => { const r = new RegExp(src, 'i'); const e = [...document.querySelectorAll('div,span,a,button')].filter(x => x.childElementCount === 0 && r.test((x.innerText || '').trim())).pop(); if (!e) return null; e.scrollIntoView(); (e.closest('a,button,[role=button]') || e).click(); return e.innerText.trim(); }, re.source);
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await sleep(6000);
  console.log('\n===== ' + await page.title());
  const h0 = await htmlImgs(page);
  console.log('H0 ' + h0.length + ' ' + JSON.stringify(h0.map(u => u.split('/image/')[1]?.slice(0, 90))));
  // hover thumbnails to see how many gallery images
  const thumbInfo = await page.evaluate(() => { const t = [...document.images].filter(i => /rukminim/.test(i.src) && i.getBoundingClientRect().top + scrollY < 900); return t.map(i => [i.width, i.height, (i.currentSrc || i.src).split('/image/')[1]?.slice(0, 70)]); });
  console.log('TOPIMGS ' + thumbInfo.length + ' ' + JSON.stringify(thumbInfo));
  for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 800); await sleep(400); }
  console.log('BTNS ' + JSON.stringify(await buttons(page)));
  for (const re of [/^features, description and more$/, /^all details$/, /^description$/, /^features$/, /^product description$/]) {
    const c = await click(page, re); await sleep(2500);
    for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 700); await sleep(350); }
    const im = await imgs(page);
    console.log('CLICK ' + re.source + ' -> ' + c + ' url=' + page.url().slice(0, 80) + ' IMGS ' + im.length + ' CMS ' + im.filter(u => /cms-rpd/.test(u)).length);
    console.log('  BTNS ' + JSON.stringify(await buttons(page)));
  }
  const all = await htmlImgs(page);
  console.log('HFINAL ' + all.length + ' CMS ' + JSON.stringify(all.filter(u => /cms-rpd|rpd/.test(u)).slice(0, 20)));
  console.log('HFINAL_SEGS ' + JSON.stringify(all.map(u => u.split('/image/')[1]?.split('/').slice(2, 3)[0]).reduce((a, s) => (a[s] = (a[s] || 0) + 1, a), {})));
  await page.close();
}
await browser.close();
