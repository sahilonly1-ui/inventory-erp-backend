import { chromium } from 'playwright';
const sites = JSON.parse(process.env.SITES || '[]');
const b = await chromium.launch({ channel: 'chrome' });
const ctx = await b.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
for (const s of sites) {
  const [url, click, find] = Array.isArray(s) ? s : [s];
  const p = await ctx.newPage();
  const api = []; p.on('response', async r => { try { if (/json/.test(r.headers()['content-type'] || '')) { const t = await r.text(); if (/amazon/i.test(t)) api.push(r.request().method() + ' ' + r.url().slice(0, 200) + ' ' + t.length + ' :: ' + (t.match(/.{0,300}amazon.{0,500}/i)?.[0] ?? '')); } } catch {} });
  try {
    const r = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await p.waitForTimeout(5000);
    for (let i = 0; i < 5; i++) { await p.mouse.wheel(0, 1500); await p.waitForTimeout(400); }
    if (click) { await p.getByText(new RegExp(click, 'i')).filter({ visible: true }).first().click({ timeout: 8000 }).catch(e => console.log('click failed', e.message.split('\n')[0])); await p.waitForTimeout(5000); }
    const t = (await p.locator('body').innerText()).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
    const at = find ? Math.max(0, t.search(new RegExp(find, 'i')) - 100) : 0;
    console.log(`\n==== ${url} status=${r?.status()} final=${p.url()} chars=${t.length}\n${t.slice(at, at + 4500)}`);
    const raw = await p.content(); const m = raw.match(/href="[^"]*amazon[^"]*"/gi); console.log('HREFS', [...new Set(m || [])].slice(0, 12).join(' '));
    for (const a of api.slice(0, 4)) console.log('API', a);
  } catch (e) { console.log(`\n==== ${url} ERR ${e.message.split('\n')[0]}`); }
  await p.close();
}
await b.close();
