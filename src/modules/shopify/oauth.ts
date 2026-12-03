/**
 * Shopify app install (OAuth). Mounted at the site root because the Dev Dashboard
 * app's redirect URL is https://inventory-erp-backend-iplr.onrender.com/auth/callback.
 *
 * The access token is never logged or shown — it is stored encrypted in
 * shopify_auth and used only by the sync on this server.
 */
import { Router } from 'express';
import crypto from 'crypto';
import { logger } from '../../config/logger';
import { isShopDomain, saveToken, tokenRequest } from './client';

export const SHOPIFY_SCOPES = [
  'read_products', 'write_products', 'write_content',
  'read_inventory', 'write_inventory', 'read_locations',
  'read_orders', 'read_publications', 'write_publications',
  'write_files', // optional: copies Showcase pictures into Shopify Files
  'read_metaobjects', 'write_metaobjects', // optional: fills Shopify category fields (Colour, OS, Network…) of new listings
].join(',');
/** Scopes that only improve new listings; the sync works without them. */
export const OPTIONAL_SCOPES = ['write_files', 'read_metaobjects', 'write_metaobjects'];
/** Scopes the sync cannot work without. */
export const REQUIRED_SCOPES = SHOPIFY_SCOPES.split(',').filter(s => !OPTIONAL_SCOPES.includes(s));
const REDIRECT_URI = process.env.SHOPIFY_REDIRECT_URI || 'https://inventory-erp-backend-iplr.onrender.com/auth/callback';
const secret = () => process.env.SHOPIFY_API_SECRET ?? '';

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;line-height:1.5"><h2>${title}</h2>${body}</body>`;

// state = time.nonce.signature — proves the callback belongs to an install this server started (blocks CSRF).
function makeState() {
  const v = `${Date.now()}.${crypto.randomBytes(12).toString('hex')}`;
  return `${v}.${crypto.createHmac('sha256', secret()).update('state:' + v).digest('hex')}`;
}
function stateOk(state: string) {
  const [t, n, sig] = String(state || '').split('.');
  if (!t || !n || !sig) return false;
  const want = crypto.createHmac('sha256', secret()).update(`state:${t}.${n}`).digest('hex');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return false;
  return Date.now() - Number(t) < 15 * 60_000;
}
function hmacOk(query: Record<string, unknown>) {
  const given = String(query.hmac ?? '');
  const msg = Object.entries(query).filter(([k]) => k !== 'hmac' && k !== 'signature')
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : v}`).join('&');
  const want = crypto.createHmac('sha256', secret()).update(msg).digest('hex');
  return given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

export const oauthRouter = Router();

oauthRouter.get('/auth', (req, res) => {
  const shop = String(req.query.shop ?? '').trim().toLowerCase();
  if (!isShopDomain(shop)) return res.status(400).send(page('Wrong store address', '<p>Use the form <b>your-store.myshopify.com</b>.</p>'));
  if (!process.env.SHOPIFY_API_KEY || secret().length < 16) return res.status(500).send(page('Server not set up', '<p>SHOPIFY_API_KEY / SHOPIFY_API_SECRET are missing on Render.</p>'));
  const url = `https://${shop}/admin/oauth/authorize?client_id=${encodeURIComponent(process.env.SHOPIFY_API_KEY)}`
    + `&scope=${encodeURIComponent(SHOPIFY_SCOPES)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&state=${encodeURIComponent(makeState())}`;
  return res.redirect(url);
});

oauthRouter.get('/auth/callback', async (req, res) => {
  const shop = String(req.query.shop ?? '').trim().toLowerCase();
  const code = String(req.query.code ?? '');
  if (!isShopDomain(shop) || !code) return res.status(400).send(page('Install failed', '<p>Shopify sent an incomplete reply. Start the install again.</p>'));
  if (!hmacOk(req.query as Record<string, unknown>)) return res.status(403).send(page('Install refused', '<p>The reply could not be verified as coming from Shopify.</p>'));
  // Installs started from the Shopify admin arrive without our state, so state is
  // checked only when present. The HMAC above already proves Shopify sent it.
  if (req.query.state && !stateOk(String(req.query.state))) return res.status(403).send(page('Install expired', '<p>Start the install again from the ERP.</p>'));
  try {
    // expiring=1: a 1-hour token plus a refresh token, which the server renews on its own.
    const t = await tokenRequest(shop, { code, expiring: '1' });
    await saveToken(shop, t);
    logger.info({ shop, scope: t.scope }, 'Shopify app installed (token stored encrypted)');
    return res.send(page('✅ Connected to Shopify', `<p>Store: <b>${esc(shop)}</b></p><p>Permissions: ${esc(t.scope ?? '')}</p><p>Go back to the ERP → <b>Shopify Sync</b>. You can close this tab.</p>`));
  } catch (e: any) {
    logger.error({ shop, err: e?.message }, 'Shopify install failed');
    return res.status(502).send(page('Install failed', `<p>${esc(String(e?.message || e))}</p>`));
  }
});

oauthRouter.get('/', (req, res) => {
  const shop = String(req.query.shop ?? '');
  res.send(page('iTechArena ERP ↔ Shopify', `<p>App is installed for <b>${esc(shop || 'your store')}</b>. Manage the sync from the ERP → Shopify Sync.</p>`));
});
