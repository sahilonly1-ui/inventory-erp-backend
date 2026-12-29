// iTechArena price scraper — reads live prices and bank offers from Amazon,
// Flipkart, Croma, Reliance Digital and brand sites and posts them to the ERP.
// Runs on GitHub Actions (.github/workflows/price-scraper.yml) or any PC:
//
//   cd scraper && npm install && npx playwright install chromium
//   set AGENT_KEY=...   (same value as PRICE_AGENT_KEY on Render)
//   node index.mjs
//
// Env: AGENT_KEY (required) · API_BASE · LIMIT (products per run, default 100)
//      QUEUED_ONLY=1 (only products queued with "Check prices") · STORES=amazon,flipkart
//      HEADLESS=0 (watch it work) · CHROME_PATH (custom Chromium) · DEBUG_DIR (default ./debug)
//      WATCH=1 — stay running (showroom PC): poll the ERP every few seconds and
//                refresh anything queued within seconds; also keeps due items fresh.
//      CHANNEL=chrome — use the Google Chrome already installed on the machine.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realmeLive, debugFilesToDelete, classifyMiss, makeBudget, makeBreaker, isProductUrl, urlKey, pickBest, titleScore, extractOffers, searchQueries, storeSearchUrl, STORE_DOMAIN, MARKETPLACES, unwrapSearchLink, addsModelNumber, parseFlipkartPin, engineUrls, sitemapLocs, slugText, productSitemaps, googleUrl, isGoogleBlock, parseAmazonPanel, parseAmazonCards, parseOffer, wantedMemory, memoryOptionMatches, offerRawLines, parseFlipkartOffers, relianceOffers, brandSiteRule, brandUrlOk, brandScore, pickBrandPage as pickBrandPageAll, shopifyPick, memOf, memMatch, vtexPick, vtexListing, tidyListing, variantFromPage, familyTitle, flipkartSlug } from './lib.mjs';

const API = process.env.API_BASE || 'https://inventory-erp-backend-iplr.onrender.com/api/v1';
const KEY = process.env.AGENT_KEY;
const LIMIT = Number(process.env.LIMIT || 300);
const ONLY = (process.env.STORES || '').split(',').map(s => s.trim()).filter(Boolean);
const DEBUG = process.env.DEBUG_DIR || path.resolve('debug');
const WATCH = process.env.WATCH === '1';
// On the showroom PC keep it light: 2 products (≈10 tabs) at a time.
// On the showroom PC the scraper shares a laptop with the person using it, so it is
// run light: one product at a time, a few pages at most, no debug screenshots unless
// asked for, and at below-normal priority. GitHub's runner has the machine to itself
// and keeps the old settings. (Images, video and fonts are skipped in both — see launch.)
const ITEM_CONCURRENCY = Number(process.env.CONCURRENCY || (WATCH ? 1 : 6));
// Stores read at the same time for one product. In the cloud every store at once;
// on the showroom PC two, so at most two shop pages are open and the PC stays usable.
const STORE_CONCURRENCY = Number(process.env.STORE_CONCURRENCY || (WATCH ? 2 : 12));

// ── Being gentle with the showroom PC ───────────────────────────────────────
// The PC is also used for billing and office work, so the scraper only uses what
// is spare: it runs at below-normal priority (Chrome inherits it), pauses its own
// schedule while the PC is short of memory, and refreshes on schedule far less
// during shop hours. Products asked for from the ERP still run straight away.
const istHour = () => Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(new Date()));
const SHOP_FROM = Number(process.env.SHOP_FROM ?? 10), SHOP_TO = Number(process.env.SHOP_TO ?? 21);
const shopHours = () => { const h = istHour(); return h >= SHOP_FROM && h < SHOP_TO; };
const MIN_FREE_MB = Number(process.env.MIN_FREE_MB ?? 1200);
const freeMb = () => Math.round(os.freemem() / 1048576);
const memoryLow = () => freeMb() < MIN_FREE_MB;

// ── Watchdog ────────────────────────────────────────────────────────────────
// A shop page can hang the browser in a way no timeout inside Playwright catches
// (seen twice on the showroom PC: the scraper stopped mid-batch and never came back).
// So: every store gets a hard time limit, and in watch mode a watchdog restarts the
// whole scraper if nothing has moved for WATCHDOG_MIN minutes.
const STORE_TIMEOUT = Number(process.env.STORE_TIMEOUT_MIN ?? 4) * 60_000;
const WATCHDOG = Number(process.env.WATCHDOG_MIN ?? 20) * 60_000;
// A whole model (up to 30 colour/storage pages, each with its full photo gallery) takes 3–8 minutes.
const LISTING_TIMEOUT = Number(process.env.LISTING_TIMEOUT_MIN ?? 15) * 60_000;
let lastBeat = Date.now();
const beat = () => { lastBeat = Date.now(); };

/** scrapeStore with a hard time limit: a store that hangs is closed and left for the next run. */
async function scrapeStoreTimed(context, job, s) {
  const hold = {};
  let timer;
  const timedOut = new Promise(res => {
    timer = setTimeout(() => {
      hold.page?.close().catch(() => {});
      res({ store: s.store, status: 'error', skipped: true, note: `Timed out after ${Math.round(STORE_TIMEOUT / 60_000)} min — left for the next run` });
    }, STORE_TIMEOUT);
  });
  try { return await Promise.race([scrapeStore(context, job, { ...s, _hold: hold }), timedOut]); }
  finally { clearTimeout(timer); beat(); }
}

/** Runs fn over items with at most `limit` running at once, keeping the order of results. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const run = async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return out;
}
const DUMPS = !WATCH || process.env.DEBUG_DUMPS === '1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

if (!KEY && !process.env.SCRAPER_TEST) { console.error('AGENT_KEY is not set'); process.exit(1); }
fs.mkdirSync(DEBUG, { recursive: true });

// ── ERP API ────────────────────────────────────────────────────────────────
async function api(pathname, init = {}, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(API + pathname, {
        ...init,
        headers: { 'content-type': 'application/json', 'x-agent-key': KEY, ...(init.headers || {}) },
        signal: AbortSignal.timeout(90_000), // Render free tier can take ~50s to wake
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`${r.status} ${j?.error?.message || r.statusText}`);
      return j.data;
    } catch (e) {
      if (i >= tries || /^4\d\d /.test(e.message)) throw e;
      console.log(`  API retry ${i} (${e.message})`);
      await new Promise(r => setTimeout(r, 5000 * i));
    }
  }
}

// ── Browser ────────────────────────────────────────────────────────────────
async function launch() {
  let pw;
  try { pw = await import('playwright'); } catch { pw = await import('playwright-core'); }
  const browser = await pw.chromium.launch({
    headless: process.env.HEADLESS !== '0',
    executablePath: process.env.CHROME_PATH || undefined,
    // Full Chromium in new-headless mode looks like a normal browser to stores;
    // the slimmer "headless shell" is easier for bot checks to spot.
    channel: process.env.CHROME_PATH ? undefined : (process.env.CHANNEL || 'chromium'),
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox',
      // On the PC: fewer page processes and no background extras, to keep memory down.
      ...(WATCH ? ['--renderer-process-limit=2', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--mute-audio', '--js-flags=--max-old-space-size=512'] : [])],
  });
  const context = await browser.newContext({
    userAgent: UA, locale: 'en-IN', timezoneId: 'Asia/Kolkata',
    viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { 'Accept-Language': 'en-IN,en;q=0.9' },
  });
  await context.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  watchFlipkartUa(context);
  // Croma decides stock by delivery pincode (Mumbai by default): use the showroom's
  // pincode so "available" means available in Chandigarh.
  await context.addInitScript(pin => {
    try {
      if (!/(^|\.)croma\.com$/.test(location.hostname)) return;
      if (localStorage.getItem('itaPin') === pin.code) return;
      localStorage.setItem('pincodeLatLong', JSON.stringify({ pincode: pin.code, latitude: pin.lat, longitude: pin.lng }));
      localStorage.setItem('3hrPincode', JSON.stringify(pin.code));
      localStorage.setItem('cityName', pin.city);
      localStorage.setItem('itaPin', pin.code);
      document.cookie = `localStoragePincode="${pin.code}"; path=/; domain=.croma.com`;
    } catch { /* storage blocked — Croma falls back to its default */ }
  }, { code: process.env.PINCODE || '160022', lat: 30.7333, lng: 76.7794, city: process.env.PIN_CITY || 'Chandigarh' });
  // Reliance Digital assumes Mumbai (400001) for a visitor without a location: same prices, but its
  // stock is Mumbai's (Marshall Motif 2: "Add to cart" there, "Currently unavailable" in Chandigarh).
  const at = { pin: process.env.PINCODE || '160022', city: process.env.PIN_CITY || 'Chandigarh', state: process.env.PIN_STATE || 'Chandigarh' };
  await context.addCookies([{ name: 'app_location_details', domain: 'www.reliancedigital.in', path: '/',
    value: encodeURIComponent(JSON.stringify({ country: 'INDIA', country_iso_code: 'IN', pincode: at.pin, city: at.city, state: at.state })) }]);
  await context.addInitScript(at => {
    try {
      if (!/(^|\.)reliancedigital\.in$/.test(location.hostname)) return;
      const put = (k, value) => localStorage.setItem(k, JSON.stringify({ ls_timestamp: Date.now(), value }));
      put('m_userPincode', at.pin); put('m_userCity', at.city); put('m_userState', at.state);
      put('m_userPincodeCityPair', { pincode: at.pin, city: at.city, state: at.state });
    } catch { /* storage blocked — Reliance falls back to Mumbai */ }
  }, at);
  // Images, fonts and video are not needed to read a price — skipping them roughly halves load time.
  await context.route('**/*', route => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  return { browser, context };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50);

// Flipkart's price, seller and stock depend on the delivery pincode. A visitor with no location is
// shown the cheapest seller anywhere in India: Poco C71 read ₹8,999 from a seller who doesn't deliver
// to Chandigarh, while with any pincode set the page says ₹12,999 from another seller. The website
// copied ₹8,999 and an order came in. So every Flipkart price is asked for the showroom's pincode.
// Setting the pincode on the scraping session itself made Flipkart answer every later page with its
// "Wow, looks like all of India is here!" waiting page, so the question is asked in a separate,
// throwaway browser session instead: one Flipkart page there, and for each product one call to
// Flipkart's own page API (the call its location picker makes) with the pincode.
const PIN = process.env.PINCODE || '160022';
const FK_RENEW_MAX = 15;
let fkSide = null, fkRenewals = 0, fkXua = null, fkQueue = Promise.resolve();
function watchFlipkartUa(context) {
  context.on('request', r => { if (/rome\.api\.flipkart\.com/.test(r.url())) { const h = r.headers()['x-user-agent']; if (h) fkXua = h; } });
}
/** The separate session: { page, warm }. warm = Flipkart has already taken the pincode in it. */
async function flipkartSideSession(mainCtx) {
  if (fkSide) return fkSide;
  const browser = mainCtx.browser();
  if (!browser) return null;
  const ctx = await browser.newContext({ userAgent: UA, locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { 'Accept-Language': 'en-IN,en;q=0.9' } });
  await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  watchFlipkartUa(ctx);
  await ctx.route('**/*', route => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  const page = await ctx.newPage();
  await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
  await sleep(5000);
  return (fkSide = { page, warm: false });
}
/**
 * The product as a customer at the showroom's pincode gets it: { price, mrp, buyable }, or null when
 * Flipkart doesn't answer — the reading then goes out without a pincode and is not used for the website.
 * One product at a time: see the note on the first answer below.
 */
function flipkartAtPin(mainCtx, url) {
  const next = fkQueue.then(() => flipkartAtPinNow(mainCtx, url)).catch(() => null);
  fkQueue = next;
  return next;
}
async function flipkartAtPinNow(mainCtx, url) {
  if (fkSide?.page.isClosed()) fkSide = null;                       // its browser was restarted
  if (fkRenewals >= FK_RENEW_MAX && !fkSide?.warm) return null;     // refused all along this run
  const u = new URL(url);
  const ask = async (side, tries) => {
    for (let k = 0; k < tries; k++) {
      if (k) await sleep(2000);
      const t = await side.page.evaluate(async ({ pin, xua, pageUri }) => {
        const res = await fetch('https://2.rome.api.flipkart.com/api/4/page/fetch?cacheFirst=false', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-User-Agent': xua || (navigator.userAgent + ' FKUA/msite/0.0.4/msite/Mobile') },
          body: JSON.stringify({ pageUri, locationContext: { pincode: pin }, isReloadRequest: true }),
        });
        return res.status === 200 ? await res.text() : null;
      }, { pin: PIN, xua: fkXua, pageUri: u.pathname + u.search }).catch(() => null);
      if (t) return t;
    }
    return null;
  };
  // Flipkart refuses some sessions outright and answers others: a refused one is replaced at once
  // (a few times per product, FK_RENEW_MAX per run, so a bad day doesn't slow every page down).
  for (let attempt = 0; attempt < 3; attempt++) {
    const side = await flipkartSideSession(mainCtx);
    if (!side) return null;
    let refused = false;
    // The FIRST answer of a session only takes the pincode: its price is still the no-location one
    // (Poco C71: ₹8,999, then ₹12,999 from the second answer on). It is always thrown away.
    if (!side.warm) {
      if (await ask(side, 2)) { side.warm = true; await sleep(1200); } else refused = true;
    }
    if (!refused) {
      const t = await ask(side, 2);
      const out = parseFlipkartPin(t, PIN);
      if (out) return out;
      if (t) break;        // answered, but no clear price for this product: a new session won't help
      refused = true;
    }
    if (fkRenewals >= FK_RENEW_MAX) break;
    fkRenewals++;
    fkSide = null;
    await side.page.context().close().catch(() => {});
    await sleep(1500);
  }
  console.log(`  flipkart: price for ${PIN} not answered`);
  return null;
}

async function open(page, url, { waitPrice = true } = {}) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  if (!waitPrice) { await sleep(400); return; }
  await page.keyboard.press('Escape').catch(() => {}); // Flipkart's login popup
  // Wait for a rupee amount to render (Croma / Reliance draw prices with JS).
  await page.waitForFunction(() => /₹\s?\d/.test(document.body?.innerText || ''), null, { timeout: 5_000 }).catch(() => {});
  // Amazon streams its 1–2 MB page: a ₹ in the header shows up long before the
  // price block and buy box. On a slow PC the price was read too early.
  if (/amazon\./.test(url)) await amazonSettle(page);
  await sleep(300);
}

const AMAZON_READY = '#corePriceDisplay_desktop_feature_div .a-price-whole, #corePrice_feature_div .a-offscreen, #apex_desktop .a-price-whole, ' +
  '#twister-plus-price-data-price, #outOfStock, #buybox-see-all-buying-choices, #add-to-cart-button, #availability';
async function amazonSettle(page, ms = 20_000) {
  await page.waitForSelector(AMAZON_READY, { state: 'attached', timeout: ms }).catch(() => {});
  await page.waitForLoadState('load', { timeout: ms }).catch(() => {});
}

async function isBlocked(page) {
  const t = (await page.title().catch(() => '')).toLowerCase();
  const body = (await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || '').catch(() => '')).toLowerCase();
  if (t.includes('robot check') || body.includes('enter the characters you see below')) return 'captcha';
  // Amazon's soft blocks for cloud servers: a fake 404 or a "rush hour" 503.
  if (t.includes('page not found') && body.includes('not a functioning page')) return 'soft block (404)';
  if (t.includes('503') || body.includes("it's rush hour")) return 'soft block (503)';
  if (body.includes('access denied') || t.includes('access denied') || body.includes('are you a human')) return 'access denied';
  if (body.length < 200) return 'empty page';
  return null;
}

async function debugDump(page, name) {
  if (!DUMPS) return;   // on the PC only when DEBUG_DUMPS=1 (see ITEM_CONCURRENCY)
  try {
    await page.screenshot({ path: path.join(DEBUG, `${name}.png`), fullPage: false });
    fs.writeFileSync(path.join(DEBUG, `${name}.html`), await page.content());
  } catch { /* best effort */ }
}

// Amazon sometimes answers a new browser with a one-button "Continue shopping"
// page before the real one. Pressing it sets a cookie and lets us through.
async function passInterstitial(page, url) {
  const body = await page.evaluate(() => (document.body?.innerText || '').slice(0, 2000)).catch(() => '');
  if (!/continue shopping|click the button below to continue/i.test(body) || body.length > 1500) return false;
  const btn = page.locator('button:has-text("Continue shopping"), a:has-text("Continue shopping"), input[type="submit"]').first();
  if (await btn.count()) {
    await Promise.all([page.waitForLoadState('domcontentloaded').catch(() => {}), btn.click({ timeout: 5000 }).catch(() => {})]);
    await sleep(1500);
  }
  await open(page, url);
  return true;
}

async function pageSnippet(page) {
  const title = await page.title().catch(() => '');
  const text = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160)).catch(() => '');
  return `title "${title.slice(0, 70)}" · text "${text}"`;
}

// What happened on each store, written to the GitHub run page (public) so
// failures can be diagnosed without logs.
const diag = [];
// Stores that are blocking this run are skipped for a while instead of being tried (and failing) for every product.
const breaker = makeBreaker();

// ── Politeness: at most N pages open per store at once ────────────────────
// Bursts of parallel requests are what get a server blocked. Amazon is the
// strictest, so it gets one page at a time with a short gap.
const STORE_SLOTS = WATCH
  ? { amazon: 1, flipkart: 2, croma: 2, reliance: 2, official: 2, engine: 1, google: 1 }   // a laptop someone is using: at most a few pages at once
  : { amazon: 1, flipkart: 3, croma: 3, reliance: 3, official: 4, engine: 2, google: 1 };
// Google is searched one query at a time with a human-ish pause, which is what
// keeps it from showing its "unusual traffic" page.
const GAP_MS = WATCH ? { amazon: 400, engine: 300, google: 2500 } : { amazon: 1200, engine: 800, google: 4000 };
const slots = {};
async function withSlot(key, fn) {
  const s = (slots[key] ||= { busy: 0, waiters: [] });
  if (s.busy >= (STORE_SLOTS[key] ?? 3)) await new Promise(r => s.waiters.push(r));
  s.busy++;
  try { return await fn(); }
  finally {
    if (GAP_MS[key]) await sleep(GAP_MS[key] + Math.random() * 600);
    s.busy--; s.waiters.shift()?.();
  }
}

