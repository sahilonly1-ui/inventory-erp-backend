// Research: how Flipkart takes a delivery pincode on a product page (SITES = [{url}]).
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
const P = (k, v) => console.log('PROBE ' + JSON.stringify({ k, v }));
const snip = async page => page.evaluate(() => {
  const b = document.body.innerText; const i = b.search(/delivery & installation|delivery details|deliver to|location not set|not deliverable/i);
  return { at: location.href, text: b.slice(Math.max(0, i - 80), i + 400), nd: /not deliverable|not serviceable|cannot be delivered/i.test(b),
    inputs: [...document.querySelectorAll('input')].filter(x => x.offsetParent).map(x => ({ ph: x.placeholder, name: x.name, type: x.type, ml: x.maxLength })) };
}).catch(e => 'ERR ' + e.message);
for (const it of LIST) {
  const page = await context.newPage();
  await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(7000);
  P('before', await snip(page));
  try {
    await page.getByText('Select delivery location', { exact: true }).first().click({ timeout: 8000 });
    await page.waitForTimeout(5000);
    P('after-click', await snip(page));
    const inp = page.locator('input[placeholder*="pin code" i]').first();
    await inp.click({ timeout: 8000 });
    await inp.pressSequentially('160022', { delay: 120 });
    await page.waitForTimeout(3500);
    P('suggestions', await page.evaluate(() => [...document.querySelectorAll('div,span,li,a')]
      .filter(e => e.childElementCount <= 3 && /160022|chandigarh/i.test(e.textContent || '') && (e.textContent || '').length < 160 && e.offsetParent)
      .slice(0, 12).map(e => ({ tag: e.tagName, t: (e.textContent || '').trim().slice(0, 120) }))));
    const sug = page.getByText(/160022/).filter({ hasNot: page.locator('input') }).first();
    await sug.click({ timeout: 6000 });
    await page.waitForTimeout(4000);
    P('after-pick', await snip(page));
    P('map-buttons', await page.evaluate(() => [...new Set([...document.querySelectorAll('button,a,div,span')]
      .filter(e => e.childElementCount <= 1 && e.offsetParent && (e.textContent || '').trim().length > 1 && (e.textContent || '').trim().length < 40 && !/imagery/i.test(e.textContent))
      .map(e => e.tagName + ':' + (e.textContent || '').trim()))].slice(0, 60)));
    const conf = page.getByText(/^(confirm( location)?|confirm & continue|save( address)?|continue|done|use this location|set location|proceed)$/i);
    const n = await conf.count();
    for (let k = 0; k < n && k < 4; k++) {
      if (await conf.nth(k).isVisible()) { P('btn', await conf.nth(k).innerText()); await conf.nth(k).click({ timeout: 5000 }).catch(e => P('btnerr', e.message.slice(0, 160))); await page.waitForTimeout(6000); break; }
    }
    P('after-submit', await snip(page));
  } catch (e) { P('error', e.message.slice(0, 300)); }
  const ck = (await context.cookies('https://www.flipkart.com')).map(c => ({ n: c.name, v: String(c.value).slice(0, 80), d: c.domain }));
  P('cookies', ck);
  P('storage', await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(k => [k, String(localStorage.getItem(k)).slice(0, 120)]))).catch(() => null));
  // Same product again in a new tab: does the pincode stick?
  const p2 = await context.newPage();
  await p2.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p2.waitForTimeout(7000);
  P('reopen', await snip(p2));
  await p2.close(); await page.close();
}
await browser.close();
