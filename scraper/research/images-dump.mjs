// Read-only: open product pages and print every product-photo URL found on them.
process.env.SCRAPER_TEST = '1';
const { launch } = await import('../index.mjs');
const LIST = JSON.parse(process.env.SITES || '[]');
const { browser, context } = await launch();
for (const it of LIST) {
  const page = await context.newPage();
  try {
    await page.goto(it.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(700); }
    // click through gallery thumbnails/arrows where present
    const urls = await page.evaluate(() => {
      const out = new Set();
      const add = s => { if (s && /^https?:/.test(s)) out.add(s.split(' ')[0]); };
      document.querySelectorAll('img').forEach(i => { add(i.currentSrc); add(i.src); add(i.getAttribute('data-src')); (i.getAttribute('srcset') || '').split(',').forEach(x => add(x.trim())); });
      document.querySelectorAll('source').forEach(s => (s.getAttribute('srcset') || '').split(',').forEach(x => add(x.trim())));
      const html = document.documentElement.innerHTML;
      for (const m of html.matchAll(/https?:\\?\/\\?\/[^"'\s)<>]+?\.(?:jpe?g|png|webp)(?:\?[^"'\s)<>]*)?/gi)) add(m[0].replace(/\\\//g, '/'));
      return [...out];
    });
    console.log('IMAGES ' + JSON.stringify({ name: it.name, url: it.url, title: await page.title(), urls }));
  } catch (e) { console.log('IMAGES ' + JSON.stringify({ name: it.name, error: String(e).slice(0, 200) })); }
  await page.close();
}
await browser.close();