// ── Finding the product through Bing / DuckDuckGo ─────────────────────────
// "site:amazon.in JBL PartyBox 130" finds the product page without touching the
// store's own search, which is what stores block first.
async function findViaEngine(_page, store, job, domain) {
  // Its own tab: a store page that is still loading or failed can't interrupt it.
  const page = await _page.context().newPage();
  try { return await engineSearch(page, store, job, domain); }
  finally { await page.close().catch(() => {}); }
}
async function engineSearch(page, store, job, domain) {
  const queries = searchQueries(job.name, job.brand, job.variant);
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  let why = '';
  for (const url of engineUrls(domain, queries[queries.length - 1])) {
    try {
      await withSlot('engine', () => open(page, url, { waitPrice: false }));
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href, text: (a.innerText || a.title || '').trim().slice(0, 300) })));
      const byKey = new Map();
      for (const l of links) {
        const href = unwrapSearchLink(l.href);
        if (!isProductUrl(store, href)) continue;
        try { const h = new URL(href).hostname.replace(/^www\./, ''); if (!(h === domain || h.endsWith('.' + domain))) continue; } catch { continue; }
        if (store === 'official' && !brandUrlOk(domain, href)) continue;
        const k = urlKey(store, href);
        const text = l.text.replace(/\s*[-|:]\s*(amazon\.in|flipkart|croma|reliance digital)[\s\S]*$/i, '');
        const prev = byKey.get(k);
        if (!prev || text.length > prev.text.length) byKey.set(k, { href, text });
      }
      const hit = store === 'official' ? pickBrandPageAll(name, job.brand, [...byKey.values()]) : pickBest(name, job.brand, [...byKey.values()]);
      if (hit) return { hit };
      const host = new URL(url).hostname.replace(/^(www|html|in)\./, '');
      why += `${host}: ${byKey.size} links` + (byKey.size ? '' : ` ("${(await page.title().catch(() => '')).slice(0, 40)}")`) + '; ';
    } catch (e) { why += `${url.slice(8, 30)}: ${e.message.slice(0, 60)}; `; }
  }
  return { hit: null, why };
}

// ── Google: one search per product, links for every store at once ─────────
// Tries the EAN first (exact when a store shows it), then the product name. If
// Google shows its captcha, it is skipped for 30 minutes and the other methods
// (sitemap, store search, Bing/Yahoo/Brave) carry on.
let googleBlockedUntil = 0;
async function googleDiscover(context, job, stores) {
  const want = (stores || []).filter(s => !s.url && (s.store !== 'official' || (s.officialSite && !MARKETPLACES.includes(s.officialSite))));
  if (!want.length || Date.now() < googleBlockedUntil || process.env.GOOGLE === '0') return {};
  const domainOf = s => (s.store === 'official' ? s.officialSite : STORE_DOMAIN[s.store]);
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const queries = [...(job.ean && /^\d{8,14}$/.test(job.ean) ? [job.ean] : []), searchQueries(job.name, job.brand, job.variant)[0]];
  const found = {};
  job._googleOk = false;
  const page = await context.newPage();
  try {
    for (const q of queries) {
      const missing = want.filter(s => !found[s.store]);
      if (!missing.length) break;
      await withSlot('google', () => open(page, googleUrl(q), { waitPrice: false }));
      const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 3000)).catch(() => '');
      if (isGoogleBlock(page.url(), text)) {
        googleBlockedUntil = Date.now() + 30 * 60_000;
        diag.push({ store: 'google', product: job.name, what: 'google captcha — paused 30 min', detail: page.url().slice(0, 80) });
        break;
      }
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => ({
        href: a.href, text: (a.querySelector('h3')?.innerText || a.innerText || '').trim().slice(0, 300),
      })));
      if (links.length > 15) job._googleOk = true;   // a real results page, not an error
      const isEanQuery = q === job.ean;
      for (const s of missing) {
        const domain = domainOf(s);
        const cands = [];
        for (const l of links) {
          const href = unwrapSearchLink(l.href);
          if (!isProductUrl(s.store, href)) continue;
          try { const h = new URL(href).hostname.replace(/^www\./, ''); if (!(h === domain || h.endsWith('.' + domain))) continue; } catch { continue; }
          if (s.store === 'official' && !brandUrlOk(domain, href)) continue;
          cands.push({ href, text: l.text.replace(/\s*[-|:]\s*(amazon\.in|flipkart|croma|reliance digital)[\s\S]*$/i, '') });
        }
        // An EAN hit is exact even when the title is worded differently; still
        // require the model number + brand check so a wrong page is never used.
        const hit = s.store === 'official' ? pickBrandPageAll(name, job.brand, cands, isEanQuery ? 0.5 : 0.55) : pickBest(name, job.brand, cands, isEanQuery ? 0.5 : 0.55);
        if (hit) found[s.store] = hit.href;
      }
    }
  } catch (e) {
    diag.push({ store: 'google', product: job.name, what: 'google error', detail: String(e.message).slice(0, 120) });
  } finally { await page.close().catch(() => {}); }
  return found;
}

// ── Brand sites: read the product list from the sitemap ────────────────────
// Brand sites (in.jbl.com, samsung.com …) often block or JS-render their search,
// but publish every product URL in sitemap.xml. Loaded once per site per run.
const sitemapCache = new Map();
function loadSitemap(context, domain) {
  if (!sitemapCache.has(domain)) sitemapCache.set(domain, (async () => {
    const get = async u => {
      try {
        const r = await context.request.get(u, { timeout: 30_000, headers: { 'User-Agent': UA, Accept: 'application/xml,text/xml,text/plain,*/*' } });
        return r.ok() ? await r.text() : '';
      } catch { return ''; }
    };
    const base = `${process.env.SITEMAP_PROTO || 'https'}://${domain}`;
    const robots = await get(`${base}/robots.txt`);
    let roots = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]).filter(u => u.includes(domain.replace(/^www\./, '')));
    if (!roots.length) roots = [`${base}/sitemap_index.xml`, `${base}/sitemap.xml`];
    const urls = new Set();
    for (const root of roots.slice(0, 4)) {
      const xml = await get(root);
      const locs = sitemapLocs(xml);
      if (!locs.length) continue;
      const children = /<sitemapindex/i.test(xml) ? productSitemaps(locs) : [];
      if (children.length) {
        for (const c of children) {
          const cx = await get(c);
          // A second level of index (Shopify: sitemap.xml → sitemap_products_1.xml).
          const cl = sitemapLocs(cx);
          if (/<sitemapindex/i.test(cx)) for (const g of productSitemaps(cl).slice(0, 6)) sitemapLocs(await get(g)).forEach(u => urls.add(u));
          else cl.forEach(u => urls.add(u));
          if (urls.size > 60_000) break;
        }
      } else locs.forEach(u => urls.add(u));
      if (urls.size) break;
    }
    return [...urls].filter(u => !/\.(jpg|jpeg|png|webp|gif|pdf)(\?|$)/i.test(u));
  })());
  return sitemapCache.get(domain);
}

async function findViaSitemap(context, job, domain) {
  const urls = await loadSitemap(context, domain);
  if (!urls.length) return { hit: null, why: 'sitemap: none; ' };
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const cands = urls.filter(href => brandUrlOk(domain, href)).map(href => ({ href, text: `${job.brand || ''} ${slugText(href)}` }));
  const hit = pickBrandPageAll(name, job.brand, cands);
  return hit ? { hit } : { hit: null, why: `sitemap: ${urls.length} urls, no match; ` };
}

