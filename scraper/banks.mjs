// Bank offers on Amazon, read from the banks' own offer pages (never from Amazon), 4 times a day.
// A site whose robots.txt forbids the page, or that refuses the visit, is left alone.
// Env: AGENT_KEY · API_BASE · CHANNEL=chrome · DRY=1 (print only)
import { chromium } from 'playwright';
import { axis, sbi, headline, hsbc, deals, complete } from './bankOffers.mjs';

const API = process.env.API_BASE || 'https://inventory-erp-backend-iplr.onrender.com/api/v1';
const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined });
const ctx = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const robots = new Map();
async function allowed(url) {
  const u = new URL(url);
  if (!robots.has(u.origin)) {
    const r = await ctx.request.get(u.origin + '/robots.txt', { timeout: 20_000 }).catch(() => null);
    const t = r?.ok() ? await r.text() : '';
    const rules = []; let mine = false, inAgents = false;
    if (!/<html/i.test(t)) for (const line of t.split('\n')) {
      const m = line.replace(/#.*/, '').match(/^\s*(user-agent|allow|disallow)\s*:\s*(.*?)\s*$/i); if (!m) continue;
      if (/user-agent/i.test(m[1])) { mine = (inAgents && mine) || m[2] === '*'; inAgents = true; continue; }
      inAgents = false;
      if (mine && m[2]) rules.push({ ok: /^allow$/i.test(m[1]), len: m[2].length, re: new RegExp('^' + m[2].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')) });
    }
    robots.set(u.origin, { refused: r?.status() === 403 || r?.status() === 401, rules });
  }
  const { refused, rules } = robots.get(u.origin), path = u.pathname + u.search;
  if (refused) return false;
  const hit = rules.filter(x => x.re.test(path)).sort((a, b) => b.len - a.len || Number(b.ok) - Number(a.ok))[0];
  return !hit || hit.ok;
}
async function open(url) {
  if (!(await allowed(url))) throw new Error('the site does not allow automatic reading');
  const p = await ctx.newPage();
  try {
    const r = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    if (!r || r.status() >= 400) throw new Error(`the page answered ${r?.status()}`);
    await sleep(5000);
    for (let i = 0; i < 10; i++) { await p.mouse.wheel(0, 1500); await sleep(500); }
    await sleep(1500);
    const text = await p.locator('body').innerText();
    // Some lists (Kotak) load more while scrolling and keep links in the page's code only.
    const base = p.url(), html = await p.content();
    const links = [...html.matchAll(/(?:href|data-[a-z-]*(?:url|link|href)[a-z-]*)="([^"]+)"/gi)].map(m => { try { return new URL(m[1].replace(/&amp;/g, '&'), base).href; } catch { return ''; } });
    return { text, links, url: p.url() };
  } finally { await p.close(); }
}
const pick = (links, re, n = 6) => [...new Set(links.map(l => l.split('#')[0]).filter(l => re.test(l)))].slice(0, n);
/** Every Amazon offer page linked from a list page, each read with `parse`. */
const follow = (list, re, parse) => async () => {
  const found = pick((await open(list)).links, re), out = [];
  let read = 0, why = null;
  for (const u of found) { try { const p = await open(u); read++; out.push(...parse(p.text, p.url)); } catch (e) { why = e; } }
  if (found.length && !read) throw why;
  return out;
};
const till = days => new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const SOURCES = [
  ['Axis Bank', follow('https://www.axis.bank.in/offers/amazon-offers', /axis\.bank\.in\/offers\/amazon-offers\/[^/?]+$/i, axis)],
  ['SBI Card', follow('https://www.sbicard.com/en/personal/offers.page', /sbicard\.com\/.*offer-id=amazon|sbicard\.com\/.*\/offer\/amazon/i, sbi)],
  ['Kotak', follow('https://www.kotak.bank.in/en/offers.html', /kotak\.bank\.in\/.*offer-details\/\d+\/amazon/i, headline('Kotak'))],
  ['RBL Bank', follow('https://www.rbl.bank.in/offers', /rbl\.bank\.in\/offers-and-promotions\/amazon[^/]*$/i, headline('RBL Bank'))],
  ['HSBC', async () => { const p = await open('https://www.hsbc.bank.in/credit-cards/offers/'); return hsbc(p.text, p.url); }],
  // What banks that refuse automatic reading (HDFC, AU, Federal…) offer on Amazon: posts of the last 10 days, always for the admin's OK.
  ['SaveMoneyIndia', async () => {
    const posts = pick((await open('https://savemoneyindia.com/')).links, /savemoneyindia\.com\/[a-z0-9-]*amazon[a-z0-9-]*\/?$/i, 10), read = [], out = new Map();
    for (const u of posts) {
      let p; try { p = await open(u); } catch { continue; }
      const L = p.text.split('\n').map(l => l.trim()).filter(Boolean);
      const at = L.findIndex(l => /^[A-Z][a-z]+ \d{1,2}, \d{4}\s*\|/.test(l)), day = at < 0 ? NaN : Date.parse(L[at].split('|')[0]);
      if (!(Date.now() - day < 10 * 86_400_000)) continue;
      read.push({ p, title: (L[at - 1] ?? 'Amazon').replace(/\s*[–-]\s*Amazon$/i, ''), ours: /filed in:[^\n]*(mobile|electronic|computer)/i.test(p.text) });
    }
    // Our kind of products first: a car or clothes sale can have other limits.
    for (const { p, title } of read.sort((a, b) => Number(b.ours) - Number(a.ours))) {
      for (const o of deals(p.text, p.url, { title, till: till(3) })) {
        const k = [o.bank, o.cardType, o.mode].join('|'); if (!out.has(k)) out.set(k, o);
      }
    }
    return [...out.values()];
  }],
];

const sources = [];
for (const [name, run] of SOURCES) {
  try { const offers = await run(); sources.push({ name, ok: true, offers }); }
  catch (e) { const error = String(e.message).split('\n')[0].slice(0, 160); sources.push({ name, ok: false, error, offers: [] }); }
}
const listed = sources.find(s => s.name === 'SaveMoneyIndia')?.offers ?? [];
for (const s of sources) {
  if (s.name !== 'SaveMoneyIndia') s.offers = complete(s.offers, listed);
  console.log(`${s.name}: ${s.ok ? s.offers.length : s.error}`);
  for (const o of s.offers) console.log(`   ${o.summary} · till ${o.endsOn}${o.ask ? `  [ask: ${o.ask}]` : ''}`);
}
await browser.close();
if (!process.env.DRY) {
  let r, last;
  for (let i = 0; i < 4 && !r?.ok; i++) { if (i) await sleep(15_000); r = await fetch(`${API}/price-watch/bot/bank-offers`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-key': process.env.AGENT_KEY ?? '' }, body: JSON.stringify({ sources }) }).catch(e => { last = e; }); }
  if (!r?.ok) { console.error('Not saved:', r?.status ?? last?.message); process.exit(1); }
  console.log('Saved:', JSON.stringify((await r.json()).data));
}
if (sources.every(s => !s.ok)) process.exit(1);
