// Dump what a Flipkart product page offers for building a listing: variant swatches,
// gallery photos, and the "product description" showcase images.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const url of LIST) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await page.waitForTimeout(7000);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 1200).catch(() => {}); await page.waitForTimeout(700); }
  const out = await page.evaluate(() => {
    const r = {};
    r.title = document.title;
    const st = window.__INITIAL_STATE__;
    r.stateKeys = st ? Object.keys(st) : null;
    const js = st ? JSON.stringify(st) : '';
    r.stateLen = js.length;
    const find = (re, n = 6) => { const o = []; let m; const g = new RegExp(re, 'g'); while ((m = g.exec(js)) && o.length < n) o.push(js.slice(Math.max(0, m.index - 300), m.index + 500)); return o; };
    r.swatchCtx = find('"swatch', 3);
    r.attrCtx = find('"attributeOptions"', 2);
    r.descCtx = find('"productDescription"|"richContent"|"description":\\{', 3);
    r.imgCount = (js.match(/rukminim/g) || []).length;
    r.anchors = [...document.querySelectorAll('a[href*="pid="]')].map(a => ({ t: (a.innerText || '').trim().slice(0, 40), h: a.getAttribute('href').slice(0, 160), top: Math.round(a.getBoundingClientRect().top + scrollY) })).slice(0, 60);
    r.imgs = [...document.images].filter(i => /rukminim/.test(i.src)).map(i => ({ s: i.src.slice(0, 140), w: i.naturalWidth, h: i.naturalHeight, top: Math.round(i.getBoundingClientRect().top + scrollY), alt: (i.alt || '').slice(0, 40) })).slice(0, 80);
    r.heads = [...document.querySelectorAll('div,span,h1,h2,h3')].filter(e => e.childElementCount === 0 && /^(product description|all details|description|highlights|specifications|manufacturer info|select variant|colou?r|storage|ram)$/i.test((e.innerText || '').trim())).map(e => ({ t: e.innerText.trim(), top: Math.round(e.getBoundingClientRect().top + scrollY), cls: e.className.slice(0, 40) }));
    return r;
  });
  console.log('RESULT ' + url + '\n' + JSON.stringify(out, null, 1).slice(0, 60000));
  // Try opening "All details" if present, then list images there.
  const clicked = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => (x.innerText || '').trim() === 'All details').pop(); if (!e) return false; e.click(); return true; });
  if (clicked) {
    await page.waitForTimeout(4000);
    for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 1200).catch(() => {}); await page.waitForTimeout(500); }
    const det = await page.evaluate(() => ({ url: location.href, heads: [...document.querySelectorAll('div,span')].filter(e => e.childElementCount === 0 && /^(description|product description|specifications|manufacturer info|warranty)$/i.test((e.innerText || '').trim())).map(e => e.innerText.trim()), imgs: [...document.images].filter(i => /rukminim/.test(i.src)).map(i => ({ s: i.src.slice(0, 140), w: i.naturalWidth, h: i.naturalHeight, alt: (i.alt || '').slice(0, 30) })).slice(0, 60) }));
    console.log('ALLDETAILS ' + JSON.stringify(det, null, 1).slice(0, 20000));
  } else console.log('ALLDETAILS none');
  await page.close();
}
await browser.close();
