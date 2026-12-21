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
    try { const t = await r.text(); if (/stock|price/i.test(t) && /samsung/.test(u)) js.push({ u, len: t.length, t: t.slice(0, 1500) }); } catch {}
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
  const html = await page.content();
  P({ htmlLen: html.length });
  for (const code of ['SM-A176BZAMS', 'SM-A176BZBLS', 'SM-A176BZANS']) {
    const ms = [...html.matchAll(new RegExp(code.replace(/-/g, '\\-'), 'g'))].slice(0, 3).map(m => html.slice(Math.max(0, m.index - 250), m.index + 250).replace(/\s+/g, ' '));
    P({ code, around: ms });
  }
  const scripts = await page.evaluate(() => Object.keys(window).filter(k => /data|product|model|sku|config/i.test(k)).slice(0, 40));
  const shape = await page.evaluate(() => {
    const out = {};
    for (const k of ['BC_PRODUCTS', 'BC_MODEL', 'modelCodeList', 'PURCHASE_DATA']) {
      const v = window[k];
      out[k] = { type: Array.isArray(v) ? 'array' : typeof v, keys: v && typeof v === 'object' ? Object.keys(v).slice(0, 12) : null, sample: JSON.stringify(v)?.slice(0, 900) };
    }
    return out;
  });
  P({ shape });
  const api = js.find(j => /tokocommercewebservices\/v2\/in\/products/.test(j.u));
  if (api) {
    const full = await page.evaluate(async u => (await fetch(u)).text(), api.u.replace(/\.\.\.$/, '')).catch(e => 'ERR ' + e.message);
    P({ apiUrl: api.u });
    let arr = []; try { arr = JSON.parse(full); } catch { P({ raw: full.slice(0, 300) }); }
    if (arr.length > 1) P({ keys: Object.keys(arr[1]) });
    for (const x of arr) {
      if (!x.code) continue;
      P({ code: x.code, st: x.stock?.stockLevelStatus, lvl: x.stock?.stockLevel, price: x.price?.value, promo: x.promotionPrice?.value, sales: x.salesStatus, soon: x.isComingSoon, aem: x.aemSkuCode, pitch: String(x.salesPitch || '').slice(0, 60) });
    }
  }
}
await browser.close();
