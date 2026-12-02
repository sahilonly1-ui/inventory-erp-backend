// Where do the photos sit on a Flipkart page: gallery vs "product description" showcase.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const dump = () => {
  const ctx = el => { let e = el, t = ''; for (let k = 0; e && k < 12; k++, e = e.parentElement) { const h = [...e.children].map(c => (c.innerText || '').trim().split('\n')[0]).find(x => x && x.length < 40 && /[a-z]/i.test(x)); if (h) { t = h; break; } } return t; };
  return [...document.querySelectorAll('img')].filter(i => /rukminim|flixcart/.test(i.currentSrc || i.src)).map(i => { const r = i.getBoundingClientRect(); return { s: (i.currentSrc || i.src).replace('https://rukminim2.flixcart.com/', '').slice(0, 90), x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height), near: ctx(i).slice(0, 30) }; });
};
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await page.waitForTimeout(6000);
  console.log('TOP ' + JSON.stringify(await page.evaluate(dump)));
  for (let i = 0; i < 25; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await page.waitForTimeout(500); }
  console.log('ALL ' + JSON.stringify(await page.evaluate(dump)));
  const texts = await page.evaluate(() => [...document.querySelectorAll('div,span,h2,h3')].filter(e => e.childElementCount === 0).map(e => (e.innerText || '').trim()).filter(t => t && t.length < 30 && /descr|detail|feature|highlight|about|overview|showcase/i.test(t)).slice(0, 40));
  console.log('TEXTS ' + JSON.stringify(texts));
  const clicked = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => (x.innerText || '').trim() === 'All details').pop(); if (!e) return false; e.scrollIntoView(); e.click(); return true; });
  await page.waitForTimeout(4000);
  const tabs = await page.evaluate(() => [...document.querySelectorAll('div,span,button')].filter(e => e.childElementCount === 0 && /^(description|specifications|warranty|manufacturer info|highlights|overview|product description)$/i.test((e.innerText || '').trim())).map(e => e.innerText.trim()));
  console.log('TABS ' + clicked + ' ' + JSON.stringify(tabs));
  for (const t of ['Description', 'Product Description', 'Overview', 'Highlights']) {
    const ok = await page.evaluate(l => { const e = [...document.querySelectorAll('div,span,button')].filter(x => (x.innerText || '').trim() === l).pop(); if (!e) return false; e.click(); return true; }, t);
    if (!ok) continue;
    await page.waitForTimeout(3000);
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await page.waitForTimeout(400); }
    console.log('TAB ' + t + ' ' + JSON.stringify(await page.evaluate(dump)));
    console.log('TABTEXT ' + t + ' ' + JSON.stringify(await page.evaluate(() => document.body.innerText.slice(0, 3000))));
  }
  await page.close();
}
await browser.close();
