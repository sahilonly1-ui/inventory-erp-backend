import { chromium } from 'playwright';
const sites = JSON.parse(process.env.SITES || '[]');
const b = await chromium.launch({ channel: 'chrome' });
const ctx = await b.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
const seenRobots = new Set();
for (const url of sites) {
  const p = await ctx.newPage();
  try {
    const o = new URL(url).origin;
    if (!seenRobots.has(o)) { seenRobots.add(o);
      const r = await ctx.request.get(o + '/robots.txt', { timeout: 15000 }).catch(e => null);
      const t = r ? await r.text() : ''; console.log(`\n#### ROBOTS ${o} ${r?.status()} ${/<html/i.test(t) ? '(html)' : t.replace(/\s*\n\s*/g, ' | ').slice(0, 1200)}`); }
    const r = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await p.waitForTimeout(5000);
    for (let i = 0; i < 6; i++) { await p.mouse.wheel(0, 1500); await p.waitForTimeout(500); }
    const t = (await p.locator('body').innerText()).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
    const L = t.split('\n'); const keep = new Set();
    L.forEach((l, i) => { if (/amazon/i.test(l)) for (let k = Math.max(0, i - 3); k <= i + 6; k++) keep.add(k); });
    const links = await p.$$eval('a[href]', a => a.filter(x => /amazon/i.test(x.href + ' ' + x.innerText)).map(x => x.innerText.replace(/\s+/g, ' ').slice(0, 60) + ' -> ' + x.href));
    console.log(`\n==== ${url} status=${r?.status()} final=${p.url()} title=${await p.title()} chars=${t.length}`);
    console.log([...keep].sort((a, b) => a - b).map(i => L[i]).filter(x => x != null).join('\n').slice(0, 3500) || '(no amazon) ' + t.slice(0, 300).replace(/\n/g, ' / '));
    console.log('LINKS', [...new Set(links)].slice(0, 25).join('\n      '));
  } catch (e) { console.log(`\n==== ${url} ERR ${e.message.split('\n')[0]}`); }
  await p.close();
}
await b.close();
