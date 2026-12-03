// Flipkart Showcase structure.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const url of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await sleep(6000);
  for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 600); await sleep(300); }
  const sc = await page.evaluate(() => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => x.childElementCount === 0 && (x.innerText || '').trim() === 'Showcase').pop(); if (!e) return false; e.scrollIntoView(); (e.closest('a,button,[role=button]') || e).click(); return true; });
  await sleep(3000);
  console.log('SC ' + sc);
  const info = await page.evaluate(() => {
    const img = [...document.images].find(i => /cms-rpd/.test(i.currentSrc || i.src));
    if (!img) return null;
    let box = img; for (let k = 0; k < 7; k++) box = box.parentElement;
    const r = box.getBoundingClientRect();
    return { html: box.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').slice(0, 6000), text: box.innerText.slice(0, 1500), rect: [r.top + scrollY, r.height, r.width] };
  });
  console.log('BOX ' + JSON.stringify(info));
  // try: click elements to the right of the image that look like arrows / dots
  const ctl = await page.evaluate(() => { const img = [...document.images].find(i => /cms-rpd/.test(i.currentSrc || i.src)); if (!img) return []; const r = img.getBoundingClientRect(); return [...document.querySelectorAll('div,button,span,svg')].filter(e => { const b = e.getBoundingClientRect(); return b.width > 0 && b.width < 60 && b.height < 60 && b.top > r.top - 80 && b.bottom < r.bottom + 120; }).map(e => [e.tagName, Math.round(e.getBoundingClientRect().left), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().width), (e.getAttribute('class') || '').slice(0, 30), (e.innerText || '').slice(0, 10)]).slice(0, 40); });
  console.log('CTL ' + JSON.stringify(ctl));
  const seen = new Set();
  for (let k = 0; k < 12; k++) {
    const now = await page.evaluate(() => [...document.images].filter(i => /cms-rpd/.test(i.currentSrc || i.src)).map(i => (i.currentSrc || i.src).split('/').pop()));
    now.forEach(n => seen.add(n));
    // click the rightmost small control near the showcase image
    await page.evaluate(() => { const img = [...document.images].find(i => /cms-rpd/.test(i.currentSrc || i.src)); if (!img) return; const r = img.getBoundingClientRect(); const c = [...document.querySelectorAll('div,button,span')].filter(e => { const b = e.getBoundingClientRect(); return b.width > 10 && b.width < 60 && b.height > 10 && b.height < 60 && b.top > r.top - 40 && b.bottom < r.bottom + 60 && b.left > r.right - 120; }).pop(); c?.click(); });
    await sleep(900);
  }
  console.log('SEEN ' + seen.size + ' ' + JSON.stringify([...seen]));
  await page.mouse.wheel(0, 400); await sleep(500);
  await page.screenshot({ path: 'research-showcase.png' }).catch(() => {});
  await page.close();
}
await browser.close();
