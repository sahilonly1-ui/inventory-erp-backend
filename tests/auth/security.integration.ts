/**
 * Two-step sign-in and password rules, over real HTTP routes.
 * Needs a throwaway local Postgres with prisma/schema.sql applied (socket /tmp/pg, port 55432). It adds and removes test users in THAT database only.
 * Run from the repo root: npx ts-node --transpile-only tests/auth/security.integration.ts
 */
process.env.DATABASE_URL = 'postgresql://postgres@localhost:55432/postgres';
process.env.JWT_ACCESS_SECRET = 'x'.repeat(40); process.env.JWT_REFRESH_SECRET = 'y'.repeat(40);
process.env.NODE_ENV = 'production'; process.env.AUTH_RATE_LIMIT_MAX = '1000'; process.env.RATE_LIMIT_MAX = '1000';
const B = require('path').join(__dirname, '..', '..');
const { Pool } = require(B + '/node_modules/pg');
const pool = new Pool({ host: '/tmp/pg', port: 55432, user: 'postgres', database: 'postgres' });
const rows = async (s: string, ...p: any[]) => (await pool.query(s, p)).rows;
const withRoles = async (u: any) => u && ({ ...u, roles: u.email.startsWith('admin') ? [{ name: 'ADMIN', permissions: [{ code: '*' }] }] : [{ name: 'STAFF', permissions: [{ code: 'products.read' }] }] });
const findUser = async ({ where: w }: any) => withRoles((await rows(`SELECT * FROM users WHERE ($1::text IS NULL OR id=$1) AND ($2::text IS NULL OR email=$2) AND "isDeleted"=false`, w.id ?? null, w.email ?? null))[0]);
const audits: any[] = []; const logins: any[] = [];
const db: any = {
  $queryRawUnsafe: rows, $executeRawUnsafe: async (s: string, ...p: any[]) => (await pool.query(s, p)).rowCount,
  user: { findFirst: findUser, findFirstOrThrow: findUser, update: async ({ where, data }: any) => { if (data.passwordHash) await rows(`UPDATE users SET "passwordHash"=$2 WHERE id=$1`, where.id, data.passwordHash); return withRoles((await rows(`SELECT * FROM users WHERE id=$1`, where.id))[0]); } },
  refreshToken: { findUnique: async ({ where }: any) => (await rows(`SELECT * FROM refresh_tokens WHERE "tokenHash"=$1`, where.tokenHash))[0] ?? null, update: async () => ({}), updateMany: async ({ where }: any) => rows(`UPDATE refresh_tokens SET "revokedAt"=now() WHERE "userId"=$1 AND "revokedAt" IS NULL`, where.userId) },
  loginAudit: { create: async ({ data }: any) => logins.push(data) }, auditLog: { create: async ({ data }: any) => audits.push(data) },
};
db.$transaction = (f: any) => f(db);
const pp = require.resolve(B + '/src/config/prisma.ts');
require.cache[pp] = { id: pp, filename: pp, loaded: true, exports: { prisma: db } } as any;

const express = require('express');
const { codeAt, stepNow, matchingStep } = require(B + '/src/utils/totp.util');
const { hashPassword, verifyPassword } = require(B + '/src/utils/password.util');
const { authenticate, forgetUserAccess } = require(B + '/src/middlewares/authenticate');
const security = require(B + '/src/modules/auth/security.service');
let fails = 0;
const ok = (name: string, cond: unknown) => { if (!cond) fails++; console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); };

