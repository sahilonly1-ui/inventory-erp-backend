// Samsung buy page: what each storage option card says, and the JSON the page loads.
import { chromium } from 'playwright-core';
const P = o => console.log('PROBE ' + JSON.stringify(o));
const want = JSON.parse(process.env.SITES || '[]');
const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({ locale: 'en-IN', viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36' });
for (const w of want) {
  const page = await ctx.newPage();
  const js = [];
  page.on('response', async r => {
    const u = r.url();
    if (!/json/.test(r.headers()['content-type'] || '')) return;
    try { const t = await r.text(); if (/stock|price/i.test(t) && /samsung/.test(u)) js.push({ u: u.slice(0, 200), len: t.length, t: t.slice(0, 1500) }); } catch {}
  });
  await page.goto(w.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => P({ err: e.message }));
  await page.waitForTimeout(10000);
  const cards = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => {
    const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
    return /^\d+\s*(GB|TB)\s*\|\s*\d+\s*GB/.test(t) && t.length < 160 && e.getBoundingClientRect().height > 30;
  }).map(e => ({ tag: e.tagName, cls: String(e.className).slice(0, 80), t: e.innerText.replace(/\s+/g, ' ').trim(), attrs: [...e.attributes].map(a => a.name + '=' + a.value.slice(0, 60)).join(' ') })).slice(0, 12));
  P({ url: w.url, cards });
  const btns = await page.evaluate(() => [...document.querySelectorAll('button, a')].map(b => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(t => /stock|buy|cart|notify/i.test(t)).slice(0, 20));
  P({ btns });
  for (const j of js.slice(0, 8)) P(j);
}
await browser.close();
