// How Flipkart shows Specifications and Product highlights (for listing descriptions).
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const pairs = () => {
  const short = e => { const t = (e.innerText || '').trim(); return t && t.length <= 160 && !t.includes('\n') ? t : null; };
  const out = [];
  for (const el of document.querySelectorAll('div,tr,li')) {
    if (el.children.length !== 2) continue;
    const a = short(el.children[0]), b = (el.children[1].innerText || '').trim();
    if (!a || !b || b.length > 300 || a.length > 60) continue;
    if ((el.innerText || '').trim().split('\n').filter(Boolean).length > 6) continue;
    // nearest heading above
    let head = '', y = el.getBoundingClientRect().top;
    out.push({ k: a, v: b.replace(/\n/g, ' | ').slice(0, 120), y: Math.round(y + scrollY), tag: el.tagName, cls: (el.className || '').slice(0, 30) });
  }
  return out;
};
const heads = () => [...document.querySelectorAll('div,span,h2,h3,td,th')].filter(e => e.childElementCount === 0 && /(features|details|general|warranty|dimensions|specifications|highlights)$/i.test((e.innerText || '').trim()) && (e.innerText || '').trim().length < 40).map(e => ({ t: e.innerText.trim(), y: Math.round(e.getBoundingClientRect().top + scrollY) }));
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await page.waitForTimeout(6000);
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await page.waitForTimeout(400); }
  console.log('HEADS0 ' + JSON.stringify(await page.evaluate(heads)));
  console.log('PAIRS0 ' + JSON.stringify((await page.evaluate(pairs)).slice(0, 120)));
  const hl = await page.evaluate(() => { const h = [...document.querySelectorAll('div,span')].find(e => e.childElementCount === 0 && /^product highlights$/i.test((e.innerText || '').trim())); let b = h?.parentElement; for (let k = 0; b && k < 4; k++) b = b.parentElement; return b ? b.innerText.slice(0, 1500) : null; });
  console.log('HL ' + JSON.stringify(hl));
  const c1 = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => (x.innerText || '').trim() === 'All details').pop(); if (!e) return false; e.scrollIntoView(); e.click(); return true; });
  await page.waitForTimeout(3500);
  const c2 = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,button')].filter(x => (x.innerText || '').trim() === 'Specifications').pop(); if (!e) return false; e.click(); return true; });
  await page.waitForTimeout(3000);
  for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await page.waitForTimeout(300); }
  console.log('CLICKED ' + c1 + ' ' + c2 + ' ' + page.url());
  console.log('HEADS1 ' + JSON.stringify(await page.evaluate(heads)));
  console.log('PAIRS1 ' + JSON.stringify((await page.evaluate(pairs)).slice(0, 160)));
  const txt = await page.evaluate(() => { const h = [...document.querySelectorAll('div,span')].filter(e => e.childElementCount === 0 && /^specifications$/i.test((e.innerText || '').trim())).pop(); let b = h?.parentElement; for (let k = 0; b && k < 5 && (b.innerText || '').length < 800; k++) b = b.parentElement; return b ? b.innerText.slice(0, 5000) : null; });
  console.log('SPECTEXT ' + JSON.stringify(txt));
  await page.close();
}
await browser.close();
