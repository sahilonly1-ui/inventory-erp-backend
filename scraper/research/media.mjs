// Where Flipkart / Amazon keep ALL product photos and the Showcase / A+ pictures.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function firstResult(page, store, q) {
  const url = store === 'flipkart' ? `https://www.flipkart.com/search?q=${encodeURIComponent(q)}` : `https://www.amazon.in/s?k=${encodeURIComponent(q)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(5000);
  return page.evaluate(store => { const a = [...document.querySelectorAll(store === 'flipkart' ? 'a[href*="/p/"]' : 'a[href*="/dp/"]')][0]; return a ? new URL(a.getAttribute('href'), location.href).href : null; }, store);
}
for (const it of LIST) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 900 });
  const url = it.url || await firstResult(page, it.store, it.q);
  console.log('\n===== ' + (it.q || '') + ' ' + url);
  if (!url) { await page.close(); continue; }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('GOTO', e.message));
  await sleep(6000);
  console.log('TITLE ' + await page.title());
  // scripts with image urls
  const scr = await page.evaluate(() => {
    const out = { stateKeys: [], fk: [], amzColor: null };
    const html = document.documentElement.innerHTML;
    const fk = [...new Set((html.match(/https?:\/\/rukminim\d*\.flixcart\.com\/image\/[^"'\s\\)]+/g) || []).map(u => u.replace(/\/image\/\d+\/\d+\//, '/image/{w}/{h}/').replace(/\?.*$/, '')))];
    out.fk = fk;
    const m = html.match(/'colorImages':\s*\{\s*'initial':\s*(\[.*?\])\s*\}/s);
    if (m) { try { out.amzColor = JSON.parse(m[1]).map(x => x.hiRes || x.large).slice(0, 40); } catch (e) { out.amzColor = 'parse fail ' + m[1].slice(0, 200); } }
    out.hasState = typeof window.__INITIAL_STATE__ !== 'undefined';
    return out;
  });
  console.log('HTML_FK_COUNT ' + scr.fk.length);
  const groups = {};
  for (const u of scr.fk) { const seg = u.split('/image/{w}/{h}/')[1]?.split('/')[0]; groups[seg] = (groups[seg] || 0) + 1; }
  console.log('HTML_FK_SEGMENTS ' + JSON.stringify(groups));
  console.log('HTML_FK_SAMPLE ' + JSON.stringify(scr.fk.slice(0, 60)));
  console.log('STATE ' + scr.hasState + ' AMZ_COLOR ' + JSON.stringify(scr.amzColor));
  // DOM imgs before scrolling
  const dom = () => page.evaluate(() => [...document.images].map(i => ({ s: (i.currentSrc || i.src || '').replace(/\?.*$/, ''), y: Math.round(i.getBoundingClientRect().top + scrollY), w: i.width, h: i.height, a: !!i.closest('a[href*="/p/"]') })).filter(x => /flixcart|media-amazon|m\.media/.test(x.s)));
  const d0 = await dom();
  console.log('DOM0 ' + d0.length + ' ' + JSON.stringify(d0.slice(0, 50)));
  // Thumbnails strip near the top (Flipkart): hover each to load big photos
  const thumbs = await page.evaluate(() => [...document.images].filter(i => /flixcart/.test(i.src) && i.getBoundingClientRect().top + scrollY < 900 && i.width && i.width <= 90).length);
  console.log('THUMBS_TOP ' + thumbs);
  for (let i = 0; i < 30; i++) { await page.mouse.wheel(0, 800).catch(() => {}); await sleep(450); }
  await page.evaluate(() => { for (const e of document.querySelectorAll('div,span,button,a')) if (/^(show more|read more|view more|see more product details)$/i.test((e.innerText || '').trim())) { try { e.click(); } catch {} } }).catch(() => {});
  for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, 800).catch(() => {}); await sleep(400); }
  const d1 = await dom();
  const cms = d1.filter(x => /cms-rpd-img|aplus|\/rpd\//.test(x.s));
  console.log('DOM1 ' + d1.length + ' CMS ' + cms.length + ' ' + JSON.stringify(cms.slice(0, 20)));
  console.log('DOM1_ALL ' + JSON.stringify(d1.filter(x => !x.a).map(x => [x.s.slice(0, 110), x.y, x.w]).slice(0, 120)));
  const heads = await page.evaluate(() => [...document.querySelectorAll('div,span,h2,h3,h4')].filter(e => e.childElementCount === 0 && /description|showcase|from the manufacturer|product details|a\+|brand story/i.test((e.innerText || '').trim()) && (e.innerText || '').trim().length < 50).map(e => [(e.innerText || '').trim(), Math.round(e.getBoundingClientRect().top + scrollY)]));
  console.log('HEADS ' + JSON.stringify(heads.slice(0, 30)));
  console.log('PAGE_HEIGHT ' + await page.evaluate(() => document.body.scrollHeight));
  await page.close();
}
await browser.close();
