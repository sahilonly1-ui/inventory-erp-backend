// Read-only DB look-up for diagnosis. Input: {"pw": "...", "q": ["SELECT ..."]}. Only SELECT/WITH run.
import { execSync } from 'node:child_process';
execSync('npm i pg@8 --no-save --no-audit --no-fund', { stdio: 'ignore' });
const { default: pg } = await import('pg');
const inp = JSON.parse(process.env.SITES || '{}');
const P = o => console.log('PROBE ' + JSON.stringify(o));
const PROJECT = 'xukbgkwagjtzxoobcyuk';
const regions = ['ap-south-1', 'ap-southeast-1', 'ap-northeast-1', 'us-east-1', 'us-west-1', 'eu-central-1', 'eu-west-1', 'ap-southeast-2'];
const cfgs = [
  ...regions.flatMap(r => [0, 1].map(n => ({ host: `aws-${n}-${r}.pooler.supabase.com`, port: 5432, user: `postgres.${PROJECT}` }))),
  { host: `db.${PROJECT}.supabase.co`, port: 5432, user: 'postgres' },
];
let c;
for (const cf of cfgs) {
  const cl = new pg.Client({ ...cf, password: inp.pw, database: 'postgres', ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000 });
  try { await cl.connect(); c = cl; P({ connected: cf.host }); break; } catch (e) { /* next */ }
}
if (!c) { P({ err: 'no connection' }); process.exit(0); }
await c.query('SET default_transaction_read_only = on');
for (const q of inp.q || []) {
  if (!/^\s*(select|with)\b/i.test(q)) { P({ skip: q.slice(0, 60) }); continue; }
  try { const r = await c.query(q); P({ q: q.slice(0, 80), rows: r.rows }); } catch (e) { P({ q: q.slice(0, 80), err: e.message }); }
}
await c.end();
