process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const { browser, context } = await launch();
const P = o => console.log('PROBE ' + JSON.stringify(o));
for (const u of ['https://www.portronics.com/robots.txt', 'https://www.portronics.com/sitemap.xml', ...JSON.parse(process.env.SITES || '[]')]) {
  const r = await context.request.get(u).catch(e => null);
  const t = r ? await r.text() : '';
  const locs = [...t.matchAll(/<loc>([^<]+)/g)].map(m => m[1]);
  const ld = [...t.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1].slice(0, 1500));
  const por = [...new Set((t.match(/POR[- ]?\d{3,4}/gi) || []))].slice(0, 10);
  P({ u, final: r?.url(), s: r?.status(), len: t.length, nloc: locs.length, locs: [...locs.slice(0, 5), ...locs.slice(-5)], ld, por, head: ld.length || locs.length ? undefined : t.slice(0, 700), sku: (t.match(/.{80}\\?"sku\\?":.{200}/g) || []).slice(0, 2) });
}
await browser.close();
