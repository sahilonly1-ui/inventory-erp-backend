// Research: Flipkart delivery location for a logged-out visitor, with map images and geolocation allowed.
import { chromium } from 'playwright';
const LIST = JSON.parse(process.env.SITES || '[]');
const P = (k, v) => console.log('PROBE ' + JSON.stringify({ k, v }));
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined, channel: process.env.CHROME_PATH ? undefined : (process.env.CHANNEL || 'chromium'), args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'] });
const context = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 },
  geolocation: { latitude: 30.7267591, longitude: 76.7653924 }, permissions: ['geolocation'],
});
await context.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
const seen = [];
context.on('request', r => {
  const u = r.url(); const b = r.postData() || '';
  if (/flipkart\.com/.test(u) && (/pincode|location|address|serviceab/i.test(u + b)) && seen.length < 40) seen.push({ m: r.method(), u: u.slice(0, 200), b: b.slice(0, 300) });
});
const snip = async page => page.evaluate(() => {
  const b = document.body.innerText; const i = b.search(/delivery & installation|deliver to|location not set|not deliverable|delivery by/i);
  return { at: location.href.slice(0, 160), text: b.slice(Math.max(0, i - 60), i + 300), nd: /not deliverable|not serviceable|cannot be delivered/i.test(b) };
}).catch(e => 'ERR ' + e.message);
const buttons = page => page.evaluate(() => [...new Set([...document.querySelectorAll('button,a,div,span')]
  .filter(e => e.childElementCount <= 1 && e.offsetParent && (e.textContent || '').trim().length > 1 && (e.textContent || '').trim().length < 40 && !/imagery|BESbswy/i.test(e.textContent))
  .map(e => (e.textContent || '').trim()))].slice(0, 50));
for (const it of LIST) {
  const page = await context.newPage();
  await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(7000);
  try {
    await page.getByText('Select delivery location', { exact: true }).first().click({ timeout: 8000 });
    await page.waitForTimeout(3000);
    P('sheet-buttons', await buttons(page));
    const inp = page.locator('input[placeholder*="pin code" i]').first();
    await inp.click({ timeout: 8000 });
    await inp.pressSequentially('160022', { delay: 120 });
    await page.waitForTimeout(3500);
    await page.getByText(/160022/).first().click({ timeout: 6000 });
    await page.waitForTimeout(9000);
    P('map', await snip(page));
    P('map-buttons', await buttons(page));
    const conf = page.getByText(/^(confirm( location)?|confirm & continue|save( address)?|continue|done|use this location|set location|proceed|confirm and proceed|save and continue)$/i);
    const n = await conf.count(); P('confirm-count', n);
    for (let k = 0; k < n && k < 4; k++) if (await conf.nth(k).isVisible()) { P('btn', await conf.nth(k).innerText()); await conf.nth(k).click({ timeout: 5000 }); await page.waitForTimeout(7000); break; }
    P('after', await snip(page));
  } catch (e) { P('error', e.message.slice(0, 300)); }
  const p2 = await context.newPage();
  await p2.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p2.waitForTimeout(7000);
  P('reopen', await snip(p2));
  P('requests', seen);
  P('cookies', (await context.cookies('https://www.flipkart.com')).map(c => c.name));
}
await browser.close();
