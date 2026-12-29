for (const u of JSON.parse(process.env.SITES || '[]')) {
  const t = await (await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36' } })).text();
  const s = t.replace(/\\"/g, '"');
  const at = re => [...s.matchAll(re)].slice(0, 6).map(m => s.slice(Math.max(0, m.index - 250), m.index + 350));
  console.log('PROBE ' + JSON.stringify({ u, por: at(/POR[- ]?\d{3,4}/gi), cmp: at(/compareAt/gi).slice(0, 3), vars: at(/"variants?"/gi).slice(0, 3) }));
}
