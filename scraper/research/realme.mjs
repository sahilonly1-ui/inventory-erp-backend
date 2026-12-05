// realme: find a product's goods page and print every price the page's own APIs carry.
import { chromium } from 'playwright-core';
const P = o => console.log('PROBE ' + JSON.stringify(o));
const want = JSON.parse(process.env.SITES || '[]');
const browser = await chromium.launch({ channel: process.env.CHANNEL || 'chrome', args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({ locale: 'en-IN', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36' });
for (const w of want) {
  const page = await ctx.newPage();
  const seen = [];
  page.on('response', async r => {
    const u = r.url();
    if (!/realme\.com/.test(u) || !/json|api/.test((r.headers()['content-type'] || '') + u)) return;
    try { const t = await r.text(); if (/21999|22999|price/i.test(t)) seen.push({ u: u.slice(0, 160), t }); } catch {}
  });
  let url = w.url;
  if (!url) {
    await page.goto('https://www.realme.com/in/store', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => P({ err: e.message }));
    await page.waitForTimeout(6000);
    const links = await page.evaluate(q => [...document.querySelectorAll('a')].map(a => ({ h: a.href, t: a.innerText.trim().slice(0, 60) })).filter(x => new RegExp(q, 'i').test(x.t + ' ' + x.h)), w.q);
    P({ links: links.slice(0, 10) });
    url = links.find(l => /goods\/\d+/.test(l.h))?.h;
  }
  if (!url) { P({ none: w.q }); continue; }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => P({ err: e.message }));
  await page.waitForTimeout(9000);
  P({ url, title: await page.title(), body: (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 900) });
  const id = url.match(/goods\/(\d+)/)?.[1];
  if (id) {
    const t = await page.evaluate(async id => (await fetch(`https://api.realme.com/in/product/detail?productId=${id}`)).text(), id).catch(e => 'ERR ' + e.message);
    P({ api: 'detail', t: t.slice(0, 6000) });
  }
  for (const s of seen) {
    // only the parts around prices
    const hits = [...s.t.matchAll(/.{0,160}(21999|22999|20999|24499).{0,160}/g)].slice(0, 6).map(m => m[0]);
    P({ u: s.u, hits });
  }
}
await browser.close();
