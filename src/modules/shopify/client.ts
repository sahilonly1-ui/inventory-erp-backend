/**
 * Shopify Admin API access for the ERP: token storage (encrypted at rest),
 * automatic token refresh, and a GraphQL caller that retries safely.
 */
import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';

export const API_VERSION = '2026-10';
const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);
const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);

const apiKey = () => process.env.SHOPIFY_API_KEY ?? '';
const apiSecret = () => process.env.SHOPIFY_API_SECRET ?? '';

export const isShopDomain = (s: string) => /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(s);

// ── Encryption at rest ─────────────────────────────────────────────────────
// Key comes from SHOPIFY_TOKEN_KEY, or else from the app secret already on
// Render. A token can only be read by this server, never from a DB dump alone.
function key(): Buffer {
  const base = process.env.SHOPIFY_TOKEN_KEY || apiSecret();
  if (base.length < 16) throw new Error('Shopify app secret is not set on the server (SHOPIFY_API_SECRET)');
  return crypto.createHash('sha256').update('erp-shopify-token:' + base).digest();
}
export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
export function unseal(box: string): string {
  const [v, iv, tag, enc] = String(box).split('.');
  if (v !== 'v1' || !iv || !tag || !enc) throw new Error('Stored Shopify token is unreadable — install the app again');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

// ── Token storage ──────────────────────────────────────────────────────────
interface TokenResponse { access_token?: string; scope?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number; error?: string; error_description?: string }

export async function saveToken(shop: string, t: TokenResponse) {
  if (!t.access_token) throw new Error(`Shopify gave no token (${t.error_description || t.error || 'unknown error'})`);
  const now = Date.now();
  await x(`INSERT INTO shopify_auth (shop, "accessToken", "refreshToken", "expiresAt", "refreshExpiresAt", scope, "updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,now())
           ON CONFLICT (shop) DO UPDATE SET "accessToken"=EXCLUDED."accessToken", "refreshToken"=EXCLUDED."refreshToken",
             "expiresAt"=EXCLUDED."expiresAt", "refreshExpiresAt"=EXCLUDED."refreshExpiresAt", scope=EXCLUDED.scope, "updatedAt"=now()`,
    shop, seal(t.access_token), t.refresh_token ? seal(t.refresh_token) : null,
    t.expires_in ? new Date(now + t.expires_in * 1000) : null,
    t.refresh_token_expires_in ? new Date(now + t.refresh_token_expires_in * 1000) : null,
    t.scope ?? '');
}

export async function tokenRequest(shop: string, body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: apiKey(), client_secret: apiSecret(), ...body }),
  });
  const json = await res.json().catch(() => ({})) as TokenResponse;
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${json.error_description || json.error || 'no details'}`);
  return json;
}

/** Stores the app is installed on (one row per store). */
export async function installedShops(): Promise<{ shop: string; scope: string; updatedAt: Date }[]> {
  return q(`SELECT shop, scope, "updatedAt" FROM shopify_auth ORDER BY "updatedAt" DESC`);
}

let refreshing: Promise<string> | null = null;
async function accessToken(shop: string, force = false): Promise<string> {
  const [r] = await q(`SELECT * FROM shopify_auth WHERE shop=$1`, shop);
  if (!r) throw new Error('Shopify app is not installed on this store yet');
  const expires = r.expiresAt ? new Date(r.expiresAt).getTime() : null;
  if (!force && (expires === null || expires - Date.now() > 5 * 60_000)) return unseal(r.accessToken);
  if (!r.refreshToken) {
    if (expires === null) return unseal(r.accessToken);
    throw new Error('Shopify access expired and cannot be renewed — install the app again');
  }
  // One refresh at a time: two parallel refreshes would retire each other's token.
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const t = await tokenRequest(shop, { grant_type: 'refresh_token', refresh_token: unseal(r.refreshToken) });
        await saveToken(shop, t);
        logger.info({ shop }, 'Shopify access token renewed');
        return t.access_token!;
      } finally { refreshing = null; }
    })();
  }
  return refreshing;
}

// ── GraphQL ────────────────────────────────────────────────────────────────
export class ShopifyError extends Error { constructor(msg: string, public retryable = false) { super(msg); } }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Runs one Admin GraphQL operation. Retries only what is safe to retry:
 * throttling, 5xx and network failures. Mutations that change stock carry an
 * idempotency key, so a retry can never apply twice.
 */
// Shopify's query-cost bucket, as last reported. Used to wait exactly as long as
// needed instead of firing a request that will be throttled and retried blind.
let bucket = { available: 1000, max: 1000, restore: 50, at: 0 };
const bucketNow = () => Math.min(bucket.max, bucket.available + ((Date.now() - bucket.at) / 1000) * bucket.restore);

export async function gql<T = any>(shop: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  let lastErr: Error | null = null;
  let forced = false;
  let waitMs = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await sleep(waitMs || Math.min(8000, 600 * 2 ** attempt));
    waitMs = 0;
    // Keep a reserve of ~300 points: if the bucket is lower, wait for it to refill first.
    const need = 300 - bucketNow();
    if (bucket.at && need > 0) await sleep(Math.min(10_000, (need / bucket.restore) * 1000));
    let res: Response;
    try {
      const token = await accessToken(shop, forced);
      res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e: any) { lastErr = e; if (/not installed|install the app/i.test(String(e?.message))) throw e; continue; }
    if (res.status === 401 && !forced) { forced = true; lastErr = new ShopifyError('Shopify rejected the token'); continue; }
    if (res.status === 401 || res.status === 403) throw new ShopifyError(`Shopify refused access (${res.status}) — check the app's permissions`);
    if (res.status === 429 || res.status >= 500) { lastErr = new ShopifyError(`Shopify busy (${res.status})`, true); continue; }
    const json: any = await res.json().catch(() => null);
    if (!json) { lastErr = new ShopifyError('Unreadable reply from Shopify', true); continue; }
    const cost = json.extensions?.cost;
    if (cost?.throttleStatus) {
      const t = cost.throttleStatus;
      bucket = { available: Number(t.currentlyAvailable) || 0, max: Number(t.maximumAvailable) || 1000, restore: Number(t.restoreRate) || 50, at: Date.now() };
    }
    if (json.errors?.length) {
      const msg = json.errors.map((e: any) => e.message).join('; ');
      if (json.errors.some((e: any) => e.extensions?.code === 'THROTTLED')) {
        // Wait exactly until the bucket holds what this query asked for.
        const asked = Number(cost?.requestedQueryCost) || 300;
        waitMs = Math.min(15_000, Math.max(500, ((asked - bucketNow()) / bucket.restore) * 1000 + 200));
        lastErr = new ShopifyError(msg, true); continue;
      }
      throw new ShopifyError(msg);
    }
    return json.data as T;
  }
  throw lastErr ?? new ShopifyError('Shopify request failed');
}
