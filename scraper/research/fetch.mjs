// Fetch public URLs (SITES = [url, …]) and print each body gzipped + base64 in PROBE chunks.
import { gzipSync } from 'node:zlib';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
for (const [i, url] of JSON.parse(process.env.SITES || '[]').entries()) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json,text/html,*/*' } });
    const b = gzipSync(Buffer.from(await r.arrayBuffer())).toString('base64');
    const parts = b.match(/.{1,60000}/g) || [''];
    parts.forEach((p, k) => console.log(`PROBE ${i} ${k}/${parts.length} ${r.status} ${p}`));
  } catch (e) { console.log(`PROBE ${i} 0/1 ERR ${e.message}`); }
}