(async () => {
  // RFC 6238 appendix B, SHA-1, last six digits
  const rfc = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  ok('codes match the published test values', [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']].every(([t, c]) => codeAt(rfc, Math.floor(Number(t) / 30)) === c));
  ok('one step off is accepted, two are not', matchingStep(rfc, codeAt(rfc, 100), 101 * 30000) === 100 && matchingStep(rfc, codeAt(rfc, 100), 102 * 30000 + 1) === null);

  // As in the live database, where the server must supply these itself.
  await rows(`ALTER TABLE refresh_tokens ALTER COLUMN id DROP DEFAULT, ALTER COLUMN "createdAt" DROP DEFAULT`);
  await rows(`DELETE FROM refresh_tokens`); await rows(`DELETE FROM user_security`); await rows(`DELETE FROM security_settings`); await rows(`DELETE FROM users WHERE email LIKE '%@sec.test'`);
  const mk = async (email: string, pw: string) => (await rows(`INSERT INTO users (email, "passwordHash", "fullName") VALUES ($1,$2,'T') RETURNING id`, email, await hashPassword(pw)))[0].id;
  const adminId = await mk('admin@sec.test', 'oldpass1'); const staffId = await mk('staff@sec.test', 'staffpass1');

  const app = express(); app.use(express.json());
  app.use('/api/v1/auth', require(B + '/src/modules/auth/auth.routes').default);
  app.get('/api/v1/products', authenticate, (_q: any, r: any) => r.json({ success: true, data: 'stock' }));
  app.use(require(B + '/src/middlewares/errorHandler').errorHandler);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/v1`;
  const call = async (method: string, path: string, body?: any, token?: string) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); const j: any = await r.json(); return { s: r.status, d: j.data, code: j.error?.code, msg: j.error?.message }; };
  const login = (email: string, password: string, code?: string) => call('POST', '/auth/login', { email, password, code });

  let a = await login('admin@sec.test', 'oldpass1');
  ok('an old short password still signs in while nothing is required', a.s === 200 && a.d.accessToken && a.d.refreshToken);
  let at = a.d.accessToken; const oldRefresh = a.d.refreshToken;
  ok('the ERP works as before', (await call('GET', '/products', undefined, at)).d === 'stock');
  ok('it cannot be required before the admin is set up', (await call('PUT', '/auth/security', { required: true }, at)).s === 400);
  const st = await login('staff@sec.test', 'staffpass1');
  ok('staff cannot see or change the switch', (await call('GET', '/auth/security', undefined, st.d.accessToken)).s === 403 && (await call('PUT', '/auth/security', { required: true }, st.d.accessToken)).s === 403 && (await call('DELETE', `/auth/two-step/${adminId}`, undefined, st.d.accessToken)).s === 403);

  for (const weak of ['Short1!', 'longbutnodigits!', '123456789012!', 'NoSpecial12345', 'nocapitals123!'])
    ok(`refuses the password "${weak}"`, (await call('POST', '/auth/change-password', { currentPassword: 'oldpass1', newPassword: weak }, at)).s === 400);
  ok('wrong current password is refused', (await call('POST', '/auth/change-password', { currentPassword: 'nope', newPassword: 'GoodPassword12!' }, at)).s === 400);
  const ch = await call('POST', '/auth/change-password', { currentPassword: 'oldpass1', newPassword: 'GoodPassword12!' }, at);
  ok('a strong one is saved and this browser stays signed in', ch.s === 200 && ch.d.accessToken && (await call('POST', '/auth/refresh', { refreshToken: ch.d.refreshToken })).s === 200);
  ok('not again within a day', /less than a day/.test((await call('POST', '/auth/change-password', { currentPassword: 'GoodPassword12!', newPassword: 'OtherWord1234!' }, ch.d.accessToken)).msg));
  await rows(`UPDATE user_security SET "passwordChangedAt"=now() - interval '2 days' WHERE "userId"=$1`, adminId);
  ok('nor one used before', /last 10/.test((await call('POST', '/auth/change-password', { currentPassword: 'GoodPassword12!', newPassword: 'GoodPassword12!' }, ch.d.accessToken)).msg));
  ok('nor one with the own name', /name/.test((await call('POST', '/auth/change-password', { currentPassword: 'GoodPassword12!', newPassword: 'Admin-Word-1234!' }, ch.d.accessToken)).msg));
  for (let i = 1; i <= 11; i++) await security.passwordWasSet(adminId, true, await hashPassword(`Earlier-${i}-Word!`));
  const kept = (await rows(`SELECT "oldPasswords" o FROM user_security WHERE "userId"=$1`, adminId))[0].o;
  ok('nine earlier ones and the current are remembered, newest first', kept.length === 9 && await verifyPassword(kept[0], 'Earlier-11-Word!'));
  for (let i = 0; i < 10; i++) await login('admin@sec.test', 'wrong');
  const lk = await login('admin@sec.test', 'GoodPassword12!');
  ok('ten wrong passwords lock the account, even for the right one', lk.s === 429 && lk.code === 'LOGIN_LOCKED');
  await rows(`UPDATE user_security SET "loginLockedUntil"=now() - interval '1 second'`);
  ok('and it opens again after the wait', (await login('admin@sec.test', 'GoodPassword12!')).s === 200);
  ok('other browsers are signed out', (await call('POST', '/auth/refresh', { refreshToken: oldRefresh })).s === 401);
  at = ch.d.accessToken;

  ok('set-up asks for the password', (await call('POST', '/auth/two-step/start', { password: 'wrong' }, at)).s === 400);
  const s1 = await call('POST', '/auth/two-step/start', { password: 'GoodPassword12!' }, at);
  ok('gives a secret for the app', s1.d.secret.length === 32 && s1.d.uri.startsWith('otpauth://totp/iTechArena%20ERP%3Aadmin%40sec.test?secret='));
  ok('the secret is not readable in the database', !JSON.stringify(await rows(`SELECT * FROM user_security`)).includes(s1.d.secret));
  ok('not active until a code is confirmed', (await login('admin@sec.test', 'GoodPassword12!')).s === 200);
  ok('a wrong code does not turn it on', (await call('POST', '/auth/two-step/confirm', { code: '000000' }, at)).s === 400);
  const now = stepNow();
  const c1 = await call('POST', '/auth/two-step/confirm', { code: codeAt(s1.d.secret, now - 1) }, at);
  ok('the right code turns it on with 8 recovery codes', c1.s === 200 && c1.d.recoveryCodes.length === 8 && /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(c1.d.recoveryCodes[0]));
  at = c1.d.accessToken;

  const no = await login('admin@sec.test', 'GoodPassword12!');
  ok('now the password alone is not enough', no.s === 401 && no.code === 'CODE_NEEDED' && !no.d);
  ok('a wrong password never reveals the second step', (await login('admin@sec.test', 'bad', '123456')).code === 'UNAUTHORIZED');
  const good = codeAt(s1.d.secret, now);
  const both = await Promise.all([login('admin@sec.test', 'GoodPassword12!', good), login('admin@sec.test', 'GoodPassword12!', good)]);
  ok('a code works once, even when sent twice at the same moment', both.filter(r => r.s === 200).length === 1);
  ok('a recovery code works, once, typed loosely', (await login('admin@sec.test', 'GoodPassword12!', c1.d.recoveryCodes[0].toLowerCase().replace('-', ' '))).s === 200 && (await login('admin@sec.test', 'GoodPassword12!', c1.d.recoveryCodes[0])).s === 401);
  await rows(`UPDATE user_security SET "failedCodes"=0, "lockedUntil"=NULL`);
  for (let i = 0; i < 5; i++) await login('admin@sec.test', 'GoodPassword12!', '000000');
  const locked = await login('admin@sec.test', 'GoodPassword12!', c1.d.recoveryCodes[1]);
  ok('five wrong codes lock it for a while', locked.s === 429 && locked.code === 'CODE_LOCKED');
  await rows(`UPDATE user_security SET "lockedUntil"=now() - interval '1 second'`);
  ok('and it opens again', (await login('admin@sec.test', 'GoodPassword12!', c1.d.recoveryCodes[1])).s === 200);
  ok('moving to a new phone needs a code too', (await call('POST', '/auth/two-step/start', { password: 'GoodPassword12!' }, at)).s === 400 && (await call('POST', '/auth/two-step/start', { password: 'GoodPassword12!', code: c1.d.recoveryCodes[2] }, at)).s === 200);

  const on = await call('PUT', '/auth/security', { required: true }, at);
  ok('now it can be required of everyone', on.s === 200 && on.d.required && on.d.people.find((p: any) => p.id === staffId).twoStep === false);
  ok('the admin carries on working', (await call('GET', '/products', undefined, at)).s === 200);
  const blocked = await call('GET', '/products', undefined, st.d.accessToken);
  ok('staff who have not set up are held back', blocked.s === 403 && blocked.code === 'SETUP_NEEDED');
  ok('also from the remembered copy', (await call('GET', '/products', undefined, st.d.accessToken)).code === 'SETUP_NEEDED');
  const me = await call('GET', '/auth/me', undefined, st.d.accessToken);
  ok('but can reach the set-up', me.s === 200 && me.d.security.required && !me.d.security.twoStep && !me.d.security.passwordOk);
  const p2 = await call('POST', '/auth/change-password', { currentPassword: 'staffpass1', newPassword: 'ShopFloor-99#x' }, st.d.accessToken);
  ok('a new password alone is not enough', (await call('GET', '/products', undefined, p2.d.accessToken)).code === 'SETUP_NEEDED');
  const s2 = await call('POST', '/auth/two-step/start', { password: 'ShopFloor-99#x' }, p2.d.accessToken);
  const c2 = await call('POST', '/auth/two-step/confirm', { code: codeAt(s2.d.secret, stepNow()) }, p2.d.accessToken);
  ok('after both steps staff work normally', (await call('GET', '/products', undefined, c2.d.accessToken)).s === 200);

  await rows(`UPDATE user_security SET "passwordChangedAt"=now() - interval '366 days' WHERE "userId"=$1`, staffId); forgetUserAccess();
  ok('a password older than a year must be changed', (await call('GET', '/products', undefined, c2.d.accessToken)).code === 'SETUP_NEEDED');
  await security.passwordWasSet(staffId, true); forgetUserAccess();
  await security.passwordWasSet(staffId, false); forgetUserAccess();
  ok('one set by an administrator must be replaced', (await call('GET', '/products', undefined, c2.d.accessToken)).code === 'SETUP_NEEDED');
  ok('admin cannot clear their own that way', (await call('DELETE', `/auth/two-step/${adminId}`, undefined, at)).s === 400);
  ok('admin helps with a lost phone', (await call('DELETE', `/auth/two-step/${staffId}`, undefined, at)).s === 200 && (await login('staff@sec.test', 'ShopFloor-99#x')).s === 200 && (await call('POST', '/auth/refresh', { refreshToken: c2.d.refreshToken })).s === 401);
  const keep = (await rows(`SELECT "totpSecret" t FROM user_security WHERE "userId"=$1`, adminId))[0].t;
  ok('two-step is still asked before the key change', (await login('admin@sec.test', 'GoodPassword12!')).code === 'CODE_NEEDED');
  await rows(`UPDATE user_security SET "totpSecret"='AAAA' || substr("totpSecret", 5) WHERE "userId"=$1`, adminId);
  ok('after a server key change people start over instead of being locked out', (await login('admin@sec.test', 'GoodPassword12!')).s === 200 && !(await security.securityState(adminId)).twoStep);
  await rows(`UPDATE user_security SET "totpSecret"=$2, "mfaEnabledAt"=now() WHERE "userId"=$1`, adminId, keep);
  process.env.MFA_RESET_EMAIL = 'Admin@sec.test'; await security.emergencyReset();
  ok('the emergency way back in works', (await login('admin@sec.test', 'GoodPassword12!')).s === 200);
  ok('audit log has the events and no secrets', audits.some(x => x.newValue.event === 'TWO_STEP_ON') && !JSON.stringify(audits).includes(s1.d.secret) && !JSON.stringify(audits).includes('Password12'));
  ok('failed codes are recorded as failed sign-ins', logins.some(l => l.success === false && l.userId === adminId));
  await rows(`ALTER TABLE security_settings RENAME TO ss_x`); forgetUserAccess();
  ok('a missing table does not stop the ERP', (await call('GET', '/products', undefined, at)).s === 200);
  await rows(`ALTER TABLE ss_x RENAME TO security_settings`);
  await rows(`DELETE FROM refresh_tokens`); await rows(`DELETE FROM user_security`); await rows(`DELETE FROM security_settings`); await rows(`DELETE FROM users WHERE email LIKE '%@sec.test'`);
  srv.close(); await pool.end();
  console.log(fails ? `${fails} FAILED` : 'All passed'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
