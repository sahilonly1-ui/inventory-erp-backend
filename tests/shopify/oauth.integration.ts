/**
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432).
 * Shopify is faked at fetch(). It wipes the products and Shopify tables of THAT database — never point it at Supabase.
 * Run from the repo root: npx ts-node --transpile-only tests/shopify/oauth.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production'; process.env.SHOPIFY_API_SECRET = 'test-secret-0123456789'; process.env.SHOPIFY_API_KEY = 'key123';
const { Pool } = require('pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
const prismaPath = require.resolve('../../src/config/prisma.ts');
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: { prisma: { $queryRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rows, $executeRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rowCount } } } as any;
import crypto from 'crypto';
import express from 'express';
let failures = 0;
const check = (n: string, a: any, e: any) => { const ok = JSON.stringify(a) === JSON.stringify(e); if (!ok) failures++; console.log(`${ok ? '  PASS' : '  FAIL'}  ${n}${ok ? '' : ` expected ${JSON.stringify(e)} got ${JSON.stringify(a)}`}`); };
(async () => {
  const realFetch = globalThis.fetch;
  const tokenCalls: any[] = [];
  let expiresIn = 3600;
  (globalThis as any).fetch = async (url: any, init: any) => {
    if (String(url).includes('/admin/oauth/access_token')) { const b = JSON.parse(init.body); tokenCalls.push(b); return { ok: true, status: 200, json: async () => ({ access_token: 'tok_' + tokenCalls.length, scope: 'read_products,write_inventory', expires_in: expiresIn, refresh_token: 'ref_' + tokenCalls.length, refresh_token_expires_in: 7776000 }) }; }
    if (String(url).includes('/graphql.json')) return { ok: true, status: 200, json: async () => ({ data: { usedToken: init.headers['X-Shopify-Access-Token'] } }) };
    return realFetch(url, init);
  };
  await pool.query('DELETE FROM shopify_auth');
  const { oauthRouter } = require('../../src/modules/shopify/oauth.ts');
  const { gql } = require('../../src/modules/shopify/client.ts');
  const app = express(); app.use(oauthRouter);
  const srv = app.listen(0); const port = (srv.address() as any).port;
  const get = (path: string) => realFetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });

  const r1 = await get('/auth?shop=bad.com');
  check('bad shop refused', r1.status, 400);
  const r2 = await get('/auth?shop=itecharena-com.myshopify.com');
  const loc = r2.headers.get('location') || '';
  check('install redirects to Shopify with scopes and state', [r2.status, loc.startsWith('https://itecharena-com.myshopify.com/admin/oauth/authorize'), /write_inventory/.test(decodeURIComponent(loc)), /state=/.test(loc)], [302, true, true, true]);
  const state = decodeURIComponent(new URL(loc).searchParams.get('state')!);
  const sign = (q: Record<string, string>) => { const m = Object.entries(q).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&'); return crypto.createHmac('sha256', 'test-secret-0123456789').update(m).digest('hex'); };
  const qs = (q: Record<string, string>) => new URLSearchParams(q).toString();
  const base = { code: 'c1', shop: 'itecharena-com.myshopify.com', state, timestamp: '1' };
  const r3 = await get('/auth/callback?' + qs({ ...base, hmac: 'f'.repeat(64) }));
  check('forged HMAC refused', r3.status, 403);
  const r4 = await get('/auth/callback?' + qs({ ...base, state: '1.2.3', hmac: sign({ ...base, state: '1.2.3' }) }));
  check('forged state refused', r4.status, 403);
  const r5 = await get('/auth/callback?' + qs({ ...base, hmac: sign(base) }));
  check('valid callback stores token', [r5.status, tokenCalls[0]?.expiring, tokenCalls[0]?.code], [200, '1', 'c1']);
  const [row] = (await pool.query('SELECT * FROM shopify_auth')).rows;
  check('token stored encrypted, not in plain text', [row.accessToken.startsWith('v1.'), row.accessToken.includes('tok_1'), row.refreshToken.includes('ref_1')], [true, false, false]);
  const page = await r5.text();
  check('token never shown on the page', page.includes('tok_1'), false);

  const d1 = await gql('itecharena-com.myshopify.com', '{ shop { name } }');
  check('fresh token used as is', [d1.usedToken, tokenCalls.length], ['tok_1', 1]);
  await pool.query(`UPDATE shopify_auth SET "expiresAt" = now() + interval '1 minute'`);
  const [a, b] = await Promise.all([gql('itecharena-com.myshopify.com', '{a}'), gql('itecharena-com.myshopify.com', '{b}')]);
  check('near expiry: refreshed once (not twice) and new token used', [tokenCalls.length, tokenCalls[1]?.grant_type, tokenCalls[1]?.refresh_token, a.usedToken, b.usedToken], [2, 'refresh_token', 'ref_1', 'tok_2', 'tok_2']);
  // Throttled by Shopify: waits for the bucket to refill, then succeeds.
  let n = 0;
  const prevFetch = (globalThis as any).fetch;
  (globalThis as any).fetch = async (url: any, init: any) => {
    if (!String(url).includes('/graphql.json')) return prevFetch(url, init);
    n++;
    if (n === 1) return { ok: true, status: 200, json: async () => ({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 400, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 350, restoreRate: 50 } } } }) };
    return { ok: true, status: 200, json: async () => ({ data: { fine: true }, extensions: { cost: { throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 900, restoreRate: 50 } } } }) };
  };
  const t0 = Date.now();
  const thr = await gql('itecharena-com.myshopify.com', '{ x }');
  const waited = Date.now() - t0;
  check('throttled: waits about the time Shopify needs (≈1.2 s), then succeeds', [thr.fine, waited > 900 && waited < 4000], [true, true]);
  srv.close(); await pool.end();
  console.log(failures ? `\n${failures} FAILED` : '\nAll passed'); process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
