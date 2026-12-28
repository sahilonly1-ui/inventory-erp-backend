// Reliance Digital: price and stock with no location, with 160022 and with Mumbai (SITES = [slug]).
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser } = await launch();
const LOC = { none: null, chd: ['160022', 'Chandigarh', 'Chandigarh'], mum: ['400001', 'Mumbai', 'Maharashtra'] };
const out = {};
for (const [k, l] of Object.entries(LOC)) {
  const c = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  if (l) await c.addCookies([{ name: 'app_location_details', value: encodeURIComponent(JSON.stringify({ country: 'INDIA', country_iso_code: 'IN', pincode: l[0], city: l[1], state: l[2] })), domain: 'www.reliancedigital.in', path: '/' }]);
  if (l) await c.addInitScript(l => { try { const v = x => JSON.stringify({ ls_timestamp: Date.now(), value: x }); localStorage.setItem('m_userPincode', v(l[0])); localStorage.setItem('m_userCity', v(l[1])); localStorage.setItem('m_userState', v(l[2])); localStorage.setItem('m_userPincodeCityPair', v({ pincode: l[0], city: l[1], state: l[2] })); } catch { } }, l);
  for (const s of LIST) {
    const p = await c.newPage();
    await p.goto(`https://www.reliancedigital.in/product/${s}`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await p.waitForFunction(() => /add to cart|notify me|buy now|unavailable/i.test(document.body?.innerText || ''), null, { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(1500);
    const r = await p.evaluate(() => { const t = document.body.innerText; return [(t.match(/\b\d{6} - [A-Za-z ]+|Select[^\n]{0,20}(pincode|location)/i) || [''])[0], (t.match(/₹\s?[\d,]+/) || ['-'])[0], /currently unavailable online/i.test(t) ? 'UNAVAIL' : /^add to cart$/im.test(t) ? 'CART' : /^notify me$/im.test(t) ? 'NOTIFY' : '?', (t.match(/(not (serviceable|deliverable|available)[^\n]{0,50}|deliver(y|ed)? by[^\n]{0,30})/i) || [''])[0]].join(' '); }).catch(e => e.message.slice(0, 50));
    (out[s] ??= {})[k] = r; await p.close();
  }
  await c.close();
}
for (const [s, o] of Object.entries(out)) console.log('PROBE ' + s.slice(0, 40) + ' ' + JSON.stringify(o));
await browser.close();
