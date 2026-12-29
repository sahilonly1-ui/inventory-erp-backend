// Read-only: every product page in Portronics' own sitemap (allowed by its robots.txt).
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async u => { for (let k = 0; k < 3; k++) { try { const r = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'en-IN' } }); if (r.ok) return { t: await r.text(), url: r.url }; await r.text(); if (r.status === 404) return { s: 404 }; } catch {} await sleep(3000 * (k + 1)); } return { s: 'fail' }; };
const sm = await get('https://www.portronics.com/sitemap/products/1.xml');
let urls = [...sm.t.matchAll(/<loc>([^<]+)/g)].map(m => m[1]).filter(u => /\/products\//.test(u));
const extra = JSON.parse(process.env.SITES || '[]'); if (extra[0] === 'guess') urls = JSON.parse((await import('node:fs')).readFileSync(new URL('./por-guess.json', import.meta.url))); else if (extra.length) urls = extra;
console.log('URLS ' + urls.length);
function decode(html) {
  let s = ''; for (const m of html.matchAll(/streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)/g)) s += JSON.parse(m[1]);
  let arr; try { arr = JSON.parse(s.split('\n')[0]); } catch { return null; }
  const val = (i, d = 0) => { if (typeof i !== 'number' || i < 0) return null; const v = arr[i]; if (v === null || typeof v !== 'object') return v; if (d > 5) return null; if (Array.isArray(v)) return v.map(x => typeof x === 'number' ? val(x, d + 1) : x); const o = {}; for (const [k, x] of Object.entries(v)) o[arr[+k.slice(1)]] = val(x, d + 1); return o; };
  for (let i = 0; i < arr.length; i++) { const v = arr[i]; if (v && typeof v === 'object' && !Array.isArray(v)) { const ks = Object.keys(v).map(k => arr[+k.slice(1)]); if (ks.includes('variants') && ks.includes('handle') && ks.includes('title')) return val(i); } }
  return null;
}
let i = 0;
const strip = h => h.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const run = async () => { for (;;) { const u = urls[i++]; if (!u) return;
  const { t, s, url } = await get(u);
  if (!t) { console.log('PROBE ' + JSON.stringify({ u, err: s })); continue; }
  let ld = null; for (const m of t.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)) { try { const j = JSON.parse(m[1]); if (/Product/.test(j['@type'])) ld = j; } catch {} }
  const p = decode(t);
  const row = (t.match(/>Product code<\/span><span[^>]*>([^<]*)/i) || [])[1] || null;
  const desc = [...new Set([...strip(t.replace(/<script[\s\S]*?<\/script>/g, ' ')).matchAll(/(?:product|model)\s*(?:code|no|number)?\.?\s*:?\s*((?:POR[- ]?\d{3,5}[^:]{0,25}?)+)/gi)].map(m => m[1].slice(0, 200)))].slice(0, 4);
  const o = ld?.offers; const vs = (Array.isArray(p?.variants) ? p.variants : p?.variants?.nodes || []).map(v => { const c = { ...v }; for (const k of ['image', 'images', 'product', 'gallery', 'src', 'media']) delete c[k]; return c; });
  console.log('PROBE ' + JSON.stringify({ u, url, title: ld?.name || p?.title, type: p?.productType || null, eyebrow: p?.eyebrow || null, sub: p?.subtitle || null, row, desc, price: Array.isArray(o) ? o.map(x => x.price) : (o?.price ?? o?.lowPrice), avail: Array.isArray(o) ? null : o?.availability, vs }).slice(0, 7000));
  await sleep(300); } };
await Promise.all([run(), run(), run()]); console.log('DONE');