// ── Store catalogues: Reliance Digital and Croma ──────────────────────────
// Both stores' search pages are drawn from their own catalogue APIs. Reading those
// gives every listing's exact name, price, MRP, stock and EAN — no page parsing, and
// an EAN match is certain. Reliance's API only answers from inside its own pages
// (a plain request is refused), so it is called from a reliancedigital.in tab.
const relPages = new WeakMap();
function reliancePage(context) {
  if (!relPages.has(context)) relPages.set(context, (async () => {
    const p = await context.newPage();
    await p.goto('https://www.reliancedigital.in/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await p.waitForTimeout(3000);
    return p;
  })().catch(e => { relPages.delete(context); throw e; }));
  return relPages.get(context);
}
async function relianceSearch(context, q) {
  const p = await reliancePage(context);
  const items = await p.evaluate(async q => {
    const r = await fetch(`/ext/raven-api/catalog/v1.0/products?q=${encodeURIComponent(q)}&page_id=*&page_no=1&page_size=24&page_type=number`, { headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    const pg = x => { try { return JSON.parse((x._custom_meta || []).find(m => m.key === 'pg_offer')?.value || 'null'); } catch { return null; } };
    return (j.items || []).map(x => ({ name: x.name, slug: x.slug, sellable: x.sellable, price: x.price?.effective?.min, mrp: x.price?.marked?.min, ean: x.attributes?.identifier?.ean || [], pg: pg(x) }));
  }, q).catch(() => null);
  return items;
}
async function cromaSearch(context, q) {
  try {
    const r = await context.request.get(`https://api.croma.com/searchservices/v1/search?currentPage=0&query=${encodeURIComponent(q)}%3Arelevance&fields=FULL&channel=WEB`,
      { timeout: 25_000, headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!r.ok()) return null;
    const j = await r.json();
    return (j.products || []).map(x => ({ name: x.name, url: x.url, price: x.price?.value ?? x.pincodePrice?.value, mrp: x.mrp?.value, ean: x.ean ? [x.ean] : [] }));
  } catch { return null; }
}
/** Find the product in Reliance's / Croma's catalogue. Returns { hit, data } or { why }. */
async function findInCatalogue(context, job, store, bad = []) {
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const badKeys = new Set(bad.map(b => urlKey(store, b)));
  const ean = job.ean && /^\d{8,14}$/.test(job.ean) ? job.ean : null;
  const queries = [...(ean ? [ean] : []), ...searchQueries(job.name, job.brand, job.variant)];
  let seen = 0, answered = false, best = null;
  for (const q of [...new Set(queries)]) {
    const items = store === 'reliance' ? await relianceSearch(context, q) : await cromaSearch(context, q);
    if (!items) continue;
    answered = true;
    seen += items.length;
    const cands = items.map(x => ({
      href: store === 'reliance' ? `https://www.reliancedigital.in/product/${x.slug}` : new URL(x.url, 'https://www.croma.com').href,
      text: x.name, x,
    })).filter(c => c.x.name && !badKeys.has(urlKey(store, c.href)));
    const byEan = ean && cands.find(c => (c.x.ean || []).includes(ean));
    const hit = byEan ? { ...byEan, score: 1 } : pickBest(name, job.brand, cands);
    if (hit && (!best || hit.score > best.score)) best = hit;
    if (best && (byEan || best.score >= 0.8)) break;
  }
  if (!best) return { hit: null, why: answered ? `${store} catalogue: ${seen} listings, none ours; ` : `${store} catalogue: no answer; ` };
  const x = best.x;
  const price = Number(x.price) || null, mrp = Number(x.mrp) || null;
  return {
    hit: { href: best.href, text: x.name },
    data: price ? { price, mrp: mrp && mrp > price ? mrp : null, inStock: store === 'reliance' ? (x.sellable === false ? false : null) : null,   // sellable=true is also set for shop-only products, so it proves nothing
      title: x.name, url: best.href, pg: x.pg || null, how: `${store === 'reliance' ? 'Reliance' : 'Croma'} catalogue` } : null,
  };
}

// ── Brand sites: the store's own catalogue ────────────────────────────────
// Each brand's Indian store is searched the way the site itself works (see
// BRAND_SITE_RULES): Shopify's search API, VTEX's catalogue API, or the list of
// Indian product pages in its sitemap / product-list page. Plain HTTP — no page
// rendering, no bot checks — so it is fast and works from the PC and the cloud.
const brandHost = d => (String(d).split('.').length > 2 ? d : `www.${d}`);
async function brandGet(context, url, accept = 'application/json,text/html,application/xml,*/*') {
  try {
    const r = await context.request.get(url, { timeout: 25_000, headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-IN,en;q=0.9' } });
    return r.ok() ? await r.text() : null;
  } catch { return null; }
}
const brandJson = async (context, url) => { const t = await brandGet(context, url, 'application/json'); try { return t ? JSON.parse(t) : null; } catch { return null; } };

const shopifyCache = new Map();
/** Does this brand site run on Shopify (answers its search API)? Asked once per site. */
function isShopify(context, domain) {
  const rule = brandSiteRule(domain);
  if (rule?.shopify) return Promise.resolve(true);
  if (rule) return Promise.resolve(false);
  if (!shopifyCache.has(domain)) shopifyCache.set(domain, brandJson(context, `https://${brandHost(domain)}/search/suggest.json?q=a&resources[type]=product&resources[limit]=1`)
    .then(j => !!j?.resources?.results));
  return shopifyCache.get(domain);
}

const brandListCache = new Map();
/** Every Indian product page a brand site lists (sitemaps / product-list pages in its rule). */
function brandPages(context, domain) {
  const rule = brandSiteRule(domain);
  if (!rule || (!rule.sitemaps && !rule.lists && !rule.renders)) return Promise.resolve(null);
  if (!brandListCache.has(domain)) brandListCache.set(domain, (async () => {
    const urls = new Set();
    for (const sm of rule.sitemaps || []) {
      const xml = await brandGet(context, sm, 'application/xml,text/xml,*/*');
      if (!xml) continue;
      let locs = sitemapLocs(xml);
      if (/<sitemapindex/i.test(xml)) {
        const kids = productSitemaps(locs);
        locs = [];
        for (const k of kids) locs.push(...sitemapLocs(await brandGet(context, k, 'application/xml,*/*') || ''));
      }
      locs.filter(u => brandUrlOk(domain, u)).forEach(u => urls.add(u));
    }
    for (const lp of rule.lists || []) {
      const html = await brandGet(context, lp, 'text/html');
      if (!html) continue;
      for (const m of html.matchAll(/(?:href=|["'(])["']?((?:https?:)?\/\/[^"'\s)<>]+|\/[a-z0-9_-]+\/[^"'\s)<>]+)["')]/gi)) {
        try { const u = new URL(m[1].replace(/&amp;/g, '&'), lp); u.search = ''; if (brandUrlOk(domain, u.href)) urls.add(u.href.replace(/\/+$/, '')); } catch { /* bad link */ }
      }
    }
    const out = [...urls].map(href => ({ href, text: slugText(href) }));
    // Store pages drawn by script: open them and read each product link with its name.
    for (const rp of rule.renders || []) {
      const page = await context.newPage();
      try {
        await page.goto(rp, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForTimeout(6000);
        for (let k = 0; k < 4; k++) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(800); }
        const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href.split('?')[0], text: (a.innerText || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 200) })));
        const by = new Map();
        for (const l of links) if (brandUrlOk(domain, l.href) && l.text && l.text.length > (by.get(l.href)?.text.length || 0)) by.set(l.href, l);
        out.push(...by.values());
      } catch { /* page would not load — the other routes still run */ }
      finally { await page.close().catch(() => {}); }
    }
    return out;
  })());
  return brandListCache.get(domain);
}

async function findOnBrandSite(context, job, domain, bad = []) {
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const rule = brandSiteRule(domain) || {};
  const base = `https://${brandHost(domain)}`;
  const badKeys = new Set(bad.map(b => urlKey('official', b)));
  const pickBrandPage = (n, b, cands) => pickBrandPageAll(n, b, cands.filter(c => !badKeys.has(urlKey('official', c.href))));
  let why = '';
  if (await isShopify(context, domain)) {
    const seen = new Map();
    for (const q of searchQueries(job.name.replace(/\(?\b\d{1,2}\s*(gb)?\s*[/+|]\s*\d{2,4}\s*(gb|tb)?\)?|\b\d{1,4}\s*(gb|tb)\b/gi, ' '), job.brand, job.variant)) {
      const j = await brandJson(context, `${rule.shopifyApi || base}/search/suggest.json?q=${encodeURIComponent(q)}&resources[type]=product&resources[limit]=10`);
      const list = j?.resources?.results?.products;
      if (!Array.isArray(list)) { why += `shopify search: no answer; `; continue; }
      for (const p of list) {
        const href = new URL(String(p.url || '').split('?')[0], base).href;
        // The page name (handle) first: it often carries what a title leaves out ("…-buds-s-…").
        if (!seen.has(href)) seen.set(href, { href, text: `${job.brand || ''} ${slugText(href).replace(/^products\s+/i, '')} ${p.title || ''}` });
      }
      const hit = pickBrandPage(name, job.brand, [...seen.values()]);
      if (hit) return { hit };
    }
    why += `shopify search: ${seen.size} products, none ours; `;
  }
  if (rule.vtex) {
    for (const q of searchQueries(job.name, job.brand, job.variant).reverse()) {
      const j = await brandJson(context, `${base}/api/catalog_system/pub/products/search?ft=${encodeURIComponent(q.replace(/\(?\b\d{1,2}\s*(gb)?\s*[/+|]\s*\d{2,4}\s*(gb|tb)?\)?/gi, ' ').replace(/\s+/g, ' ').trim())}&_from=0&_to=19`);
      const v = Array.isArray(j) ? vtexPick(j, name, job.brand) : null;
      if (v) return { hit: { href: v.url, text: v.title }, data: v };
      why += `catalogue: ${Array.isArray(j) ? j.length : 'no answer'} for "${q}"; `;
    }
  }
  for (const tpl of rule.searches || []) {
    const seen = new Map();
    for (const q of searchQueries(job.name, job.brand, job.variant).reverse()) {
      const html = await brandGet(context, tpl.replace('{q}', encodeURIComponent(q.replace(/\(?\b\d{1,2}\s*(gb)?\s*[/+|]\s*\d{2,4}\s*(gb|tb)?\)?/gi, ' ').replace(/\s+/g, ' ').trim())), 'text/html');
      for (const m of (html || '').matchAll(/(?:href=|["'(])["']?((?:https?:)?\/\/[^"'\s)<>]+|\/[a-z0-9_-]+\/[^"'\s)<>]+)["')]/gi)) {
        try { const u = new URL(m[1].replace(/&amp;/g, '&'), tpl); u.search = ''; if (brandUrlOk(domain, u.href)) seen.set(u.href, { href: u.href, text: `${job.brand || ''} ${slugText(u.href)}` }); } catch { /* bad link */ }
      }
      const hit = pickBrandPage(name, job.brand, [...seen.values()]);
      if (hit) return { hit };
    }
    why += `site search: ${seen.size} pages, none ours; `;
  }
  // Xiaomi's list page shows only current models; its item API answers any model's
  // page name ("redmi-15c-5g") directly, so try the names the product would have.
  if (/^mi\.com$/.test(domain)) {
    const core = job.name.replace(/\(?\b\d{1,2}\s*(gb)?\s*[/+|]\s*\d{2,4}\s*(gb|tb)?\)?|\b\d{1,4}\s*(gb|tb)\b/gi, ' ').replace(/\bxiaomi\b(?=\s+(redmi|poco))/i, ' ');
    const slug = core.toLowerCase().replace(/[^a-z0-9+]+/g, '-').replace(/\+/g, '-plus').replace(/^-+|-+$/g, '');
    for (const tag of [...new Set([slug, slug.replace(/-5g$/, ''), slug.endsWith('-5g') ? slug : `${slug}-5g`])]) {
      const j = await brandJson(context, `https://in-go.buy.mi.com/in/v2/item/productdetail?tag=${tag}`);
      const spu = j?.data?.item_detail?.spu_list?.[0];
      if (spu && brandScore(name, job.brand, `${job.brand || ''} ${spu.spu_name || tag}`) >= 0.55 && !badKeys.has(urlKey('official', `https://www.mi.com/in/product/${tag}`))) {
        return { hit: { href: `https://www.mi.com/in/product/${tag}`, text: spu.spu_name || tag } };
      }
    }
    why += 'mi item lookup: no page; ';
  }
  const pages = await brandPages(context, domain);
  // Samsung lists only some models' buy pages in its sitemap; the rest are at a fixed address.
  if (/^samsung\.com$/.test(domain) && !(pages && pickBrandPage(name, job.brand, pages.map(p => ({ href: p.href, text: `${job.brand || ''} ${p.text}` }))))) {
    const core = job.name.replace(/\(?\b\d{1,2}\s*(gb)?\s*[/+|]\s*\d{2,4}\s*(gb|tb)?\)?|\b\d{1,4}\s*(gb|tb)\b/gi, ' ').replace(/\bsamsung\b/i, ' ');
    const slug = core.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const kinds = /buds/.test(slug) ? ['audio-sound/galaxy-buds'] : /watch/.test(slug) ? ['watches'] : /tab/.test(slug) ? ['tablets'] : ['smartphones'];
    for (const kind of kinds) for (const sl of [...new Set([slug.replace(/-5g$/, ''), slug])]) {
      const href = `https://www.samsung.com/in/${kind}/${sl}/buy/`;
      if (badKeys.has(urlKey('official', href))) continue;
      try {
        const r = await context.request.get(href, { timeout: 25_000, headers: { 'User-Agent': UA, Accept: 'text/html' } });
        if (r.ok() && r.url().includes(`/${sl}/buy`)) return { hit: { href, text: sl } };
      } catch { /* next */ }
    }
    why += 'samsung buy page: none; ';
  }
  if (pages) {
    const hit = pickBrandPage(name, job.brand, pages.map(p => ({ href: p.href, text: `${job.brand || ''} ${p.text}` })));
    if (hit) return { hit };
    why += `site list: ${pages.length} pages, none ours; `;
  }
  return { hit: null, why };
}

/**
 * Price / stock straight from the brand store's own product data (Shopify product
 * JSON, VTEX catalogue), for the product's RAM / storage. null when the site has none.
 */
/**
 * Samsung buy pages list every colour × storage model code (window.BC_PRODUCTS) with its
 * storage name; Samsung's shop API answers price and stock per code, and leaves out codes
 * that can't be bought ("Get stock alert"). Reading those beats the page, which shows the
 * preselected variant's price even when ours is out of stock.
 */
/**
 * Apple buy pages ("Buy iPhone 17") list every colour × capacity in
 * window.PRODUCT_SELECTION_BOOTSTRAP, each with its own price key. The page text shows the
 * cheapest capacity first, so a 512GB model read ₹99,900 (the 256GB price): pick ours by
 * storage (and colour when we have it) instead.
 */
async function appleData(page, job) {
  const data = await page.evaluate(() => {
    const d = window.PRODUCT_SELECTION_BOOTSTRAP?.productSelectionData;
    if (!d?.products?.length) return null;
    const pr = d.displayValues?.prices || {};
    const colours = {};
    for (const [k, v] of Object.entries(d.displayValues?.dimensionColor || {})) if (v && typeof v === 'object' && v.value) colours[k] = String(v.value);
    return { colours, products: d.products.map(p => ({ part: p.partNumber, cap: String(p.dimensionCapacity || ''), colour: String(p.dimensionColor || ''), price: Number(pr[p.fullPrice]?.amountBeforeTradeIn) || null })) };
  }).catch(() => null);
  if (!data) return null;
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const capGb = c => { const m = String(c).match(/(\d+(?:\.\d+)?)\s*(gb|tb)/i); return m ? Number(m[1]) * (/tb/i.test(m[2]) ? 1024 : 1) : null; };
  const tb = name.match(/(\d+)\s*TB/i);
  const want = tb ? Number(tb[1]) * 1024 : memOf(name).rom;
  if (!want) return null;
  const sameCap = data.products.filter(p => capGb(p.cap) === want && p.price);
  if (!sameCap.length) {
    const caps = [...new Set(data.products.map(p => p.cap.toUpperCase()))].join(', ');
    return { missing: true, note: `Apple doesn't sell this storage here (only ${caps})` };
  }
  const low = name.toLowerCase();
  const byColour = sameCap.find(p => { const c = (data.colours[p.colour] || p.colour).toLowerCase(); return c && low.includes(c); });
  const pick = byColour ?? sameCap.sort((a, b) => a.price - b.price)[0];
  const colourName = data.colours[pick.colour] || pick.colour;
  return { price: pick.price, mrp: null, inStock: null, title: `${job.name} — ${pick.cap.toUpperCase()} ${colourName}`.trim(), how: 'store data (Apple)' };
}

async function samsungData(page, job) {
  const got = await page.evaluate(async () => {
    const P = window.BC_PRODUCTS;
    if (!P || typeof P !== 'object') return null;
    const models = Object.values(P).map(m => {
      const names = {};
      for (const opt of m.buyingOptions || []) for (const it of opt.optionItems || []) if (it.modelCode === m.modelCode || (m.optionMappings || []).some(x => x.typeCode === opt.typeCode && x.itemId === it.itemId)) names[opt.typeCode] = it.displayName;
      const storage = Object.values(names).find(n => /\d\s*(gb|tb)/i.test(n || '')) || '';
      const others = Object.values(names).filter(n => n && !/\d\s*(gb|tb)/i.test(n));
      const device = others.find(n => /galaxy|samsung/i.test(n)) || '';
      const colour = others.find(n => n !== device) || '';
      return { code: m.modelCode, storage, colour, device };
    });
    let live = [];
    try {
      const r = await fetch(`https://p1-smi-api-cdn.shop.samsung.com/tokocommercewebservices/v2/in/products?productCodes=${models.map(m => m.code).join(',')}&fields=SIMPLE_INFO`);
      if (r.ok) live = await r.json();
    } catch {}
    const byCode = Object.fromEntries((Array.isArray(live) ? live : []).filter(x => x && x.code).map(x => [x.code, x]));
    return { apiOk: Array.isArray(live) && live.length > 0, models: models.map(m => {
      const x = byCode[m.code];
      return { ...m, price: Number(x?.promotionPrice?.value || x?.price?.value) || null, mrp: Number(x?.price?.value) || null,
        inStock: x ? /instock|lowstock/i.test(String(x.stock?.stockLevelStatus || '')) && String(x.salesStatus || 'PURCHASABLE') === 'PURCHASABLE' : false };
    }) };
  }).catch(() => null);
  if (!got?.apiOk || !got.models.length) return null;
  const want = memOf([job.name, job.variant].filter(Boolean).join(' '));
  const ours = got.models.filter(m => memMatch(m.storage, want) !== false);
  if (!ours.length) return null;
  const sale = ours.filter(m => m.inStock && m.price).sort((a, b) => a.price - b.price)[0];
  const pick = sale || ours.find(m => m.price);
  const title = `${(pick || ours[0]).device} ${(pick || ours[0]).storage} ${(pick || ours[0]).colour}`.replace(/\s+/g, ' ').trim();
  if (!pick) return { price: null, inStock: false, title, how: 'store data (Samsung)', soldOut: true };
  return { price: pick.price, mrp: pick.mrp > pick.price ? pick.mrp : null, inStock: !!sale, title, how: 'store data (Samsung)' };
}

async function brandProductData(context, job, url, s) {
  let u; try { u = new URL(url); } catch { return null; }
  const domain = s.officialSite || u.hostname;
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const handle = u.pathname.match(/\/products\/([^/?#]+)/)?.[1];
  if (handle && (await isShopify(context, domain) || /\/products\//.test(u.pathname))) {
    const prod = await brandJson(context, `${brandSiteRule(domain)?.shopifyApi || u.origin}/products/${handle}.js`);
    const v = prod ? shopifyPick(prod, name, u.searchParams.get('variant')) : null;
    if (v?.price) return { ...v, url: `${u.origin}/products/${handle}?variant=${v.variantId}`, how: 'store data (Shopify)' };
  }
  if (brandSiteRule(domain)?.vtex || /\/p$/.test(u.pathname)) {
    const linkText = u.pathname.match(/^\/([^/]+)\/p\/?$/)?.[1];
    if (linkText) {
      const j = await brandJson(context, `${u.origin}/api/catalog_system/pub/products/search/${linkText}/p`);
      const v = Array.isArray(j) && j.length ? (vtexPick(j, name, job.brand, u.searchParams.get('skuId')) || vtexPick(j, name, job.brand, u.searchParams.get('skuId'), true)) : null;
      if (v?.price) return { ...v, how: 'store data (catalogue)' };
    }
  }
  // Xiaomi: the store's item API lists every RAM / storage / colour with price and stock.
  const miTag = /(^|\.)mi\.com$/.test(u.hostname) && u.pathname.match(/\/in\/product\/([a-z0-9-]+)/i)?.[1];
  if (miTag) {
    const j = await brandJson(context, `https://in-go.buy.mi.com/in/v2/item/productdetail?tag=${miTag}`);
    const items = (j?.data?.item_detail?.spu_list || []).flatMap(x => x.item_list || []);
    const want = memOf(name);
    const sc = items.map(it => ({ it, m: memMatch(it.item_name, want) })).filter(o => o.m !== false && Number(o.it.price) > 0);
    sc.sort((a, b) => (b.m === true) - (a.m === true) || (!b.it.is_out_of_stock) - (!a.it.is_out_of_stock) || a.it.price - b.it.price);
    const it = sc[0]?.it;
    if (it) return { price: Number(it.price), mrp: Number(it.market_price) > Number(it.price) ? Number(it.market_price) : null, inStock: !!it.is_sale && !it.is_out_of_stock, title: it.item_name, url, how: 'store data (Mi)' };
  }
  // realme: product API with each SKU's name (RAM + storage) and price.
  const rmId = /buy\.realme\.com$/.test(u.hostname) && u.pathname.match(/\/in\/goods\/(\d+)/)?.[1];
  if (rmId) {
    const j = await brandJson(context, `https://api.realme.com/in/product/detail?productId=${rmId}`);
    // The detail API has each SKU's regular price; the status API has what the page shows
    // now: a running "Limited Offer" price (e.g. ₹21,999 instead of ₹22,999) and the stock.
    const st = (await brandJson(context, `https://api.realme.com/in/product/spu/status?productId=${rmId}`))?.data || {};
    const skus = Object.values(j?.data || {}).filter(x => x && x.skuId && Number(x.price) > 0).map(x => ({ ...x, ...realmeLive(x, st[x.skuId]) }));
    const want = memOf(name);
    const sc = skus.map(x => ({ x, m: memMatch(`${x.skuName || ''} ${x.productName || ''}`, want) })).filter(o => o.m !== false);
    sc.sort((a, b) => (b.m === true) - (a.m === true) || (b.x.inStock !== false) - (a.x.inStock !== false) || a.x.livePrice - b.x.livePrice);
    const x = sc[0]?.x;
    if (x) return { price: x.livePrice, mrp: Number(x.mrpPrice) > x.livePrice ? Number(x.mrpPrice) : null, inStock: x.inStock, title: x.skuName || x.productName, url, how: x.limited ? 'store data (realme, limited offer)' : 'store data (realme)' };
  }
  return null;
}

// ── Finding the product on a search page ───────────────────────────────────
async function findOnSearch(page, store, job, officialSite) {
  const links = await page.evaluate(() => {
    const out = [];
    // Amazon result cards carry the product code directly — works whatever the link format.
    for (const c of document.querySelectorAll('[data-asin]')) {
      const asin = c.getAttribute('data-asin');
      if (!/^[A-Z0-9]{10}$/.test(asin || '')) continue;
      const t = c.querySelector('h2')?.closest('a')?.innerText || [...c.querySelectorAll('h2')].map(h => h.innerText).join(' ') || '';
      out.push({ href: `https://www.amazon.in/dp/${asin}`, text: t.trim().slice(0, 300) });
    }
    for (const a of document.querySelectorAll('a[href]')) {
      const card = a.closest('[data-component-type="s-search-result"], [data-id], li, article') || a.parentElement;
      const heading = card?.querySelector('h2, h3, [title]');
      const text = [a.getAttribute('title'), a.getAttribute('aria-label'), a.innerText, heading?.textContent, heading?.getAttribute?.('title')]
        .filter(Boolean).map(s => s.trim()).sort((x, y) => y.length - x.length)[0] || '';
      out.push({ href: a.href, text: text.slice(0, 300) });
    }
    return out;
  });
  const byKey = new Map();
  for (const l of links) {
    if (!isProductUrl(store, l.href)) continue;
    if (store === 'official') {
      try { const h = new URL(l.href).hostname; if (!(h === officialSite || h.endsWith('.' + officialSite) || officialSite.endsWith(h.replace(/^www\./, '')))) continue; } catch { continue; }
      if (!brandUrlOk(officialSite, l.href)) continue;
    }
    const k = urlKey(store, l.href);
    const prev = byKey.get(k);
    if (!prev || l.text.length > prev.text.length) byKey.set(k, l);
  }
  const name = [job.name, job.variant].filter(Boolean).join(' ');
  const cands = [...byKey.values()];
  const hit = store === 'official' ? pickBrandPageAll(name, job.brand, cands) : pickBest(name, job.brand, cands);
  const top = cands.map(c => ({ text: c.text, score: titleScore(name, job.brand, c.text) })).sort((a, b) => b.score - a.score)[0];
  return { hit, count: cands.length, top };
}

// ── Reading a product page ─────────────────────────────────────────────────
async function expandOffers(page, store) {
  const tries = store === 'amazon'
    ? ['#itembox-InstantBankDiscount a', '#itembox-InstantBankDiscount', '#vsxoffers_feature_div .a-carousel-card a']
    : [];
  for (const sel of tries) {
    try { const el = page.locator(sel).first(); if (await el.count()) { await el.click({ timeout: 2500 }); await sleep(1500); break; } } catch { /* next */ }
  }
  // Flipkart's offer area opens on its "Bank offers" tab / "View N more offers".
  if (store === 'flipkart') {
    for (const re of [/^bank offers?$/i, /^(view|show) (all|\d+ more) offers?$/i, /^\+\s?\d+ more$/i]) {
      try { const el = page.getByText(re).first(); if (await el.count()) { await el.click({ timeout: 2500 }); await sleep(1200); } } catch { /* fine */ }
    }
  }
  // "View 5 more offers", "View all offers", "See all", "+3 more offers"
  try {
    const more = page.getByText(/^(\+?\s*\d+\s+more offers?|view (all|\d+ more) offers?|see all offers?|view more offers?)$/i).first();
    if (await more.count()) { await more.click({ timeout: 2500 }); await sleep(1200); }
  } catch { /* fine */ }
}

/**
 * Amazon "Save Extra with N offers" layout (what a signed-out browser gets).
 * Each offer line has a "See All"/"Details" popup whose content Amazon loads from
 * a URL written in the page (data-a-modal). Fetching those URLs from the page
 * gives every bank offer with its terms — no clicking, works for every product.
 */
async function amazonSoppOffers(page, price) {
  const texts = await page.evaluate(async () => {
    const out = { lines: [], popups: [] };
    // Each visible offer line, full text (Amazon truncates the visible copy).
    for (const el of document.querySelectorAll('#soppATF_feature_div .a-truncate-full, #sopp-primary-ingress-0 .a-truncate-full')) {
      out.lines.push((el.textContent || '').replace(/\s+/g, ' ').trim());
    }
    const toText = html => {
      const d = new DOMParser().parseFromString(html, 'text/html');
      d.querySelectorAll('script, style').forEach(n => n.remove());
      d.querySelectorAll('br, p, div, li, tr, h1, h2, h3, h4, h5, section').forEach(n => n.append('\n'));
      return (d.body?.textContent || '').replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n');
    };
    const urls = [];
    for (const el of document.querySelectorAll('[data-a-modal]')) {
      try {
        const m = JSON.parse(el.getAttribute('data-a-modal'));
        if (m.url && /viewName(:|%3A)(bankOffer|cashback)SecondaryView/.test(m.url) && !urls.includes(m.url)) urls.push(m.url);
      } catch { /* not JSON */ }
    }
    // Card layout ("Bank Offer · Upto ₹3,000 discount on select Credit Cards · 50 offers"):
    // its side sheet is the same list, served by the same address for this product and seller.
    if (!urls.length) {
      const asin = (location.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) || [])[1] || document.querySelector('input#ASIN, input[name="ASIN"]')?.value;
      for (const el of document.querySelectorAll('[data-action="side-sheet"][data-side-sheet]')) {
        let d; try { d = JSON.parse(el.getAttribute('data-side-sheet')); } catch { continue; }
        const view = /BankDiscount|BankOffer/i.test(d.contentId || '') ? 'bankOfferSecondaryView' : /Cashback/i.test(d.contentId || '') ? 'cashbackSecondaryView' : null;
        if (!view || !asin || !d.encryptedMerchantId) continue;
        const u = `/gp/product/ajax/a2iSMXSecondaryView?deviceType=web&requestId=${encodeURIComponent(d.sr || '')}&asin=${asin}&isVariationalMember=0&isVariationalParent=0&isB2BCustomer=false&buyingOptionIndex=${Number(d.buyingOptionIndex) || 0}&encryptedMerchantId=${encodeURIComponent(d.encryptedMerchantId)}&productTypeName=SPEAKERS&productGroupID=speakers_display_on_website&showFeatures=sopp,inemi,promotions,vendorPoweredCoupon,sns&language=en_IN&isPrime=false&featureParams=viewName:${view}`;
        // (Amazon answers empty without a product type; this one is accepted for every product.)
        if (!urls.includes(u)) urls.push(u);
      }
    }
    for (const u of urls.slice(0, 3)) {
      try {
        const r = await fetch(u, { credentials: 'include' });
        if (r.ok) out.popups.push(toText(await r.text()));
      } catch { /* blocked — the lines above still count */ }
    }
    return out;
  }).catch(() => ({ lines: [], popups: [] }));
  // Full popup lists first; the one-line summaries add anything they missed.
  const offers = [];
  const add = o => { if (!offers.some(x => x.bank === o.bank && x.cardType === o.cardType && x.offerType === o.offerType && x.amount === o.amount && x.percent === o.percent && x.maxDiscount === o.maxDiscount)) offers.push(o); };
  for (const t of texts.popups) extractOffers(t).forEach(add);
  for (const l of texts.lines) {
    const o = parseOffer(l.replace(/\b(see all|details|shop items|sign up for free)\b/gi, ''));
    if ((o.bank || o.offerType === 'cashback') && (o.amount || o.percent)) add(o);
  }
  return { offers, popupCount: texts.popups.length, lineCount: texts.lines.length };
}

/** Amazon: open "See all offers & discounts" and read exact savings, both tabs. */
async function amazonPanelOffers(page, price) {
  try {
    // Only a visible link — Amazon also keeps hidden copies of it in the page.
    const link = page.getByText(/see all offers/i).filter({ visible: true }).first();
    if (!(await link.count())) return [];
    await link.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await link.click({ timeout: 5000 });
    await page.getByText(/^PAYMENT OFFERS$/i).filter({ visible: true }).first().waitFor({ timeout: 7000 }).catch(() => {});
    await sleep(800);
    const text = () => page.evaluate(() => document.body.innerText);
    const offers = parseAmazonPanel(await text(), 'Full swipe', price);
    const emiTab = page.getByText(/^EMI plans$/i).filter({ visible: true }).first();
    if (await emiTab.count()) {
      await emiTab.click({ timeout: 3000 }).catch(() => {});
      await sleep(900);
      for (const o of parseAmazonPanel(await text(), 'EMI', price)) {
        // Same card and amount on both tabs = one offer valid for both.
        const same = offers.find(x => x.bank === o.bank && x.cardType === o.cardType && x.amount === o.amount && x.offerType === o.offerType);
        if (same) same.mode = 'EMI & Full swipe'; else offers.push(o);
      }
    }
    return offers;
  } catch { return []; }
}

/** Runs inside the page: title, price, M.R.P., stock, structured data, offer text. */
function readPage(store) {
  const txt = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const num = s => { const m = String(s || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };
  const res = { title: null, price: null, mrp: null, priceText: null, inStock: null, ldPrice: null, ldName: null, text: '' };

  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const j = JSON.parse(s.textContent);
      for (const n of (Array.isArray(j) ? j : j['@graph'] || [j])) {
        if (!String(n?.['@type'] || '').toLowerCase().includes('product')) continue;
        const off = Array.isArray(n.offers) ? n.offers[0] : n.offers;
        const p = Number(off?.price ?? off?.lowPrice);
        if (p > 0) { res.ldPrice = p; res.ldName = n.name || null; }
        if (off?.availability) res.inStock = !/OutOfStock|SoldOut|Discontinued/i.test(off.availability);
      }
    } catch { /* ignore */ }
  }

  if (store === 'amazon') {
    res.title = txt(document.querySelector('#productTitle')) || null;
    const vis = el => (el?.innerText || '').replace(/\s+/g, ' ').trim();
    const shown = el => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const why = [];

    // 1. The price block in the centre column (Amazon moves and renames it often,
    //    so several known places are tried; the first one holding a price wins).
    const PRICE_BOXES = '#corePriceDisplay_desktop_feature_div, #corePrice_feature_div, #apex_desktop, #corePrice_desktop, ' +
      '#apex_offerDisplay_desktop, #apex_price_to_pay_value, #tp_price_block_total_price_ww, #buyBoxAccordion, ' +
      '#newAccordionRow_0, #buybox, #desktop_buybox, #priceblock_ourprice, #priceblock_dealprice';
    const PAY = '.priceToPay .a-offscreen, .apexPriceToPay .a-offscreen, .reinventPricePriceToPayMargin .a-offscreen, ' +
      '#price_inside_buybox, #priceblock_ourprice, #priceblock_dealprice, .a-price[data-a-color="price"] .a-offscreen, .a-price .a-offscreen';
    const box = [...document.querySelectorAll(PRICE_BOXES)]
      .find(b => b.querySelector(PAY + ', .a-price-whole') || /^#?priceblock/.test(b.id));
    let pt = '';
    if (box) {
      const pay = box.matches('#priceblock_ourprice, #priceblock_dealprice') ? box : box.querySelector(PAY);
      const whole = box.querySelector('.priceToPay .a-price-whole, .reinventPricePriceToPayMargin .a-price-whole, .a-price-whole');
      pt = txt(pay) || (whole ? '₹' + txt(whole) : '');
    }
    // 2. Hidden fields Amazon fills with the selected variant's price.
    if (!num(pt)) {
      for (const sel of ['#twister-plus-price-data-price', '#attach-base-product-price', 'input[name="displayedPrice"]']) {
        const v = document.querySelector(sel)?.value;
        if (num(v)) { pt = '₹' + v; why.push('hidden field ' + sel); break; }
      }
    }
    // 3. Last resort: "-21% ₹13,497" as shown at the top of the centre column.
    if (!num(pt)) {
      const cc = vis(document.querySelector('#centerCol, #ppd'));
      const m = cc.match(/-\s?\d{1,2}%\s*₹\s?([\d,]+(?:\.\d{1,2})?)/) || cc.match(/(?:Deal Price|Price|Offer price):?\s*₹\s?([\d,]+)/i);
      if (m) { pt = '₹' + m[1]; why.push('centre column text'); }
    }
    if (num(pt)) { res.price = num(pt); res.priceText = pt; }

    const mrpSel = '.basisPrice .a-offscreen, .a-price.a-text-price .a-offscreen, .apex-basisprice-offscreen-label, .apex-basisprice-value .a-offscreen';
    const mrpEl = [box?.querySelector(mrpSel), document.querySelector('#centerCol ' + mrpSel.split(', ').join(', #centerCol '))].find(e => e && num(txt(e)));
    if (mrpEl) res.mrp = num(txt(mrpEl).replace(/^[^\d₹]*/, ''));
    if (!res.mrp) {
      const m = vis(document.querySelector('#centerCol, #ppd')).match(/M\.?R\.?P\.?:?\s*₹\s?([\d,]+)/i);
      if (m) res.mrp = num(m[1]);
    }

    // Availability. innerText = only what is visible (Amazon keeps hidden
    // "Currently unavailable" templates in the page; textContent would read them).
    const av = vis(document.querySelector('#availability')).toLowerCase();
    if (av) res.inStock = !/(currently unavailable|out of stock)/.test(av);
    // The buy buttons may sit inside a collapsed "With / Without Exchange" accordion:
    // present-but-hidden still means Amazon sells it.
    const buyBox = document.querySelector('#buybox, #desktop_buybox, #rightCol');
    const bbText = vis(buyBox).toLowerCase();
    const saysUnavailable = /no featured offers available|currently unavailable/.test(bbText + ' ' + av);
    const buyBtn = document.querySelector('#add-to-cart-button, #buy-now-button, input[name="submit.add-to-cart"], #add-to-cart-button-ubb');
    const canBuy = shown(buyBtn) || (!saysUnavailable && (!!buyBtn || !!document.querySelector('#buyBoxAccordion')));
    if (canBuy) res.inStock = true;

    // Only an explicit "no featured offers" / "currently unavailable" with no way to
    // buy means Amazon isn't selling it. Any other ₹ on such a page belongs to
    // variants, ads or "customers also viewed".
    const notSold = !canBuy && saysUnavailable;
    if (notSold) {
      res.inStock = false;
      res.price = null; res.priceText = null; res.mrp = null;
    }
    res.amazonNoBuyBox = notSold;                       // really not sold right now
    res.amazonUnreadable = !res.price && !notSold;      // sold (or unclear) but the price couldn't be read
    res.amazonWhy = why.join(', ');
    res.amazonBuyBox = bbText.slice(0, 90);
  }

  // Where the "Similar products / Customers also viewed" rails start on screen. On an
  // out-of-stock page (Flipkart "Notify Me") the product shows no price at all and the
  // rail sits right under it — its prices (₹1,399 for another speaker) must never be read
  // as ours, and its buttons never count as ours.
  const RAIL = /^(similar products|customers (also|who) (viewed|bought)[^\n]*|frequently bought together|you may also like|recommended for you|sponsored products[^\n]*|you might be interested in|similar items)$/i;
  const railTop = (() => {
    let best = Infinity;
    for (const el of document.querySelectorAll('h1, h2, h3, h4, div, span, p')) {
      if (el.childElementCount > 2) continue;
      const t = txt(el);
      if (!t || t.length > 60 || !RAIL.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const top = r.top + window.scrollY;
      if (top > 150 && top < best) best = top;
    }
    return best;
  })();
  res.railTop = Number.isFinite(railTop) ? Math.round(railTop) : null;

  // Generic: the biggest, un-struck rupee amount near the top of the page is
  // the selling price; a struck-through larger one next to it is the M.R.P.
  if (!res.price && store !== 'amazon') {
    const cands = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.children.length > 2) continue;
      const t = txt(el);
      if (!/^(₹|rs\.?)\s?[\d,]+(\.\d{1,2})?\s*\*?\s*(\/-)?\s*\*?$/i.test(t)) continue;
      // "₹641/month", "EMI from ₹641" — an instalment, never the product price.
      // Only the text right next to the amount — not the whole section.
      const parentT = txt(el.parentElement);
      const around = parentT.length <= 80 ? parentT
        : [el.previousSibling?.textContent, el.nextSibling?.textContent].map(x => (x || '').trim().slice(0, 30)).join(' ');
      if (/(\/\s?m(o|onth)?\b|per month|p\.m\.|\bemi\b|\bmonths?\b)/i.test(around)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const top = r.top + window.scrollY;
      if (top > 1600 || top >= railTop) continue;   // below the page's own product: a rail's price
      const cs = getComputedStyle(el);
      const struck = /line-through/.test(cs.textDecorationLine || cs.textDecoration) || !!el.closest('del, s, strike');
      cands.push({ v: num(t), t, size: parseFloat(cs.fontSize) || 0, top, struck });
    }
    const live = cands.filter(c => !c.struck && c.v > 0).sort((a, b) => b.size - a.size || a.top - b.top);
    if (live[0]) {
      res.price = live[0].v; res.priceText = live[0].t;
      const m = cands.filter(c => c.struck && c.v > res.price).sort((a, b) => Math.abs(a.top - live[0].top) - Math.abs(b.top - live[0].top))[0];
      if (m) res.mrp = m.v;
    }
  }
  // Flipkart's MRP is not read from the page: the "↓14%  17,499" pairs near the price belong to
  // the OTHER RAM/storage swatches, and reading them gave wrong MRPs (₹1,59,999 on a ₹13,999 phone).
  // New listings take the MRP from the Product Master instead.
  // "₹4,602.86/mo with low-cost EMI … or ₹55,999" (Google Store): the full price follows "or".
  if (!res.price && store === 'official') {
    const m = (document.body?.innerText || '').match(/\/mo\.?[^₹]{0,120}?\bor\s*₹\s?([\d,]+(?:\.\d{1,2})?)/i);
    if (m && num(m[1]) > 99) { res.price = num(m[1]); res.priceText = '₹' + m[1]; }
  }
  if (store !== 'amazon' && res.ldPrice && (!res.price || res.price < res.ldPrice * 0.5)) {
    res.price = res.ldPrice; res.priceText = '₹' + res.ldPrice; res.fromLd = true;   // the store's own structured price
  }

  if (!res.title) res.title = txt(document.querySelector('h1')) || document.title || null;
  const body = (document.body?.innerText || '');
  // Where "similar products / customers also viewed" rails begin: a line that is
  // only that heading, in the lower part of the page. (Reliance has a "Similar
  // Products" *button* right above its offers — that one must not cut anything.)
  const railsAt = (() => {
    const re = /^\s*(similar products|customers (also|who) (viewed|bought)[^\n]*|frequently bought together|you may also like|recommended for you|sponsored products[^\n]*)\s*$/gim;
    let m;
    while ((m = re.exec(body))) if (m.index > body.length * 0.35) return m.index;
    return -1;
  })();
  // What the page shows beats the store's structured data: Reliance marks
  // "Currently unavailable online … Notify Me" pages as InStock in its JSON-LD.
  // Only the product part of the page counts (not "similar products" below).
  if (store !== 'amazon') {
    const head = (railsAt > 0 ? body.slice(0, railsAt) : body).slice(0, 12000).toLowerCase();
    // Buttons decide, not words: offer text like "Buy now, pay later" must not
    // make an unavailable product look buyable.
    const btns = [...document.querySelectorAll('button, a, input[type="submit"], [role="button"]')]
      .filter(b => { const r = b.getBoundingClientRect(); const top = r.top + window.scrollY; return r.width > 0 && r.height > 0 && top < 2500 && top < railTop; })
      .map(b => ({ t: (b.innerText || b.value || '').replace(/\s+/g, ' ').trim().toLowerCase(),
        // Greyed-out buttons that can't be clicked: disabled, or switched off by style /
        // class (Croma: "disableBuyNow", pointer-events: none).
        off: b.disabled || b.getAttribute('aria-disabled') === 'true' || /\bdisable/i.test(String(b.className)) || getComputedStyle(b).pointerEvents === 'none' }));
    // Flipkart writes "Buy now at ₹15,999" / "Add to cart" with extra words — match the start.
    const BUY = /^(add to cart|buy now|add to bag|go to cart|buy)(\b|$)/;
    // Flipkart's buy bar is made of plain <div>s, not buttons — look at short visible
    // text blocks too (not only <button>/<a>), skipping anything greyed out.
    const looksBuy = el => {
      const t = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
      // Exactly a buy label (optionally "at ₹15,999") — not offer text like "Buy now, pay later".
      if (!t || !/^(add to cart|buy now|add to bag|go to cart)( at ₹\s?[\d,]+(\.\d+)?)?$/.test(t)) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      if (r.top + window.scrollY >= railTop) return false;   // a rail's "Add to cart" is for another product
      if (el.closest('[disabled],[aria-disabled="true"]')) return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.pointerEvents === 'none') return false;
      // Greyed-out buttons are usually faded on a parent; opacity multiplies down the tree.
      let op = 1;
      for (let e = el; e && e !== document.body; e = e.parentElement) op *= Number(getComputedStyle(e).opacity);
      return op > 0.5;
    };
    const realBtn = btns.some(b => !b.off && BUY.test(b.t) && !/emi|pay later/.test(b.t));
    const notifyFirst = btns.some(b => /^(notify me|notify when available)$/.test(b.t))
      || [...document.querySelectorAll('div, span, p')].some(el => el.childElementCount <= 2 && /^(notify me|notify when available)$/i.test(txt(el)));
    // A div that merely reads "Buy now" counts only when the page isn't offering "Notify me".
    const buyable = realBtn || (!notifyFirst && [...document.querySelectorAll('div, span, li')].some(el => el.childElementCount <= 3 && looksBuy(el)));
    // Flipkart draws "Notify Me" as a plain <div>, not a button: look at short visible
    // blocks too — above the rails only.
    const notifyEl = [...document.querySelectorAll('div, span, p')].some(el => {
      if (el.childElementCount > 2 || !/^(notify me|notify when available)$/i.test(txt(el))) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top + window.scrollY < railTop && getComputedStyle(el).visibility !== 'hidden';
    });
    const notifyBtn = notifyEl || btns.some(b => /^(notify me|notify when available)$/.test(b.t));
    // "Not Available for your pincode" (Croma) means it can't be bought here: out of stock for us.
    const noDelivery = /(not available for (your|this) pin ?code|not deliverable|not serviceable|cannot be delivered|does not deliver)/.test(head);
    const unavailable = notifyBtn || noDelivery || /(currently unavailable|out of stock|sold out|coming soon)/.test(head);
    // A working Buy / Add-to-cart button for the open variant beats everything else:
    // "Sold out" on another colour/variant swatch, or structured data describing a
    // different variant (Flipkart), must not mark the product out of stock.
    if (buyable && !noDelivery) res.inStock = true;
    else if (unavailable) res.inStock = false;
    const hitBtn = btns.find(b => !b.off && BUY.test(b.t) && !/emi|pay later/.test(b.t));
    res.stockWhy = noDelivery ? 'not deliverable to the showroom pincode'
      : buyable ? (hitBtn ? `button "${hitBtn.t.slice(0, 40)}"` : 'buy bar')
      : notifyBtn ? 'notify-me button'
      : unavailable ? 'unavailable text' : (res.inStock == null ? 'nothing' : 'structured data');
  }
  // Text above the recommendation rails holds the offers; keep it bounded.
  res.text = (railsAt > 0 ? body.slice(0, railsAt) : body).slice(0, 60_000);
  // Flipkart's bank-offer cards ("₹3,125 off" + "Credit Card • Includes cashback"), with the
  // bank names their logos carry. Only cards between the "Bank offers" heading and
  // "View EMI offers" — not the "Exchange + Banks" combo above them.
  if (store === 'flipkart') {
    const exact = re => [...document.querySelectorAll('div, span, h2, h3, p')].find(e => e.childElementCount === 0 && re.test((e.textContent || '').trim()));
    const head = exact(/^bank offers?$/i), stop = exact(/^view emi offers$/i);
    const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    res.offerCards = [];
    if (head) {
      for (const el of document.querySelectorAll('div, span')) {
        if (el.childElementCount !== 0 || !/^₹\s?[\d,]+ off$/i.test((el.textContent || '').trim())) continue;
        if (!after(head, el) || (stop && !after(el, stop))) continue;
        let card = el;
        for (let k = 0; k < 5 && card.parentElement; k++) {
          const up = card.parentElement;
          if ((up.innerText || '').length > 160 || (up.innerText || '').split('₹').length > 2) break;
          card = up;
        }
        const lines = (card.innerText || '').split('\n').map(t => t.trim()).filter(Boolean);
        const banks = [...card.querySelectorAll('img, [aria-label], [title]')].map(i => i.getAttribute('alt') || i.getAttribute('aria-label') || i.getAttribute('title') || '').filter(t => t && t.length < 60);
        res.offerCards.push(`${(el.textContent || '').trim()} | ${lines.filter(t => !/^₹/.test(t)).join(' • ')} | banks: ${[...new Set(banks)].join(', ')}`);
      }
    }
  }
  return res;
}

/** Amazon's price for this page read from a fresh copy of its HTML (no scripts run). */
async function amazonPriceFromHtml(page) {
  return page.evaluate(async () => {
    const html = await (await fetch(location.href, { credentials: 'include' })).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const num = s => { const m = String(s || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };
    const t = sel => (doc.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
    const avail = t('#availability').replace(/\{.*$/, '').toLowerCase();
    const said = (avail || t('#outOfStock')).slice(0, 90);
    let price = num(doc.querySelector('#twister-plus-price-data-price')?.value)
      || num(t('#corePriceDisplay_desktop_feature_div .priceToPay .a-price-whole') || t('#corePriceDisplay_desktop_feature_div .a-price-whole'))
      || num(t('#corePrice_feature_div .a-offscreen')) || num(t('#apex_desktop .a-price-whole'));
    const notSold = !price && /currently unavailable|no featured offers/.test(said + ' ' + t('#outOfStock').toLowerCase());
    const mrp = num(t('#corePriceDisplay_desktop_feature_div .a-text-price .a-offscreen') || t('.basisPrice .a-offscreen'));
    return { price: price || null, mrp: mrp && price && mrp > price ? mrp : null, inStock: avail ? !/currently unavailable|out of stock/.test(avail) : null, notSold, said };
  });
}

/** Price of the first seller in Amazon's "See all buying options" panel, or null. */
async function amazonOfferListPrice(page) {
  const btn = await page.$('#buybox-see-all-buying-choices a, #buybox-see-all-buying-choices input, a[title="See All Buying Options"], #aod-ingress-link, a[href*="aod=1"]');
  if (!btn) return null;
  await btn.click().catch(() => {});
  await page.waitForSelector('#aod-pinned-offer .a-price .a-offscreen, #aod-offer .a-price .a-offscreen, #aod-offer-list .a-price .a-offscreen', { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => {
    for (const el of document.querySelectorAll('#aod-pinned-offer .a-price .a-offscreen, #aod-offer .a-price .a-offscreen, #aod-offer-list .a-price .a-offscreen')) {
      const t = (el.textContent || '').trim();
      const n = Number(t.replace(/[^\d.]/g, ''));
      if (n > 0) return { price: n, text: t };
    }
    return null;
  });
}

/** Select the product's RAM / storage option on a variant picker, if it isn't selected. */
async function pickMemoryVariant(page, job) {
  const want = wantedMemory([job.name, job.variant].filter(Boolean).join(' '));
  if (want.ram == null && want.rom == null) return null;
  const opts = await page.evaluate(() => {
    const norm = e => (e.innerText || '').replace(/\s+/g, ' ').trim();
    const els = [...document.querySelectorAll('label, button, [role="radio"], [role="option"], [role="button"], li, a, span, div, p')].filter(e => {
      const t = norm(e);
      if (!t || t.length > 40 || !/\d\s*(gb|tb)\b/i.test(t)) return false;
      // Only option-like text ("6 GB, 128 GB", "8GB | 256GB RAM") — not titles or specs.
      if (t.replace(/\d+\s*(gb|tb)|ram|rom|storage|memory|internal|[\s,+/|&-]/gi, '').length > 2) return false;
      if ((t.match(/\d+\s*(gb|tb)/gi) || []).length > 2) return false;  // a whole row of options, not one
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height || r.top + window.scrollY > 2500) return false;
      return ![...e.children].some(c => norm(c) === t);                // innermost with this text
    });
    window.__pwOpts = els;
    return els.map(e => {
      const inp = e.tagName === 'LABEL' ? (e.control || document.getElementById(e.htmlFor)) : e.querySelector('input[type="radio"]');
      const aria = ['aria-checked', 'aria-pressed', 'aria-selected'].map(k => (e.closest(`[${k}]`) || e).getAttribute(k)).includes('true');
      const cls = /\b(active|selected|is-selected|checked|current)\b/i.test(String(e.className || '') + ' ' + String(e.parentElement?.className || ''));
      const href = e.closest('a')?.getAttribute('href') || '';
      return { t: norm(e), sel: !!inp?.checked || aria || cls, nav: !!href && !href.startsWith('#') && !href.includes('?') };
    });
  });
  // A summary line such as "Starry White 8+128GB" (OPPO) or "256 GB | 8 GB Awesome Mint"
  // (Samsung) names what is selected now: if that is ours, nothing to click.
  const current = await page.evaluate(() => [...document.querySelectorAll('div, span, p, h2, h3')]
    .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 6 && t.length <= 60 && /\d\s*(gb|tb)/i.test(t) && /[a-z]{4,}/i.test(t.replace(/\d+\s*(gb|tb)|ram|rom|storage|memory/gi, '')) && (t.match(/\d+\s*(gb|tb)/gi) || []).length <= 2)
    .slice(0, 30)).catch(() => []);
  if (current.length && current.every(t => memoryOptionMatches(t, want) !== false) && current.some(t => memoryOptionMatches(t, want) === true)) return 'already selected (summary)';
  const verdicts = opts.map(o => memoryOptionMatches(o.t, want));
  const ours = verdicts.map((v, i) => v === true ? i : -1).filter(i => i >= 0);
  if (!ours.length || !verdicts.includes(false)) return null;          // no picker with our variant
  if (ours.some(i => opts[i].sel)) return 'already selected';
  const i = ours.find(i => !opts[i].nav) ?? ours[0];
  const before = await page.evaluate(() => document.body.innerText.length);
  await page.evaluate(i => window.__pwOpts[i].click(), i);
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  await sleep(1500);
  if (opts[i].nav) await page.waitForLoadState('domcontentloaded').catch(() => {});
  return `picked "${opts[i].t}" (${before})`;
}

async function scrapeStore(context, job, s) {
  if (breaker.isOpen(s.store)) return { store: s.store, status: 'blocked', skipped: true, note: 'Skipped for now: this store has been blocking this run' };
  // Pages the admin removed as wrong for this product are never picked again.
  if (Array.isArray(s.rejected) && s.rejected.length && !s._rejSeeded) s = { ...s, _rejSeeded: true, _bads: [...(s._bads || []), ...s.rejected] };
  const page = await context.newPage();
  if (s._hold) s._hold.page = page;
  const tag = `${s.store}-${slug(job.name)}`;
  try {
    let url = s.url;
    if (!url) {
      if (s.store === 'official' && (!s.officialSite || MARKETPLACES.includes(s.officialSite))) {
        return s.officialSite ? { store: s.store, status: 'not_listed' }
          : { store: s.store, status: 'not_found', note: 'No brand site known — paste the product URL in Market Prices' };
      }
      const domain = s.store === 'official' ? s.officialSite : STORE_DOMAIN[s.store];
      let why = '';
      // 0. Reliance / Croma: their own catalogue search first — exact names, prices, EANs.
      if (s.store === 'reliance' || s.store === 'croma') {
        const c = await findInCatalogue(context, job, s.store, [...(s._bads || []), ...(s._bad ? [s._bad] : [])]).catch(e => ({ hit: null, why: `${s.store} catalogue: ${String(e.message).slice(0, 60)}; ` }));
        if (c.hit) { url = c.hit.href; s._data = c.data || null; }
        else why += c.why || '';
      }
      // 0. Brand sites: the store's own catalogue first (search API / sitemap) — exact and quick.
      if (s.store === 'official') {
        const b = await findOnBrandSite(context, job, domain, [...(s._bads || []), ...(s._bad ? [s._bad] : [])]).catch(e => ({ hit: null, why: `brand site: ${String(e.message).slice(0, 60)}; ` }));
        if (b.hit) { url = b.hit.href; s._data = b.data || null; }
        else why += b.why || '';
      }
      // 1. Google (shared by all stores of this product — one search, not five).
      // A retry after a wrong saved page searches Google again just for this store.
      if (!url) {
        const g = s._retried ? await googleDiscover(context, job, [s]) : await (job._google ||= googleDiscover(context, job, job.stores));
        if (g[s.store]) url = g[s.store];
        else if (Date.now() < googleBlockedUntil) why += 'google: paused (captcha); ';
        else why += 'google: no match; ';
      }
      // When Google answered properly and still didn't show this store, the
      // product is most likely not sold there: one quick store search, no more.
      const quick = job._googleOk && !url;
      // 2. Brand sites: the sitemap — no search page, no bot checks.
      if (!url && s.store === 'official' && !brandSiteRule(domain)) {
        const m = await findViaSitemap(context, job, domain);
        if (m.hit) url = m.hit.href; else why += m.why;
      }
      // 3. Amazon blocks its own search for cloud servers, so the other engines next.
      if (!url && s.store === 'amazon' && !quick) {
        const e = await findViaEngine(page, s.store, job, domain);
        if (e.hit) url = e.hit.href; else why += 'engines: ' + e.why;
      }
      if (!url && !(quick && s.store === 'official')) {
        const qs = searchQueries(job.name, job.brand, job.variant);
        for (const q of quick ? qs.slice(-1) : qs) {
          const su = storeSearchUrl(s.store, q, s.officialSite);
          if (!su) break;
          let blocked;
          try { blocked = await withSlot(s.store, async () => {
            await open(page, su);
            if (s.store === 'amazon') await passInterstitial(page, su);
            // Croma / Reliance render results with JS after the page shell.
            if (s.store === 'croma' || s.store === 'reliance') {
              await page.waitForSelector('a[href*="/p/"], a[href*="/product/"]', { timeout: 6_000 }).catch(() => {});
            }
            return isBlocked(page);
          }); } catch (e) { blocked = `error: ${String(e.message).slice(0, 50)}`; }
          // A failed or blocked store search falls through to the search engines.
          if (blocked) { why += ` store search blocked (${blocked});`; break; }
          const f = await findOnSearch(page, s.store, job, s.officialSite);
          if (f.hit) { url = f.hit.href; break; }
          why += ` query "${q}": ${f.count} links` + (f.top ? `, best "${f.top.text.slice(0, 50)}" (${f.top.score.toFixed(2)})` : '') + ';';
        }
      }
      // Store search found nothing (or was blocked) — try the search engines.
      if (!url && s.store !== 'amazon' && !quick) {
        const e = await findViaEngine(page, s.store, job, domain);
        if (e.hit) url = e.hit.href; else why += ' engines: ' + e.why;
      }
      if (url && [...(s._bads || []), ...(s._bad ? [s._bad] : [])].some(b => urlKey(s.store, b) === urlKey(s.store, url))) { why += ' only a page removed as wrong was found;'; url = null; }
      if (!url) {
        await debugDump(page, tag + '-search');
        // "Not listed" is only said when a page was really read and the product was
        // not on it. A blank page or a sitemap that would not load proves nothing, and
        // saying "not sold here" made the ERP stop checking the store for days.
        const verdict = classifyMiss(why);
        const what = verdict === 'blocked' ? 'search blocked' : verdict === 'not_listed' ? 'not found in search' : 'could not look properly';
        diag.push({ store: s.store, product: job.name, what, detail: `${why} · ${await pageSnippet(page)}` });
        return verdict === 'not_listed'
          ? { store: s.store, status: 'not_listed', note: why.trim().slice(0, 200) }
          : { store: s.store, status: verdict, note: (verdict === 'blocked' ? why : `Not found yet (will retry): ${why}`).trim().slice(0, 200) };
      }
    }
    // Reliance (Fynd) draws Add to cart / Notify me from its catalog API. Its answer
    // ("sellable", per-size "is_available") is what the store itself goes by, so it
    // beats reading buttons — those differ by layout and by pincode.
    const api = [];
    // Reliance's offers come from its promotions API and the product's own catalogue
    // entry (pg_offer) — read them as the page loads them.
    const relOffers = { promo: null, pg: null };
    if (s.store === 'reliance') {
      page.on('response', async resp => {
        try {
          const u = resp.url();
          if (/\/ext\/raven-api\/promotions\?/.test(u) && !relOffers.promo) relOffers.promo = (await resp.json())?.data || null;
          else if (/\/ext\/raven-api\/catalog\/v1\.0\/products\/[^/?]+(\?|$)/.test(u) && !relOffers.pg) {
            const j = await resp.json();
            const v = (j?._custom_meta || []).find(m => m.key === 'pg_offer')?.value;
            if (v) relOffers.pg = JSON.parse(v);
          }
        } catch { /* not JSON */ }
      });
      page.on('response', async resp => {
        try {
          const u = resp.url();
          if (!/reliancedigital|fynd|jiox/i.test(u) || /\.(js|css|png|jpe?g|webp|svg|woff2?)(\?|$)/i.test(u)) return;
          const t = await resp.text();
          if (!/"(sellable|is_available)"\s*:/.test(t)) return;
          const pick = k => [...t.matchAll(new RegExp(`"${k}"\\s*:\\s*(true|false)`, 'g'))].map(m => m[1] === 'true');
          const body = resp.request().postData() || '';
          const op = (body.match(/"operationName"\s*:\s*"([^"]+)"/) || body.match(/query\s+(\w+)/) || [])[1] || '';
          api.push({ full: u + ' ' + body.slice(0, 3000), u: (op ? 'gql:' + op : u.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*/, '').slice(-70)), sellable: pick('sellable'), avail: pick('is_available') });
        } catch { /* body gone */ }
      });
    }
    // Brand stores with their own product data (Shopify / VTEX): price and stock for our
    // RAM / storage come from it — the page is still opened for offers.
    let sd = s.store === 'official' ? (s._data?.price ? s._data : await brandProductData(context, job, url, s).catch(() => null)) : null;
    if (sd?.url) url = sd.url;
    // OPPO's store page gets each SKU's name and price from its own API: listen in.
    const oppo = { names: new Map(), prices: new Map() };
    if (s.store === 'official' && /oppo\.com$/.test(new URL(url).hostname)) {
      page.on('response', async resp => {
        try {
          const ru = resp.url();
          if (!/oppo\.com\/.*\/(product\/detail\/fetch|sku\/settle)/.test(ru)) return;
          const j = await resp.json();
          for (const p of j?.data?.products || []) oppo.names.set(p.skuCode, p.name);
          for (const p of Array.isArray(j?.data) ? j.data : []) if (Number(p.salePrice) > 0) oppo.prices.set(p.skuCode, { price: Number(p.salePrice), mrp: Number(p.originalPrice) || null });
        } catch { /* not JSON */ }
      });
    }
    const load = () => withSlot(s.store, async () => {
      await open(page, url);
      if (s.store === 'amazon') await passInterstitial(page, url);
      return isBlocked(page);
    });
    let blocked = await load();
    if (blocked) { await sleep(4000 + Math.random() * 3000); blocked = await load(); } // one polite retry
    const cat = (s.store === 'reliance' || s.store === 'croma') && s._data?.price ? s._data : null;
    if (blocked && cat) {
      return { store: s.store, url, status: 'ok', price: cat.price, mrp: cat.mrp, inStock: cat.inStock, title: cat.title, priceText: '₹' + cat.price, offers: s.store === 'reliance' ? relianceOffers(null, cat.pg) : [], note: `Price from the ${cat.how} (page did not load)` };
    }
    if (blocked && sd?.price) {
      return { store: s.store, url, status: 'ok', price: sd.price, mrp: sd.mrp, inStock: sd.inStock, title: sd.title, priceText: '₹' + sd.price, offers: [], note: `Price from the brand's ${sd.how}` };
    }
    if (blocked) {
      await debugDump(page, tag);
      diag.push({ store: s.store, product: job.name, what: `product page blocked (${blocked})`, detail: await pageSnippet(page) });
      return { store: s.store, url, status: 'blocked', note: blocked };
    }
    await expandOffers(page, s.store);
    // Brand sites often open on their default variant whatever the link says (HMD
    // turns ?sku=<6 GB> into the 4 GB one): pick our RAM / storage on the page.
    // Cookie banners on brand sites (Nothing) hold back the page until answered:
    // decline the optional cookies, as a careful visitor would.
    if (s.store === 'official') {
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
          .find(x => /^(reject all|reject|decline|decline all|only necessary|necessary only|use necessary cookies only|reject non-essential)$/i.test((x.innerText || '').trim()));
        if (b) b.click();
      }).catch(() => {});
    }
    // Brand pages draw the price block late (a "₹5000 off" banner shows long before it).
    if (s.store === 'official') {
      await page.waitForFunction(() => [...document.querySelectorAll('body *')].some(e => e.children.length <= 2 && /^\s*(₹|rs\.?)\s?[\d,]{3,}(\.\d{1,2})?\s*\*?\s*(\/-)?\s*$/i.test(e.textContent || '') && e.getBoundingClientRect().height > 0),
        null, { timeout: 12_000 }).catch(() => {});
    }
    if (s.store === 'official' && !sd && /(^|\.)samsung\.com$/.test(new URL(page.url()).hostname)) {
      const sm = await samsungData(page, job);
      // Our RAM / storage can't be bought in any colour and Samsung shows no price for it.
      if (sm?.soldOut) return { store: s.store, url: page.url(), status: 'not_found', inStock: false, title: sm.title, note: 'Out of stock on Samsung ("Get stock alert") — no price shown for this variant' };
      if (sm?.price) sd = { ...sm, url: page.url() };
    }
    if (s.store === 'official' && !sd && /(^|\.)apple\.com$/.test(new URL(page.url()).hostname)) {
      const ap = await appleData(page, job);
      if (ap?.missing) return { store: s.store, url: page.url(), status: 'not_found', title: 'Apple', note: ap.note };
      if (ap?.price) sd = { ...ap, url: page.url() };
    }
    if (s.store === 'official' && !sd) await pickMemoryVariant(page, job).catch(() => null);
    if (process.env.OPPO_API === '1' && oppo.names.size) {
      await sleep(1500);
      const want = memOf([job.name, job.variant].filter(Boolean).join(" "));
      const hit = [...oppo.names].map(([code, nm]) => ({ code, nm, m: memMatch(nm, want), p: oppo.prices.get(code) }))
        .filter(o => o.p && o.m !== false).sort((a, b) => (b.m === true) - (a.m === true) || a.p.price - b.p.price)[0];
      if (hit) sd = { price: hit.p.price, mrp: hit.p.mrp > hit.p.price ? hit.p.mrp : null, inStock: null, title: hit.nm, url, how: 'store data (OPPO)' };
    }
    // Reliance draws its Add to cart / Notify me bar after the price, from a later API call.
    if (s.store === 'reliance') {
      await page.waitForFunction(() => /add to cart|notify me|buy now|out of stock|unavailable/i.test(document.body?.innerText || ''), null, { timeout: 12000 }).catch(() => {});
      await sleep(800);
      // The offers block (and its promotions call) loads as the page scrolls.
      for (let i = 0; i < 8 && !relOffers.promo; i++) { await page.mouse.wheel(0, 700).catch(() => {}); await sleep(600); }
      for (let i = 0; i < 6 && !relOffers.promo; i++) await sleep(500);
    }
    let r = await page.evaluate(readPage, s.store);
    // A brand's product page without a price ("realme 15 Pro 5G" overview) usually has a
    // Buy button to the store page that has it: follow it once.
    if (s.store === 'official' && !sd && !r.price) {
      const buy = await page.evaluate(() => {
        const a = [...document.querySelectorAll('a[href]')].find(x => /^(buy|buy now|shop now)$/i.test((x.innerText || '').trim()) && /^https?:/.test(x.href) && x.href.split('#')[0] !== location.href.split('#')[0]);
        return a ? a.href : null;
      }).catch(() => null);
      if (buy && brandUrlOk(s.officialSite, buy)) {
        sd = await brandProductData(context, job, buy, s).catch(() => null);
        url = sd?.url || buy;
        await withSlot(s.store, () => open(page, url)).catch(() => {});
        if (!sd) await pickMemoryVariant(page, job).catch(() => null);
        r = await page.evaluate(readPage, s.store);
      }
    }
    // The structured price describes the page's default variant — not ours when the
    // product has a RAM / storage choice.
    if (s.store === 'official' && r.fromLd && !sd) {
      const w = memOf([job.name, job.variant].filter(Boolean).join(' '));
      if (w.ram != null || w.rom != null) { r.price = null; r.priceText = null; }
    }
    // Reliance / Croma: the catalogue entry the product was found by stands in for a page
    // that didn't draw its title or price ("Buy undefined").
    if (cat) {
      if (!r.title || /\bundefined\b/i.test(r.title)) r.title = cat.title;
      if (!r.price) Object.assign(r, { price: cat.price, priceText: '₹' + cat.price, mrp: r.mrp ?? cat.mrp, ldPrice: null });
      if (r.inStock == null && cat.inStock != null) r.inStock = cat.inStock;
    }
    if (sd?.price) {
      Object.assign(r, { price: sd.price, priceText: '₹' + sd.price, mrp: sd.mrp ?? r.mrp, inStock: sd.inStock ?? r.inStock, ldPrice: null });
      if (!r.title || brandScore([job.name, job.variant].filter(Boolean).join(' '), job.brand, r.title) < 0.55) r.title = sd.title || r.title;
    }
    if (s.store === 'reliance') {
      await sleep(500);
      // Only this product's own answer — "similar products" lists carry "sellable" too.
      const slug = new URL(page.url()).pathname.split('/').filter(Boolean).pop() || '#';
      const mine = api.filter(a => a.sellable.length && a.full.includes(slug));
      const any = mine.find(a => /\/sizes|size/i.test(a.u)) || mine[0];
      // The page's own "Currently unavailable online … Notify Me" wins over the API: Reliance
      // keeps sellable=true for products that are only in its shops, not online.
      const pageSaysNo = r.inStock === false && /notify-me|unavailable/.test(String(r.stockWhy || ''));
      if (any) {
        const avail = mine.flatMap(a => a.avail || []);
        const ok = any.sellable[0] !== false && (avail.length ? avail.some(v => v === true) : true);
        r.inStock = ok && !pageSaysNo;
        r.stockWhy = pageSaysNo ? `page: ${r.stockWhy} (store api sellable=${any.sellable[0]})`
          : `store api sellable=${any.sellable[0]}${avail.length ? ` is_available=${avail.join(',')}` : ''} (${any.u})`;
      }
    }
    // Is this page really our product? A link saved earlier (or picked from a
    // search) can point at a sibling model — SB550 for SB590, SB180 for Bar 2.1
    // Essential. A link the admin pasted is trusted as is.
    const wanted = [job.name, job.variant].filter(Boolean).join(' ');
    const fits = s.store === 'official' ? !!sd?.price || brandScore(wanted, job.brand, `${job.brand || ''} ${r.title}`) >= 0.55 || brandScore(wanted, job.brand, `${job.brand || ''} ${slugText(page.url())}`) >= 0.55
      : titleScore(wanted, job.brand, r.title) >= 0.55;
    // A page for another model of the line ("Tune Buds 2" for our "Tune Buds") never fits, even
    // when a brand site's structured data gave a price.
    const otherModel = !!r.title && addsModelNumber(wanted, r.title);
    // A brand page for another RAM / storage ("Galaxy A17 5G (6 GB Memory)" for the 8 GB one):
    // try the next candidate page.
    const memWrong = s.store === 'official' && !sd && memMatch(r.title, memOf(wanted)) === false;
    if (!s.locked && s.store === 'official' && (memWrong || otherModel || (r.title && !fits)) && (s._tries || 0) < 3) {
      diag.push({ store: s.store, product: job.name, what: memWrong ? 'brand page is another RAM/storage' : 'brand page is a different product', detail: `${String(r.title).slice(0, 80)} · ${page.url()}` });
      await page.close().catch(() => {});
      return scrapeStore(context, job, { ...s, url: null, _data: null, _tries: (s._tries || 0) + 1, _bads: [...(s._bads || []), page.url(), url] });
    }
    if (!s.locked && r.title && (!fits || otherModel)) {
      diag.push({ store: s.store, product: job.name, what: 'page is a different product', detail: `${r.title.slice(0, 80)} · ${page.url()}` });
      if (s.url && !s._retried) {
        await page.close().catch(() => {});
        return scrapeStore(context, job, { ...s, url: null, _retried: true, _bad: page.url() });
      }
      return { store: s.store, status: 'not_listed', note: `Closest page was a different product: ${r.title.slice(0, 80)}` };
    }
    // A link the admin pasted is kept, but a page whose title is another product is flagged so it
    // can be checked (shown with ⚠ and left out of "best deal").
    if (s.locked && r.title && (!fits || otherModel)) r.titleDoubt = `Page title doesn't match this product — "${String(r.title).slice(0, 90)}". Check the link (set by you).`;
    if (!r.price && r.amazonNoBuyBox) {
      return { store: s.store, url: page.url(), status: 'not_found', inStock: false, title: r.title, note: `Not sold on Amazon right now (no featured offer / unavailable)${r.amazonBuyBox ? ` — page said: "${r.amazonBuyBox}"` : ''}` };
    }
    if (!r.price && r.amazonUnreadable) {
      // Usually the page simply wasn't finished: let it settle and read again, then
      // reload once.
      for (const step of ['settle', 'reload']) {
        if (step === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
        await amazonSettle(page, 25_000);
        await sleep(1500);
        const again = await page.evaluate(readPage, s.store).catch(() => null);
        if (again?.price) { Object.assign(r, again); break; }
        if (again?.amazonNoBuyBox) { Object.assign(r, again); break; }
      }
    }
    if (!r.price && r.amazonNoBuyBox) {
      return { store: s.store, url: page.url(), status: 'not_found', inStock: false, title: r.title, note: `Not sold on Amazon right now (no featured offer / unavailable)${r.amazonBuyBox ? ` — page said: "${r.amazonBuyBox}"` : ''}` };
    }
    if (!r.price && r.amazonUnreadable) {
      // No buy box for us, but sellers do sell it ("See All Buying Options"): the
      // offers panel lists their prices — take the first (featured / lowest) one.
      // The page in the browser is missing its price block: read Amazon's own HTML
      // for this page directly (same as the server sent it) before giving up.
      const raw = await amazonPriceFromHtml(page).catch(() => null);
      if (raw?.price) {
        return {
          store: s.store, url: page.url(), status: 'ok', price: raw.price, mrp: raw.mrp || r.mrp, inStock: raw.inStock ?? true,
          title: r.title, priceText: '₹' + raw.price, offers: parseAmazonCards(r.text), note: null,
        };
      }
      if (raw?.notSold) {
        return { store: s.store, url: page.url(), status: 'not_found', inStock: false, title: r.title, note: `Not sold on Amazon right now — page said: "${raw.said}"` };
      }
      const aod = await amazonOfferListPrice(page).catch(() => null);
      if (aod) {
        return {
          store: s.store, url: page.url(), status: 'ok', price: aod.price, mrp: r.mrp, inStock: true,
          title: r.title, priceText: aod.text, offers: [],
          note: 'Price from Amazon\'s "See all buying options" list (no buy box shown)',
        };
      }
      // Amazon showed the product but its price block wasn't where we look: say so
      // (instead of "not sold"), keep a copy of the page, and let the next run retry.
      const snippet = await pageSnippet(page);
      await debugDump(page, tag + '-amazon-price');
      diag.push({ store: s.store, product: job.name, what: 'amazon price not read', detail: `${page.url()} · ${snippet}` });
      return { store: s.store, url: page.url(), status: 'not_found', title: r.title, note: `Amazon page opened but the price could not be read — will retry. Page showed: "${(r.amazonBuyBox || snippet || '').slice(0, 120)}"` };
    }
    if (!r.price) {
      await debugDump(page, tag);
      diag.push({ store: s.store, product: job.name, what: 'no price on product page', detail: `${page.url()} · ${await pageSnippet(page)}` });
      return { store: s.store, url: page.url(), status: 'not_found', note: 'Price not found on page' };
    }
    // Flipkart: the page was read without a location; the price and stock that count are those for
    // the showroom's pincode (see flipkartAtPin).
    let pinned = null, sellerChanged = false;
    if (s.store === 'flipkart') {
      pinned = await flipkartAtPin(context, page.url());
      if (pinned) {
        if (Math.round(pinned.price) !== Math.round(r.price)) {
          console.log(`  flipkart: ${job.name} — ₹${r.price} without a pincode, ₹${pinned.price} for ${PIN}`);
          r.deliveryNote = `₹${Math.round(r.price).toLocaleString('en-IN')} is shown without a pincode, from a seller who doesn't deliver to ${PIN}`;
          r.price = pinned.price; r.priceText = null; r.ldPrice = null; sellerChanged = true;
        }
        if (!r.mrp && pinned.mrp > r.price) r.mrp = pinned.mrp;
        if (r.inStock !== false && !pinned.buyable) { r.inStock = false; r.stockWhy = `not sold to ${PIN}`; r.deliveryNote = `Can't be bought for ${PIN} (Chandigarh) on Flipkart`; }
      }
    }
    // Amazon: exact per-product savings from its Payment offers panel; the
    // headline "Upto ₹X" cards are only used if the panel can't be read.
    // Amazon: the "Payment offers" panel, else the offer cards on the page. Never
    // Amazon's generic offer text — it mixes in other sellers' and EMI terms.
    let offers;
    if (s.store === 'amazon') {
      const cards = parseAmazonCards(r.text);
      // Signed-out layout ("Save Extra with N offers") first — it is what the scraper
      // normally sees; the signed-in "Payment offers" panel if that is shown instead.
      const sopp = await amazonSoppOffers(page, r.price);
      offers = sopp.offers.length ? sopp.offers : await amazonPanelOffers(page, r.price);
      for (const c of cards) {
        if (!offers.some(o => o.bank === c.bank && o.cardType === c.cardType && o.amount === c.amount && o.offerType === c.offerType)) offers.push(c);
      }
      if (!offers.length && /bank offer|cashback|no cost emi/i.test(r.text)) {
        await debugDump(page, tag + '-offers');
        diag.push({ store: 'amazon', product: job.name, what: 'offers on page but not readable', detail: page.url() });
      }
    } else if (s.store === 'flipkart') {
      offers = parseFlipkartOffers(r.text, r.offerCards || []);
      if (!offers.length) offers = extractOffers(r.text).filter(o => o.offerType !== 'no_cost_emi');
      if (sellerChanged) offers = [];   // those were the other seller's offers
    } else if (s.store === 'reliance') {
      offers = relianceOffers(relOffers.promo, relOffers.pg || cat?.pg);
      if (!offers.length) offers = extractOffers(r.text);
    } else offers = extractOffers(r.text);
    if (s.store === 'reliance' && relOffers.promo) r.offerCards = [...(r.offerCards || []), ...(relOffers.promo.bank_offers || []).map(b => `${b.offer_desc} | ${b.payment_method} | ${b.offer_percentage || ''}% cap ${b.offer_capping || ''} min ${b.min_car_amount || ''}`)];
    return {
      store: s.store, url: sd?.url || page.url(), status: r.titleDoubt ? 'suspect' : 'ok', price: r.price, mrp: r.mrp, inStock: r.inStock,
      pincode: pinned ? PIN : null,
      title: r.title, priceText: r.priceText, offers, offerRaw: [offerRawLines(r.text), ...(r.offerCards || []).map(c => `[card] ${c}`)].join('\n').slice(0, 6000),
      note: r.titleDoubt ? [r.titleDoubt, r.deliveryNote].filter(Boolean).join(' · ') : r.deliveryNote ? r.deliveryNote
        : s.store === 'reliance' && !/store api/.test(r.stockWhy || '') ? `Stock read from the page (${r.stockWhy}) — Reliance's own stock data didn't load`
        : r.ldPrice && Math.abs(r.ldPrice - r.price) > 1 ? `Structured data says ₹${r.ldPrice}` : null,
    };
  } catch (e) {
    await debugDump(page, tag + '-error');
    diag.push({ store: s.store, product: job.name, what: 'error', detail: String(e.message || e).slice(0, 200) });
    return { store: s.store, url: s.url, status: 'error', note: String(e.message || e).slice(0, 200) };
  } finally {
    await page.close().catch(() => {});
  }
}

// Compare a product's prices across stores: one far below the rest is almost
// always an EMI amount or an accessory (Boombox 3 at ₹641 next to ₹34,999).
function crossCheck(results) {
  const ok = results.filter(r => r.status === 'ok' && r.price > 0);
  if (ok.length < 3) return results;
  const sorted = ok.map(r => r.price).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  for (const r of ok) {
    const ratio = r.price / median;
    if (ratio < 0.4) {
      Object.assign(r, { status: 'not_found', note: `Ignored ₹${r.price} — other stores ~₹${median}, looks like EMI/accessory`, price: null, offers: [] });
    } else if (ratio < 0.65 || ratio > 1.6) {
      r.status = 'suspect';
      r.note = [r.note, `Unusual vs other stores (~₹${median}) — check the listing`].filter(Boolean).join(' · ');
    }
  }
  return results;
}

// ── Main ───────────────────────────────────────────────────────────────────
async function runJobs(context, jobs, mode, budget = null) {
  fkRenewals = 0;   // the PC runs for days: each batch may renew the Flipkart side session again
  const stats = { ok: 0, blocked: 0, not_listed: 0, not_found: 0, error: 0, skipped: 0 };
  const perStore = {};
  let next = 0;
  const worker = async () => {
    // Past the time limit no new product is started; those in progress finish, and
    // everything already saved stays saved. The products left go first next run.
    while (next < jobs.length && !budget?.expired()) {
      const job = jobs[next++];
      const t = Date.now();
      const stores = job.stores.filter(s => !ONLY.length || ONLY.includes(s.store));
      const results = crossCheck(await mapLimit(stores, STORE_CONCURRENCY, s => scrapeStoreTimed(context, job, s)));
      results.forEach(r => {
        const st = r.skipped ? 'skipped' : r.status;
        if (!r.skipped) breaker.record(r.store, r.status);
        stats[st] = (stats[st] || 0) + 1;  // 'suspect' counts separately
        const ps = (perStore[r.store] ||= {});
        ps[st] = (ps[st] || 0) + 1;
      });
      const line = results.map(r => `${r.store}:${r.status === 'ok' || r.status === 'suspect' ? (r.status === 'suspect' ? '⚠' : '') + '₹' + r.price + (r.offers?.length ? `+${r.offers.length}off` : '') : r.status}`).join('  ');
      console.log(`• ${job.name} (${Math.round((Date.now() - t) / 1000)}s)\n    ${line}`);
      // A store that was skipped has no result to save; if every store was skipped the
      // product is left as it was, so it is tried again at the next run.
      const toSave = results.filter(r => !r.skipped);
      if (!toSave.length) continue;
      try { await api(`/price-watch/bot/results/${job.itemId}?worker=${mode}`, { method: 'POST', body: JSON.stringify({ results: toSave }) }); }
      catch (e) { console.log(`    ! could not save: ${e.message}`); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ITEM_CONCURRENCY, jobs.length) }, worker));
  return { stats, perStore, left: Math.max(0, jobs.length - next) };
}

// ── New website listings ────────────────────────────────────────────────────
// The ERP asks for a listing of a product that isn't on itecharena.com yet. The
// page is the one the brand's price rule points at (e.g. Ai+ → Flipkart). Only
// the photos, title and highlights are read here; price, MRP, stock and specs
// come from the ERP, which also builds and publishes the product.
function listingFromPage(store) {
  const abs = u => { try { return u ? new URL(String(u).trim(), location.href).href : ''; } catch { return ''; } };
  const bestOf = img => {
    const ss = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    const last = ss.split(',').map(x => x.trim().split(/\s+/)[0]).filter(Boolean).pop();
    return img.currentSrc || last || img.getAttribute('data-old-hires') || img.getAttribute('data-src') || img.getAttribute('data-zoom-image') || img.getAttribute('src');
  };
  const pidOf = h => { try { return new URL(h, location.href).searchParams.get('pid') || ''; } catch { return ''; } };
  const myPid = pidOf(location.href);
  const pageY = el => Math.round(el.getBoundingClientRect().top + scrollY);
  // A photo inside a link to ANOTHER product is a recommendation tile ("similar
  // products"), never this product's photo. On Flipkart those tiles are the
  // biggest pictures on the page, which is how the first listing got wrong photos.
  const otherProductLink = img => {
    const a = img.closest('a[href]');
    if (!a) return false;
    const h = a.getAttribute('href') || '';
    if (store === 'flipkart') return /\/p\//.test(h) && pidOf(h) !== myPid;
    try { const u = new URL(h, location.href); return u.pathname !== location.pathname && /\/(p|dp|product|products)\//i.test(u.pathname); } catch { return false; }
  };
  const lds = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(s => {
    try { const j = JSON.parse(s.textContent); return Array.isArray(j) ? j : (j['@graph'] || [j]); } catch { return []; }
  });
  const prod = lds.find(o => [].concat(o?.['@type'] || []).join(' ').toLowerCase().includes('product'));
  const main = [].concat(prod?.image || []).map(i => (typeof i === 'string' ? i : i?.url || i?.contentUrl)).filter(Boolean);
  const images = [], showcase = [];
  const add = (list, u) => { const x = abs(u); if (x && !x.startsWith('data:')) list.push(x); };

  if (store === 'amazon') {
    const li = document.querySelector('#landingImage, #imgBlkFront');
    add(images, li?.getAttribute('data-old-hires'));
    try { Object.keys(JSON.parse(li?.getAttribute('data-a-dynamic-image') || '{}')).forEach(u => add(images, u)); } catch { /* none */ }
    // Every photo of the selected colour, full size (the page shows thumbnails of only some).
    const m = document.documentElement.innerHTML.match(/'colorImages':\s*\{\s*'initial':\s*(\[[\s\S]*?\])\s*\}/);
    if (m) { try { JSON.parse(m[1]).forEach(x => add(images, x.hiRes || x.large)); } catch { /* page changed */ } }
    document.querySelectorAll('#altImages img, #imageBlock img').forEach(i => add(images, bestOf(i)));
    document.querySelectorAll('#aplus img, #aplus_feature_div img, #aplusBrandStory_feature_div img, #productDescription img').forEach(i => add(showcase, i.getAttribute('data-src') || bestOf(i)));
  } else if (store === 'flipkart') {
    for (const img of document.querySelectorAll('img')) {
      const src = bestOf(img) || '';
      if (!/rukminim\d*\.flixcart\.com\/image\//.test(src) || otherProductLink(img)) continue;
      if (/cms-rpd-img/.test(src)) add(showcase, src);          // "Showcase" / product description pictures
      else if (/\/(xif0q|kv8fbm80|jfbfde80|k\w{6,8})\//.test(src) && !/cms-brand|promos/.test(src)) add(images, src);
    }
  } else {
    const file = u => String(u || '').split('?')[0].split('/').pop();
    const wanted = new Set(main.map(file));
    const imgs = [...document.images].filter(i => !otherProductLink(i));
    const hero = imgs.find(i => wanted.has(file(bestOf(i)))) || imgs.filter(i => (i.width || 0) * (i.height || 0) > 0 && pageY(i) < 1400).sort((a, b) => b.width * b.height - a.width * a.height)[0];
    let box = hero?.parentElement;
    for (let k = 0; box && k < 8 && box.querySelectorAll('img').length < 3; k++) box = box.parentElement;
    // Tiny pictures (thumbnail strips, icons) come out blurred on the website: only ones whose
    // address gives the full size (VTEX "…/ids/123-80-80/…") are kept.
    const tiny = i => { const w = i.naturalWidth || i.width || 0, h = i.naturalHeight || i.height || 0; return w > 0 && h > 0 && w < 300 && h < 300 && !/\/arquivos\/ids\/\d+-\d+-\d+\//.test(bestOf(i) || '')
      && !i.getAttribute('srcset') && !i.getAttribute('data-srcset') && !i.getAttribute('data-zoom-image') && !i.getAttribute('data-old-hires'); };
    if (box && box.querySelectorAll('img').length <= 30) box.querySelectorAll('img').forEach(i => { if (!otherProductLink(i) && !tiny(i)) add(images, bestOf(i)); });
  }
  // Reliance Digital shows one big photo; the page data holds the whole gallery
  // (…/pictures/item/free/original/<brand>/<item code>/<n>/…), in order.
  if (store === 'reliance') {
    const re = /https:\/\/cdn\.jiostore\.online\/[^"'\s)<>\\]*?\/pictures\/item\/free\/original\/[^/"'\s]+\/(\d+)\/(\d+)\/[^"'\s)<>\\]+?\.(?:jpe?g|png|webp)/gi;
    const found = [...document.documentElement.innerHTML.matchAll(re)].map(m => ({ u: m[0], code: m[1], n: Number(m[2]) }));
    const count = {};
    for (const f of found) count[f.code] = (count[f.code] || 0) + 1;
    const code = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    const byN = new Map();
    for (const f of found) if (f.code === code && !byN.has(f.n)) byN.set(f.n, f.u);
    const gallery = [...byN.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    if (gallery.length > 1) { images.length = 0; gallery.forEach(u => add(images, u)); }
  }
  main.forEach(u => add(images, u));
  if (store !== 'flipkart') add(images, document.querySelector('meta[property="og:image"]')?.content);

  // Highlights as short lines.
  const leafs = el => [...el.querySelectorAll('*')].filter(e => e.childElementCount === 0).map(e => (e.innerText || '').trim()).filter(Boolean);
  let hl = [];
  if (store === 'amazon') hl = [...document.querySelectorAll('#feature-bullets li, #feature-bullets-btf li')].map(x => x.innerText);
  if (!hl.length) {
    // The smallest box around the "Highlights" heading that holds at least 3 real lines
    // ("6000 mAh Battery", "50MP Rear Camera"…); counters like "+14" are not lines.
    const real = t => t.length >= 5 && t.length <= 120 && /[a-z]/i.test(t) && !/^(product highlights|highlights|key features|key highlights|features|all details|show more|read more)$/i.test(t);
    const leafsAll = [...document.querySelectorAll('h1,h2,h3,h4,div,span,p')].filter(d => d.childElementCount === 0);
    // "Product highlights" first: on Flipkart "Key Highlights" is a label on the photo gallery.
    const head = ['product highlights', 'highlights', 'key features', 'features', 'key highlights']
      .map(w => leafsAll.find(d => (d.innerText || '').trim().toLowerCase() === w)).find(Boolean);
    let box = head?.parentElement;
    for (let k = 0; box && k < 6 && leafs(box).filter(real).length < 3; k++) box = box.parentElement;
    if (box) hl = box.querySelector('ul li') ? [...box.querySelectorAll('ul li')].map(l => l.innerText) : leafs(box).filter(real);
  }

  // Variant swatches (Flipkart): links to other pids above the ratings line.
  let swatches = [];
  if (store === 'flipkart') {
    const stop = [...document.querySelectorAll('a[href*="ratings-reviews"]')].map(pageY).sort((a, b) => a - b)[0] ?? 900;
    swatches = [...document.querySelectorAll('a[href*="/p/"][href*="pid="]')]
      .filter(a => pageY(a) < stop)
      .map(a => {
        const text = (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        // A RAM/storage tile: "128 GB + 4 GB ↓14% 17,499 ₹14,999" — its own price and MRP,
        // the MRP accepted only when it agrees with the discount shown on the same tile.
        const mem = text.match(/(\d+)\s*(GB|TB)\s*\+\s*(\d+)\s*GB/i);
        const price = Number((text.match(/₹\s?([\d,]+)/) || [])[1]?.replace(/,/g, '')) || null;
        const disc = text.match(/(\d{1,2})\s?%\s*([\d,]{3,9})(?![\d,])/);
        let mrp = null;
        if (mem && price && disc) {
          const m = Number(disc[2].replace(/,/g, '')), pct = Number(disc[1]);
          if (m > price && Math.abs(price / (1 - pct / 100) - m) / m <= 0.02) mrp = m;
        }
        return { href: abs(a.getAttribute('href')), text: text.slice(0, 60), pid: pidOf(a.getAttribute('href')),
          storage: mem ? Number(mem[1]) * (/tb/i.test(mem[2]) ? 1024 : 1) : null, ram: mem ? Number(mem[3]) : null, price, mrp };
      });
  }
  const h1 = (document.querySelector('h1')?.innerText || '').replace(/\s+/g, ' ').trim();
  return {
    title: prod?.name || h1 || document.querySelector('meta[property="og:title"]')?.content || document.title,
    docTitle: document.title, h1, pid: myPid, url: location.href,
    images, showcase, swatches,
    highlights: hl.slice(0, 15),
    description: prod?.description || document.querySelector('meta[name="description"]')?.content || '',
  };
}

/**
 * The store's Specifications, by section ("Display Features", "Camera Features"…), as
 * label/value rows. Flipkart renders them once "All details" is opened.
 */
function specsFromPage() {
  const vis = e => (e.innerText || '').trim();
  const isHead = t => t.length < 45 && (/(features|details)$/i.test(t) || /^(general|warranty|dimensions|display|camera|battery|connectivity|in the box|product details|technical details)$/i.test(t))
    && !/^(all details|delivery details|product details and more)$/i.test(t);
  const heads = [...document.querySelectorAll('div,span,h2,h3,h4,td,th')].filter(e => e.childElementCount === 0 && isHead(vis(e)) && e.getBoundingClientRect().height > 0);
  const out = [];
  const seen = new Set();
  for (const h of heads) {
    const title = vis(h);
    if (seen.has(title.toLowerCase())) continue;
    let box = h.parentElement;
    for (let k = 0; box && k < 4 && vis(box) === title; k++) box = box.parentElement;
    if (!box) continue;
    const rows = [];
    // Rows are small boxes holding exactly a label and a value.
    for (const r of box.querySelectorAll('div,tr,li')) {
      if (r.children.length !== 2) continue;
      const k = vis(r.children[0]), v = vis(r.children[1]);
      if (!k || !v || k.includes('\n') || k.length > 60 || v.length > 300 || isHead(k)) continue;
      if (r.children[0].querySelector('div div div')) continue;
      rows.push([k, v.replace(/\s*\n\s*/g, ', ')]);
    }
    if (!rows.length) {
      // Fallback: lines after the heading, read as label / value pairs.
      const lines = vis(box).split('\n').map(x => x.trim()).filter(Boolean).slice(1);
      if (lines.length >= 2 && lines.length % 2 === 0 && lines.length <= 60) for (let i = 0; i < lines.length; i += 2) rows.push([lines[i], lines[i + 1]]);
    }
    const uniq = [...new Map(rows.map(r => [r[0].toLowerCase(), r])).values()];
    if (uniq.length) { out.push({ group: title, rows: uniq.slice(0, 40) }); seen.add(title.toLowerCase()); }
  }
  return out.slice(0, 20);
}

/**
 * Every photo of the product on Flipkart: clicking the main photo opens the
 * full-screen gallery (/full-image-view) with all of them; the page shows only 5.
 */
async function flipkartGallery(page, url) {
  await page.waitForSelector('img[src*="/xif0q/"], img[srcset*="/xif0q/"]', { timeout: 10000 }).catch(() => {});
  await sleep(1500);
  const clicked = await page.evaluate(() => {
    const img = [...document.images].filter(i => /\/xif0q\//.test(i.currentSrc || i.src) && !i.closest('a[href*="/p/"]'))
      .sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!img) return false;
    img.click(); return true;
  });
  if (!clicked) return [];
  await page.waitForURL(/full-image-view/, { timeout: 8000 }).catch(() => {});
  await sleep(1500);
  let photos = [];
  if (/full-image-view/.test(page.url())) {
    photos = await page.evaluate(() => [...new Set([...document.images].map(i => i.currentSrc || i.src || '')
      .filter(s => /rukminim\d*\.flixcart\.com\/image\/\d+\/\d+\/xif0q\//.test(s) && !/cms-|promos/.test(s)))]);
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(2500);
  }
  if (!/\/p\//.test(page.url())) { await open(page, url); await sleep(2000); }
  console.log(`    gallery: ${photos.length} photo(s)${clicked ? '' : ' (main photo not found)'}`);
  return photos;
}

/**
 * Opens the "Showcase" tab when the product has one and steps through its carousel
 * (one picture is shown at a time; the next arrow sits at its right edge).
 * Returns every Showcase picture seen.
 */
async function openShowcase(page) {
  const ok = await page.evaluate(() => {
    const e = [...document.querySelectorAll('div,span,a,button')].filter(x => x.childElementCount === 0 && (x.innerText || '').trim() === 'Showcase').pop();
    if (!e) return false;
    e.scrollIntoView(); (e.closest('a,button,[role=button]') || e).click(); return true;
  });
  if (!ok) return [];
  await sleep(2500);
  const seen = new Set(await showcaseImages(page).catch(() => []));
  for (let k = 0, idle = 0; k < 30 && idle < 3; k++) {
    const moved = await page.evaluate(() => {
      const img = [...document.images].find(i => /cms-rpd/.test(i.currentSrc || i.src || i.srcset));
      if (!img) return false;
      const r = img.getBoundingClientRect();
      const next = [...document.querySelectorAll('div,button,span')].filter(e => {
        const b = e.getBoundingClientRect();
        return b.width > 10 && b.width < 60 && b.height > 10 && b.height < 60 && b.top > r.top - 40 && b.bottom < r.bottom + 60 && b.left > r.right - 120;
      }).pop();
      if (!next) return false;
      next.click(); return true;
    }).catch(() => false);
    if (!moved) break;
    await sleep(900);
    const before = seen.size;
    for (const u of await showcaseImages(page).catch(() => [])) seen.add(u);
    idle = seen.size === before ? idle + 1 : 0;
  }
  return [...seen];
}

/** Showcase pictures anywhere in the page's code (some are not on screen yet). */
async function showcaseImages(page) {
  return page.evaluate(() => [...new Set((document.documentElement.innerHTML.match(/https?:\/\/rukminim\d*\.flixcart\.com\/image\/\d+\/\d+\/cms-rpd-img\/[^"'\s\\)?]+/g) || []))]);
}

/** Opens one store page and reads photos, price and (Flipkart) the variant swatches. */
async function readOnePage(context, url, store, name, { specs = false, galleries = null } = {}) {
  const page = await context.newPage();
  try {
    await open(page, url);
    if (/amazon\./.test(url)) await passInterstitial(page, url).catch(() => {});
    const blocked = await isBlocked(page);
    if (blocked) { await debugDump(page, `listing-${slug(name || url)}`); return { ok: false, error: `store page blocked (${blocked})` }; }
    // Flipkart shows 5 photos and "+14": every photo is only in the full-screen gallery.
    // Every RAM/storage of one colour has the same photos: open the gallery once per colour.
    let gallery = [];
    if (store === 'flipkart') {
      const colour = await page.evaluate(() => ((document.querySelector('h1')?.innerText || '').match(/\(([^,()]+),/) || [])[1]?.trim().toLowerCase() || '').catch(() => '');
      if (colour && galleries?.has(colour)) gallery = galleries.get(colour);
      else { gallery = await flipkartGallery(page, url).catch(() => []); if (colour && gallery.length && galleries) galleries.set(colour, gallery); }
    }
    // Galleries and the Showcase load as the page scrolls; "Show more" opens the rest of the Showcase.
    for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await sleep(350); }
    await page.evaluate(() => { for (const e of document.querySelectorAll('div,span,button,a')) if (/^(show more|read more|view more)$/i.test((e.innerText || '').trim())) { try { e.click(); } catch { /* ignore */ } } }).catch(() => {});
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 900).catch(() => {}); await sleep(300); }
    // The Showcase tab (Flipkart) holds the brand's description pictures.
    const showcaseSeen = store === 'flipkart' && specs ? await openShowcase(page).catch(() => []) : [];   // same Showcase on every variant: read it once
    const raw = await page.evaluate(listingFromPage, store);
    if (gallery.length >= raw.images.length) raw.images = gallery;
    if (store === 'flipkart') raw.showcase = [...new Set([...raw.showcase, ...showcaseSeen, ...(await showcaseImages(page).catch(() => []))])];
    const priced = await page.evaluate(readPage, store).catch(() => ({}));
    if (specs) {
      // Open "All details" → "Specifications" so the sections are on screen, then read them.
      for (const label of ['All details', 'Specifications']) {
        await page.evaluate(l => { const e = [...document.querySelectorAll('div,span,a,button')].filter(x => (x.innerText || '').trim() === l).pop(); if (e) { e.scrollIntoView(); e.click(); } }, label).catch(() => {});
        await sleep(1800);
      }
      raw.specs = await page.evaluate(specsFromPage).catch(() => []);
    }
    return { ok: true, url, raw, price: priced.price || priced.ldPrice || null, mrp: priced.mrp || null, inStock: priced.inStock ?? null };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).split('\n')[0].slice(0, 200) };
  } finally { await page.close().catch(() => {}); }
}

/**
 * Reads a listing: the page itself and, on Flipkart, every colour and RAM/storage
 * variant shown on it (each variant page gives its own photos, price and stock).
 */
async function readListing(context, job) {
  const galleries = new Map();
  const first = await readOnePage(context, job.url, job.store, job.name, { specs: true, galleries });
  beat();
  if (!first.ok) return first;
  const pages = new Map([[first.raw.pid || job.url, first]]);
  const famTitle = familyTitle(first.raw.docTitle || first.raw.title);
  const rejected = [];
  if (job.store === 'flipkart') {
    // Only the SAME model's variants: the link must have the model's URL name
    // (/ai-nova-2-5g-…) and the page it opens must carry the same model title.
    // Without this, a "similar products" or "compare" link near the top pulled
    // other phones (Infinix, Samsung…) into the listing.
    const famSlug = flipkartSlug(famTitle);
    const sameModelLink = sw => { try { return new URL(sw.href).pathname.split('/').filter(Boolean)[0].startsWith(famSlug + '-'); } catch { return false; } };
    const queue = first.raw.swatches.filter(sameModelLink);
    const seen = new Set([first.raw.pid]);
    while (queue.length && pages.size < 30) {
      const sw = queue.shift();
      if (!sw.pid || seen.has(sw.pid)) continue;
      seen.add(sw.pid);
      await sleep(600);
      let r = await readOnePage(context, sw.href, job.store, job.name, { galleries });
      if (!r.ok) { await sleep(2500); r = await readOnePage(context, sw.href, job.store, job.name, { galleries }); } // one more try: a variant must not go missing
      beat();
      if (!r.ok) { console.log(`    variant page could not be read: ${sw.href}`); continue; }
      const t = familyTitle(r.raw.docTitle || r.raw.title);
      if (t.toLowerCase() !== famTitle.toLowerCase()) { rejected.push(t); continue; }
      pages.set(sw.pid, r);
      // A storage variant's page lists its own colours: walk those too (same model only).
      for (const s2 of r.raw.swatches) if (s2.pid && !seen.has(s2.pid) && sameModelLink(s2)) queue.push(s2);
    }
    if (rejected.length) console.log(`    skipped ${rejected.length} page(s) of other models: ${[...new Set(rejected)].slice(0, 4).join(', ')}`);
  }
  // Flipkart: the price and stock of each variant as the showroom's pincode gets them.
  if (job.store === 'flipkart') for (const p of pages.values()) {
    const at = await flipkartAtPin(context, p.url);
    beat();
    if (at) { p.price = at.price; p.pincode = PIN; if (p.inStock !== false && !at.buyable) p.inStock = false; }
  }
  // MRP of each RAM/storage from the tiles (the variant page itself doesn't show its MRP).
  const tileMrp = new Map();
  for (const p of pages.values()) for (const sw of p.raw.swatches || []) if (sw.mrp && sw.storage) tileMrp.set(`${sw.storage}/${sw.ram}`, sw.mrp);
  const variants = [...pages.values()].map(p => {
    // Flipkart: only the tile MRP (the page's own "MRP" reading picked up other numbers, e.g. ₹1,04,999 on a ₹13,999 phone).
    const v = variantFromPage(p.raw, { price: p.price, mrp: job.store === 'flipkart' ? null : p.mrp, inStock: p.inStock }, job.store);
    if (!v.mrp && v.storage) v.mrp = tileMrp.get(`${v.storage}/${v.ram}`) ?? null;
    return { ...v, pincode: p.pincode ?? null, family: familyTitle(p.raw.docTitle || p.raw.title) };
  });
  const base = tidyListing({ ...first.raw, images: first.raw.images }, job.store);
  const showcase = tidyListing({ images: [...pages.values()].flatMap(p => p.raw.showcase) }, job.store, 30).images;
  // VTEX brand stores (Motorola): the catalogue has every colour × RAM/storage with full-size
  // photos and the showcase — the page itself only shows 80 px thumbnails of one variant.
  const vt = await vtexCatalogue(context, job.url).catch(e => { console.log(`    (catalogue: ${e.message})`); return null; });
  if (vt?.variants?.length) {
    const vv = vt.variants.map(v => ({ ...v, images: tidyListing({ images: v.images }, job.store, 30).images }));
    console.log(`    catalogue: ${vv.length} variants, ${vv.reduce((n, v) => n + v.images.length, 0)} photos, ${vt.showcase.length} showcase`);
    return { ok: true, title: vt.title || base.title, family: vt.family || familyTitle(first.raw.docTitle || first.raw.title), highlights: base.highlights, description: base.description,
      images: vv[0].images, showcase: vt.showcase.length ? tidyListing({ images: vt.showcase }, job.store, 30).images : showcase, variants: vv, specs: first.raw.specs || [] };
  }
  return { ok: true, title: base.title, family: familyTitle(first.raw.docTitle || first.raw.title), highlights: base.highlights, description: base.description, images: variants[0]?.images ?? base.images, showcase, variants, specs: first.raw.specs || [] };
}

/** A VTEX store's catalogue entry for a product page ("…/<slug>/p"), or null when the site isn't VTEX. */
async function vtexCatalogue(context, url) {
  let u; try { u = new URL(url); } catch { return null; }
  const domain = u.hostname.replace(/^www\./, '');
  if (!brandSiteRule(domain)?.vtex) return null;
  const slug = u.pathname.split('/').filter(Boolean).slice(-2)[0];
  if (!slug || !/\/p\/?$/.test(u.pathname)) return null;
  const r = await context.request.get(`${u.origin}/api/catalog_system/pub/products/search/${encodeURIComponent(slug)}/p`, { timeout: 30000 });
  if (!r.ok()) throw new Error(`catalogue answered ${r.status()}`);
  const j = await r.json();
  return Array.isArray(j) && j[0] ? vtexListing(j[0]) : null;
}

/** Reads every waiting listing page and sends it to the ERP. Returns how many were done. */
async function runListings(getContext) {
  let jobs = [];
  try { jobs = await api('/shopify/bot/listing-jobs?limit=10', {}, 2); } catch (e) { if (!/404/.test(e.message)) console.log(`  (listings: ${e.message})`); return 0; }
  if (!jobs?.length) return 0;
  const context = await getContext();
  console.log(`\n${jobs.length} new website listing(s) to read`);
  for (const job of jobs) {
    beat();
    // Hard limit per listing: a page that hangs is closed and the listing is retried later
    // (the ERP gives each listing 4 tries), instead of the whole scraper stopping.
    const before = new Set(context.pages());
    let timer;
    const r = await Promise.race([
      withSlot(job.store === 'amazon' ? 'amazon' : job.store, () => readListing(context, job)),
      new Promise(res => { timer = setTimeout(() => res({ ok: false, timedOut: true, error: `timed out after ${Math.round(LISTING_TIMEOUT / 60_000)} min` }), LISTING_TIMEOUT); }),
    ]).finally(() => clearTimeout(timer));
    beat();
    if (r?.timedOut) {
      for (const p of context.pages()) if (!before.has(p)) await p.close().catch(() => {});
      console.log(`  ! listing ${job.name}: ${r.error} — will be tried again`);
      continue;   // nothing sent: the lease runs out and the ERP hands it out again
    }
    try {
      const res = await api(`/shopify/bot/listing-result/${job.id}`, { method: 'POST', body: JSON.stringify(r) });
      console.log(`• listing ${job.name}: ${r.ok ? `${r.images.length} photo(s)` : r.error} → ${res?.status || 'sent'}${res?.error ? ` (${res.error})` : ''}`);
    } catch (e) { console.log(`  ! listing ${job.name}: could not send (${e.message})`); }
  }
  return jobs.length;
}

async function main() {
  const t0 = Date.now();
  const qs = `?limit=${LIMIT}${process.env.QUEUED_ONLY === '1' ? '&queued=1' : ''}&worker=cloud`;
  let launched = null;
  const getContext = async () => (launched ||= await launch()).context;
  await runListings(getContext);
  const jobs = await api('/price-watch/bot/jobs' + qs);
  console.log(`${jobs.length} product(s) to check`);
  if (!jobs.length) { if (launched) await launched.browser.close(); return; }
  const { browser, context } = launched ||= await launch();
  // DEADLINE_MIN stops the run cleanly before GitHub kills the job (a killed run
  // reports nothing). 0 or unset = no limit.
  const budget = makeBudget(Number(process.env.DEADLINE_MIN || 0));
  const { stats, perStore, left } = await runJobs(context, jobs, 'cloud', budget);
  await browser.close();
  if (left) {
    console.log(`\nStopped at the time limit after ${budget.elapsedMin()} min: ${left} of ${jobs.length} product(s) are left for the next run.`);
    console.log(`::notice title=time limit::stopped after ${budget.elapsedMin()} min, ${left} of ${jobs.length} products left for the next run`);
  }
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 1000)}s —`, stats);
  report(perStore);
}

// Always-on mode for the showroom PC. Queued products ("Refresh" in the ERP) are
// picked up within ~4 s; when idle it refreshes a few due products at a time.
/** Clear out old debug files left on the PC by earlier versions (and by DEBUG_DUMPS=1). */
function pruneDebugFolder() {
  try {
    const files = fs.readdirSync(DEBUG).filter(n => /\.(png|html)$/i.test(n))
      .map(name => ({ name, mtimeMs: fs.statSync(path.join(DEBUG, name)).mtimeMs }));
    const gone = debugFilesToDelete(files);
    for (const n of gone) fs.rmSync(path.join(DEBUG, n), { force: true });
    if (gone.length) console.log(`Cleared ${gone.length} old debug file(s) from ${DEBUG}`);
  } catch { /* folder missing or locked: nothing to do */ }
}

async function watch() {
  console.log('Price scraper running in watch mode — keep this window open. Ctrl+C to stop.');
  // Below-normal priority: whatever the person at the laptop is doing comes first. The
  // browser it starts inherits this (Windows passes BELOW_NORMAL on to child processes).
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not permitted: carry on */ }
  pruneDebugFolder();
  // Only one copy may work at a time (the PC may start it twice): hold a local port as a lock.
  // A second copy no longer exits — that used to stop the scraper for good after an
  // update. It waits on standby and takes over the moment the working copy stops.
  const net = await import('node:net');
  const tryLock = () => new Promise(res => {
    const srv = net.createServer().once('error', () => res(null)).listen(47231, '127.0.0.1', () => { srv.unref(); res(srv); });
  });
  lockServer = await tryLock();
  if (!lockServer) {
    // Older versions restarted themselves by starting this copy and then sitting on the
    // lock while waiting for it — a deadlock. If the copy holding the lock is our own
    // parent scraper, end it so this (newer) copy can work.
    await endParentScraper();
    console.log('Another copy of the price scraper is working — standing by to take over.');
    while (!(lockServer = await tryLock())) await sleep(10_000);
    console.log('Took over as the working copy.');
  }

  let b = null, lastDue = 0, idleSince = Date.now();
  // A browser hiccup (e.g. Playwright's "Unexpected end of JSON input") must not
  // stop the scraper: drop that browser, start a fresh one, carry on with the queue.
  const recover = e => {
    console.log(`! browser problem: ${String(e?.message || e).split('\n')[0]} — restarting browser`);
    const old = b; b = null; old?.browser.close().catch(() => {});
  };
  process.on('uncaughtException', recover);
  process.on('unhandledRejection', recover);
  // "Still here" to the ERP every 30 s, so a long job (a big batch, website listings)
  // does not make the scraper look offline.
  setInterval(() => { api('/price-watch/bot/ping?worker=local', { method: 'POST', body: '{}' }, 0).catch(() => {}); }, 30_000);
  // Watchdog: nothing has moved for WATCHDOG_MIN minutes — something is stuck for good.
  // Close Chrome and restart the scraper (the PC's background loop starts it again).
  setInterval(async () => {
    if (Date.now() - lastBeat < WATCHDOG) return;
    console.log(`\n! Scraper stuck for ${Math.round((Date.now() - lastBeat) / 60_000)} min — restarting it`);
    lastBeat = Date.now();
    const old = b; b = null;
    await Promise.race([old?.browser.close().catch(() => {}), sleep(15_000)]);
    await restartSelf();
  }, 60_000);
  // While the PC is on, it also keeps every product fresh on schedule: when nothing was
  // asked for, every 15 minutes it takes the products that are due (a home connection
  // gets Amazon and Flipkart pages far more reliably than the cloud). The cloud runs
  // cover the hours the PC is off. DUE_EVERY_MIN=0 turns this off.
  // Shop hours: every 60 minutes, 8 products. Outside them: every 15 minutes, 20 products.
  const DUE_EVERY = () => Number(shopHours() ? (process.env.DUE_EVERY_SHOP_MIN ?? 60) : (process.env.DUE_EVERY_MIN ?? 15)) * 60_000;
  const DUE_BATCH = () => (shopHours() ? Number(process.env.DUE_BATCH_SHOP ?? 8) : Number(process.env.DUE_BATCH ?? 20));
  try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed — carry on */ }
  let lastUpdateCheck = 0, lowNoted = 0, lastListingPoll = 0;
  for (;;) {
    beat();
    // Every 10 minutes (and while idle), pick up a newer version of the scraper from the ERP.
    if (Date.now() - lastUpdateCheck > 10 * 60_000) {
      lastUpdateCheck = Date.now();
      if (await selfUpdate()) {
        if (b) await b.browser.close().catch(() => {});
        await restartSelf();
        return;
      }
    }
    try {
      if (Date.now() - lastListingPoll > 20_000) {
        lastListingPoll = Date.now();
        const n = await runListings(async () => { if (!b || !b.browser.isConnected()) b = await launch(); return b.context; });
        if (n) idleSince = Date.now();
      }
      let jobs = await api('/price-watch/bot/jobs?queued=1&limit=12&worker=local', {}, 2);
      let kind = 'requested';
      if (!jobs.length && DUE_EVERY() > 0 && Date.now() - lastDue > DUE_EVERY()) {
        if (memoryLow()) {
          // The PC is short of memory: leave the scheduled refresh for later (the cloud runs cover it).
          if (Date.now() - lowNoted > 10 * 60_000) { console.log(`(PC busy: ${freeMb()} MB free — scheduled refresh waits)`); lowNoted = Date.now(); }
          if (b) { await b.browser.close().catch(() => {}); b = null; }
        } else {
          jobs = await api(`/price-watch/bot/jobs?limit=${DUE_BATCH()}&worker=local`, {}, 2); kind = 'due'; lastDue = Date.now();
        }
      }
      if (!jobs.length) {
        // Close Chrome 2 idle minutes after the last refresh — nothing runs in between.
        if (b && Date.now() - idleSince > 2 * 60_000) { await b.browser.close().catch(() => {}); b = null; }
        // Nothing asked for lately: look less often (each look uses the server's data allowance).
        await sleep(Date.now() - idleSince > 5 * 60_000 ? 15_000 : 4000);
        continue;
      }
      if (!b || !b.browser.isConnected()) b = await launch();
      const t0 = Date.now();
      console.log(`\n${new Date().toLocaleTimeString('en-IN')} — ${jobs.length} ${kind} product(s)`);
      // A scheduled batch stops early if the PC runs short of memory; asked-for products always finish.
      const r = await runJobs(b.context, jobs, 'local', kind === 'due' ? { expired: memoryLow } : null);
      console.log(`  done in ${Math.round((Date.now() - t0) / 1000)}s${r.left ? ` (stopped early, PC busy — ${r.left} left for later)` : ''}`);
      // Chrome is closed after every scheduled batch so it gives its memory back at once.
      if (kind === 'due' && b) { await b.browser.close().catch(() => {}); b = null; }
      idleSince = Date.now();
    } catch (e) {
      console.log(`! ${e.message} — retrying in 15 s`);
      if (b && !b.browser.isConnected()) b = null;
      await sleep(15_000);
    }
  }
}

// ── Self-update (showroom PC) ───────────────────────────────────────────────
// Compares this folder's files with the ones on the ERP server and, when they
// differ, writes the new ones and restarts — no one has to copy files by hand.
async function selfUpdate() {
  if (process.env.NO_SELF_UPDATE === '1') return false;
  try {
    const { createHash } = await import('crypto');
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const remote = await api('/price-watch/bot/scraper-version', {}, 1);
    const h = createHash('sha256');
    for (const f of remote.files) { try { h.update(f + '\0' + fs.readFileSync(path.join(dir, f))); } catch { /* missing */ } }
    if (h.digest('hex').slice(0, 16) === remote.version) return false;
    const files = [];
    for (const f of remote.files) files.push(await api(`/price-watch/bot/scraper-file/${f}`, {}, 2));
    for (const f of files) { if (f?.content && f.content.length > 50) fs.writeFileSync(path.join(dir, f.name), f.content); }
    console.log(`\n↻ Scraper updated to version ${remote.version} — restarting…`);
    return true;
  } catch (e) {
    console.log(`(update check skipped: ${String(e?.message || e).slice(0, 80)})`);
    return false;
  }
}

let lockServer = null;

/**
 * Restart into the new files. The lock is released first and this process exits; the
 * background loop on the PC (RUN-BACKGROUND.bat / START-SCRAPER.bat) starts the new
 * version a few seconds later. Run any other way, a fresh copy is started here.
 */
async function restartSelf() {
  try { lockServer?.close(); } catch { /* already closed */ }
  lockServer = null;
  if (process.env.SCRAPER_LOOP === '0') {
    const { spawn } = await import('child_process');
    spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: process.env, detached: true }).unref();
  }
  setTimeout(() => process.exit(0), 300);
}

/** If our parent process is an older scraper waiting on us, end it (Windows and Linux). */
async function endParentScraper() {
  const ppid = process.ppid;
  if (!ppid || ppid <= 1) return;
  try {
    let cmd = '';
    if (process.platform === 'win32') {
      const { execFileSync } = await import('child_process');
      cmd = execFileSync('powershell', ['-NoProfile', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${ppid}").CommandLine`], { encoding: 'utf8', timeout: 15000 });
    } else {
      const fs = await import('fs');
      cmd = fs.readFileSync(`/proc/${ppid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    }
    if (/node/i.test(cmd) && /index\.mjs/i.test(cmd)) {
      console.log('Ending the older scraper copy that started this one…');
      process.kill(ppid);
    }
  } catch { /* can't tell — just stand by */ }
}

/** Per-store results + example failures, as GitHub annotations and a job summary (both public). */
function report(perStore) {
  const esc = s => String(s).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, ' ');
  const g = diag.filter(d => d.store === 'google');
  if (g.length) console.log(`::warning title=google::${esc(g.slice(0, 2).map(d => `[${d.product}] ${d.what}`).join(' || '))}`);
  for (const [store, c] of Object.entries(perStore)) {
    const counts = Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ');
    const ex = diag.filter(d => d.store === store).slice(0, 2).map(d => `[${d.product}] ${d.what}: ${d.detail}`).join(' || ');
    console.log(`::notice title=${store}::${esc(counts + (ex ? ' || ' + ex : '')).slice(0, 900)}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = Object.entries(perStore).map(([st, c]) => `| ${st} | ${Object.entries(c).map(([k, v]) => `${k}: ${v}`).join(', ')} |`).join('\n');
    const fails = diag.slice(0, 40).map(d => `| ${d.store} | ${d.product} | ${d.what} | ${String(d.detail).replace(/\|/g, '/').slice(0, 300)} |`).join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `## Price scraper\n\n| Store | Results |\n|---|---|\n${rows}\n\n### Failures\n\n| Store | Product | What | Detail |\n|---|---|---|---|\n${fails}\n`);
  }
}

export { open as openPage, launch, scrapeStore, amazonSoppOffers, readPage, pickMemoryVariant, findViaSitemap, crossCheck, runJobs, breaker, flipkartAtPin, debugDump, pruneDebugFolder, readListing };
// Run when started directly (`node index.mjs`), not when imported by tests.
// fileURLToPath handles Windows paths ("C:\\…") and spaces correctly.
const isMain = (() => {
  try { return !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(); }
  catch { return false; }
})();
if (isMain && !process.env.SCRAPER_TEST) {
  (WATCH ? watch() : main()).catch(e => { console.error('FAILED:', e.message); process.exit(1); });
}
