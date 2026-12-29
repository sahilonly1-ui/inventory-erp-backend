// Read-only: Portronics on Amazon through the ERP's Amazon API lookup. SITES='["search"]' or '["B0..", …]'
const API = 'https://inventory-erp-backend-iplr.onrender.com/api/v1/price-watch/bot/amazon/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, body) => { for (let i = 1; ; i++) { try { const r = await fetch(API + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-key': process.env.AGENT_KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(280000) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${r.status} ${j?.error?.message || ''}`); return j.data; } catch (e) { if (i >= 4) throw e; await sleep(8000 * i); } } };
import fs from 'node:fs';
const all = JSON.parse(fs.readFileSync(new URL('./por-products.json', import.meta.url)));
const a = JSON.parse(process.env.SITES || '[]');
if (a[0] === 'search') {
  const KIND = { Cables: 'cable', 'Power Adapters': 'charger', 'Power Banks': 'power bank', Mouse: 'mouse', 'USB Hubs': 'usb hub', 'Car Chargers': 'car charger', 'Wireless Chargers': 'wireless charger' };
  const qs = [...new Set(all.map(p => `portronics ${p.model} ${KIND[p.cat] || ''}`.replace(/[^\w.+ -]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()))];
  if (a[1] === 'again') qs.splice(0, 9999, ...JSON.parse(fs.readFileSync(new URL('./por-az2.json', import.meta.url))));
  console.log('N ' + qs.length);
  const seen = new Set(); let bad = 0;
  for (const q of qs) {
    try { const r = await post('search', { keywords: q, brand: 'Portronics' }); const items = r.items; console.log('PROBE ' + JSON.stringify({ q, ids: items.map(i => i.asin), items: items.filter(i => !seen.has(i.asin)).map(i => (seen.add(i.asin), { ...i, name: i.name.slice(0, 260) })) })); bad = 0; }
    catch (e) { console.log('PROBE ' + JSON.stringify({ q, err: e.message })); if (++bad > 4) break; }
  }
} else { if (a[0] === 'prices') a.splice(0, 9, ...JSON.parse(fs.readFileSync(new URL('./por-asins.json', import.meta.url)))); for (let i = 0; i < a.length; i += 20) {
  try { console.log('PRICE ' + JSON.stringify(await post('prices', { asins: a.slice(i, i + 20) }))); } catch (e) { console.log('PRICEERR ' + JSON.stringify({ from: i, err: e.message })); }
}}
