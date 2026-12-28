/**
 * Two-step sign-in, password age, and whether both are required of everyone.
 *
 * Requiring is a switch an administrator turns on from the Users page once they have
 * set up their own sign-in, so releasing this locks nobody out. While it is on, a
 * person who has not set up yet can sign in but reach nothing except the set-up
 * screen (enforced in middlewares/authenticate).
 *
 * If every administrator loses both phone and recovery codes: set MFA_RESET_EMAIL on
 * Render to the administrator's e-mail and restart. Their two-step sign-in is cleared
 * at start-up, then remove the variable again.
 */
import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { AppError, BadRequestError, UnauthorizedError } from '../../common/errors';
import { REFRESH_TOKEN_TTL_DAYS } from '../../config/session';
import { verifyPassword } from '../../utils/password.util';
import { signAccessToken } from '../../utils/jwt.util';
import { generateOpaqueToken, hashToken } from '../../utils/token.util';
import { matchingStep, newSecret } from '../../utils/totp.util';
import { logger } from '../../config/logger';
import { PASSWORD_MAX_AGE_DAYS } from './password.policy';
import { TokenPair } from './auth.dto';

const q = (sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe(sql, ...p) as Promise<any[]>;
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
const MAX_WRONG = 5;
const LOCK_MIN = 15;
const MAX_WRONG_PASSWORDS = 10;
const REMEMBER = 10;

// The secret must be readable again to check a code, so it is encrypted, not hashed.
const key = () => crypto.createHash('sha256').update('erp-two-step:' + env.JWT_REFRESH_SECRET).digest();
const seal = (text: string) => {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
const open = (sealed: string | null): string | null => {
  if (!sealed) return null;
  try {
    const b = Buffer.from(sealed, 'base64'); const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }   // the server key was changed
};

const row = async (userId: string) => (await q(`SELECT * FROM user_security WHERE "userId"=$1`, userId))[0] ?? null;
const ensure = (userId: string) => x(`INSERT INTO user_security ("userId") VALUES ($1) ON CONFLICT DO NOTHING`, userId);
const fresh = (at: Date | string | null | undefined) => !!at && Date.now() - new Date(at).getTime() < PASSWORD_MAX_AGE_DAYS * 86_400_000;
const isRequired = async () => (await q(`SELECT value FROM security_settings WHERE key='required'`))[0]?.value === true;

export interface SecurityState { required: boolean; twoStep: boolean; passwordOk: boolean }
export async function securityState(userId: string): Promise<SecurityState> {
  let required = false, r: any = null;
  try { [required, r] = await Promise.all([isRequired(), row(userId)]); }
  catch (e: any) {
    // Tables not created yet, so nothing can have been required: don't stop the whole ERP for it.
    if (!/does not exist/i.test(String(e?.message))) throw e;
  }
  return { required, twoStep: !!r?.mfaEnabledAt, passwordOk: fresh(r?.passwordChangedAt) };
}
export const setupPending = (s: SecurityState) => s.required && !(s.twoStep && s.passwordOk);

/** Ends every session of a person and, when asked, starts a new one for the browser in use. */
export const endSessions = (userId: string) => x(`UPDATE refresh_tokens SET "revokedAt"=now(), "replacedByHash"=NULL WHERE "userId"=$1 AND "revokedAt" IS NULL`, userId);
export async function newSession(user: { id: string; email: string }): Promise<TokenPair> {
  // The live table has no default for id: Prisma's client used to fill it in.
  const { token, tokenHash } = generateOpaqueToken();
  await x(`INSERT INTO refresh_tokens (id, "userId", "tokenHash", "expiresAt", "createdAt") VALUES ($1, $2, $3, now() + make_interval(days => $4::int), now())`, crypto.randomUUID(), user.id, tokenHash, REFRESH_TOKEN_TTL_DAYS);
  return { accessToken: signAccessToken({ sub: user.id, email: user.email }), refreshToken: token };
}

const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Throws unless the code is right. Each app code and each recovery code works once. */
async function useCode(userId: string, r: any, code: string): Promise<void> {
  if (r.lockedUntil && new Date(r.lockedUntil) > new Date()) throw new AppError(`Too many wrong codes. Try again after ${LOCK_MIN} minutes.`, 429, 'CODE_LOCKED');
  const digits = code.replace(/\s/g, '');
  const secret = open(r.totpSecret);
  const step = secret ? matchingStep(secret, digits) : null;
  let ok = false;
  if (step !== null) ok = (await q(`UPDATE user_security SET "lastStep"=$2::bigint WHERE "userId"=$1 AND "lastStep" < $2::bigint RETURNING "userId"`, userId, step)).length === 1;
  else if (clean(code).length === 10) {
    const h = hashToken(clean(code));
    ok = (await q(`UPDATE user_security SET "recoveryCodes"="recoveryCodes" - $2::text WHERE "userId"=$1 AND "recoveryCodes" ? $2::text RETURNING "userId"`, userId, h)).length === 1;
  }
  if (ok) { await x(`UPDATE user_security SET "failedCodes"=0, "lockedUntil"=NULL WHERE "userId"=$1`, userId); return; }
  await x(`UPDATE user_security SET
             "lockedUntil"=CASE WHEN "failedCodes"+1 >= $2::int THEN now() + make_interval(mins => $3::int) ELSE "lockedUntil" END,
             "failedCodes"=CASE WHEN "failedCodes"+1 >= $2::int THEN 0 ELSE "failedCodes"+1 END
           WHERE "userId"=$1`, userId, MAX_WRONG, LOCK_MIN);
  throw new AppError(step !== null ? 'That code was already used. Wait for the next one.' : 'Wrong code. Check the newest code in your authenticator app.', 401, 'CODE_WRONG');
}

/** Second step of signing in, after the password was right. */
export async function secondStep(userId: string, code?: string): Promise<void> {
  const r = await row(userId);
  if (!r?.mfaEnabledAt) return;
  // JWT_REFRESH_SECRET was changed on the server (only its owner can do that), so no app code can be
  // checked any more. Start over with two-step sign-in instead of locking everyone out.
  if (open(r.totpSecret) === null) { await clearTwoStep(userId); logger.warn({ userId }, 'Two-step sign-in cleared: the server key was changed'); return; }
  if (!code?.trim()) throw new AppError('Enter the 6-digit code from your authenticator app', 401, 'CODE_NEEDED');
  await useCode(userId, r, code);
}

async function checkPassword(userId: string, password: string) {
  const u = (await q(`SELECT id, email, "passwordHash" FROM users WHERE id=$1 AND "isDeleted"=false AND "isActive"=true`, userId))[0];
  if (!u) throw new UnauthorizedError();
  if (!(await verifyPassword(u.passwordHash, password))) throw new BadRequestError('Password is incorrect');
  return u as { id: string; email: string };
}

/** New secret for an authenticator app. With one set up already, its code (or a recovery code) is needed too. */
export async function startTwoStep(userId: string, password: string, code?: string) {
  const u = await checkPassword(userId, password);
  await ensure(userId);
  const r = await row(userId);
  if (r.mfaEnabledAt) {
    if (!code?.trim()) throw new BadRequestError('Enter a code from the app you use now, or a recovery code');
    await useCode(userId, r, code).catch(e => { throw new BadRequestError(e.message); });
  }
  const secret = newSecret();
  await x(`UPDATE user_security SET "pendingSecret"=$2 WHERE "userId"=$1`, userId, seal(secret));
  const issuer = 'iTechArena ERP';
  return { secret, uri: `otpauth://totp/${encodeURIComponent(`${issuer}:${u.email}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}` };
}

export async function confirmTwoStep(user: { id: string; email: string }, code: string) {
  const r = await row(user.id);
  const secret = open(r?.pendingSecret ?? null);
  if (!secret) throw new BadRequestError('Start again: show a new QR code first');
  const step = matchingStep(secret, code.replace(/\s/g, ''));
  if (step === null) throw new BadRequestError('Wrong code. Check the newest code in your authenticator app, and that the phone sets its time automatically.');
  const codes = Array.from({ length: 8 }, () => clean(newSecret()).slice(0, 10));
  await x(`UPDATE user_security SET "totpSecret"="pendingSecret", "pendingSecret"=NULL, "mfaEnabledAt"=now(), "lastStep"=$2::bigint, "recoveryCodes"=$3::jsonb, "failedCodes"=0, "lockedUntil"=NULL WHERE "userId"=$1`,
    user.id, step, JSON.stringify(codes.map(hashToken)));
  await endSessions(user.id);
  return { recoveryCodes: codes.map(c => `${c.slice(0, 5)}-${c.slice(5)}`), ...(await newSession(user)) };
}

/** Ten wrong passwords in a row lock the account for a while. The same answer whether or not the password is right. */
export async function loginLocked(userId: string) {
  const r = await row(userId);
  if (r?.loginLockedUntil && new Date(r.loginLockedUntil) > new Date()) throw new AppError(`Too many wrong passwords. Try again after ${LOCK_MIN} minutes.`, 429, 'LOGIN_LOCKED');
}
export async function countLogin(userId: string, right: boolean) {
  await ensure(userId);
  if (right) { await x(`UPDATE user_security SET "failedLogins"=0, "loginLockedUntil"=NULL WHERE "userId"=$1 AND ("failedLogins">0 OR "loginLockedUntil" IS NOT NULL)`, userId); return; }
  await x(`UPDATE user_security SET
             "loginLockedUntil"=CASE WHEN "failedLogins"+1 >= $2::int THEN now() + make_interval(mins => $3::int) ELSE "loginLockedUntil" END,
             "failedLogins"=CASE WHEN "failedLogins"+1 >= $2::int THEN 0 ELSE "failedLogins"+1 END
           WHERE "userId"=$1`, userId, MAX_WRONG_PASSWORDS, LOCK_MIN);
}

/** What the wording rule cannot see: the person's own name, and passwords used before. */
export async function checkNewPassword(userId: string, next: string, byOwner: boolean) {
  const u = (await q(`SELECT email, "fullName", "passwordHash" FROM users WHERE id=$1`, userId))[0];
  if (!u) throw new BadRequestError('User not found');
  const parts = [...String(u.fullName).split(/[^A-Za-z]+/), String(u.email).split('@')[0]].map(p => p.toLowerCase()).filter(p => p.length >= 3);
  if (parts.some(p => next.toLowerCase().includes(p))) throw new BadRequestError('The password must not contain the name or e-mail name');
  await ensure(userId);
  const r = await row(userId);
  if (byOwner && r.passwordChangedAt && Date.now() - new Date(r.passwordChangedAt).getTime() < 86_400_000) throw new BadRequestError('The password was changed less than a day ago. In an emergency an administrator can reset it.');
  for (const h of [u.passwordHash, ...r.oldPasswords]) if (await verifyPassword(h, next)) throw new BadRequestError(`Choose a password that is not one of the last ${REMEMBER}`);
  return u.passwordHash as string;   // the one being replaced, for passwordWasSet
}

/** Called after every password change. A password someone else set must be replaced by its owner. */
export async function passwordWasSet(userId: string, byOwner: boolean, replaced?: string) {
  await ensure(userId);
  await x(`UPDATE user_security SET "passwordChangedAt"=CASE WHEN $2::boolean THEN now() ELSE NULL END, "failedLogins"=0, "loginLockedUntil"=NULL WHERE "userId"=$1`, userId, byOwner);
  if (replaced) await x(`UPDATE user_security SET "oldPasswords"=(SELECT COALESCE(jsonb_agg(v ORDER BY n), '[]') FROM (SELECT v, n FROM jsonb_array_elements(jsonb_build_array($2::text) || "oldPasswords") WITH ORDINALITY t(v, n) LIMIT $3::int) k) WHERE "userId"=$1`, userId, replaced, REMEMBER - 1);
}

export async function clearTwoStep(userId: string) {
  await x(`UPDATE user_security SET "totpSecret"=NULL, "pendingSecret"=NULL, "mfaEnabledAt"=NULL, "recoveryCodes"='[]', "failedCodes"=0, "lockedUntil"=NULL WHERE "userId"=$1`, userId);
  await endSessions(userId);
}

export async function overview() {
  const [required, people] = await Promise.all([isRequired(), q(
    `SELECT u.id, s."mfaEnabledAt", s."passwordChangedAt" FROM users u LEFT JOIN user_security s ON s."userId"=u.id WHERE u."isDeleted"=false`)]);
  return { required, people: people.map(p => ({ id: p.id, twoStep: !!p.mfaEnabledAt, passwordOk: fresh(p.passwordChangedAt) })) };
}

export async function setRequired(actorId: string, on: boolean) {
  if (on) {
    const me = await securityState(actorId);
    if (!me.twoStep || !me.passwordOk) throw new BadRequestError('First set up two-step sign-in and a new password for yourself');
  }
  await x(`INSERT INTO security_settings (key, value) VALUES ('required', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, "updatedAt"=now()`, JSON.stringify(on));
}

/** Way back in for a locked-out administrator, see the top of this file. */
export async function emergencyReset() {
  const email = (process.env.MFA_RESET_EMAIL ?? '').trim().toLowerCase();
  if (!email) return;
  const u = (await q(`SELECT id FROM users WHERE lower(email)=$1 AND "isDeleted"=false`, email))[0];
  if (u) await clearTwoStep(u.id);
  logger.warn({ found: !!u }, 'MFA_RESET_EMAIL is set: two-step sign-in was cleared for that person. Remove the variable now.');
}
