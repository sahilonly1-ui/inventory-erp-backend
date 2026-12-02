// Run the real listing reader on store pages and print what it found.
process.env.SCRAPER_TEST = '1';
const { launch, readListing } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const it of LIST) {
  const t0 = Date.now();
  const r = await readListing(context, { id: 'x', name: it.name || 'test', store: it.store, url: it.url });
  console.log('LISTING ' + JSON.stringify({ secs: Math.round((Date.now() - t0) / 1000), ...r }));
}
await browser.close();
