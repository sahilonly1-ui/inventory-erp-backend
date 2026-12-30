import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { ForbiddenError, UnauthorizedError, BadRequestError } from '../../common/errors';
import { authenticate } from '../../middlewares/authenticate';
import { WILDCARD } from '../../constants/permissions';
import { STORE_KEYS, StoreKey } from './stores';
import * as svc from './pricewatch.service';
import * as bank from './amazonOffers';

const router = Router();
// An admin's change here shows on the next Market Prices load at once; scraper results (which arrive
// every few seconds while a check runs) show within the list's 15-second refresh.
router.use((req, res, next) => { if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.path.startsWith('/bot/')) res.on('finish', () => svc.forgetList()); next(); });

// ── Scraper bot (GitHub Actions / showroom PC) ─────────────────────────────
// Authenticated by a shared secret instead of a user login: the PRICE_AGENT_KEY
// env var on Render, sent as the x-agent-key header. It can only read the job
// list, post price results and look up Amazon prices — nothing else in the ERP.
const botAuth = (req: Request, _res: Response, next: NextFunction) => {
  const key = process.env.PRICE_AGENT_KEY || '';
  const got = String(req.headers['x-agent-key'] ?? '');
  if (key.length < 20) return next(new ForbiddenError('Price bot not configured (PRICE_AGENT_KEY)'));
  if (got.length !== key.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(key))) return next(new UnauthorizedError('Bad agent key'));
  next();
};
// Self-update for the showroom PC scraper: it asks for the current version of its
// files (served from this deploy's scraper folder) and replaces itself when they change.
const SCRAPER_FILES = ['index.mjs', 'lib.mjs', 'package.json'];
const scraperDir = () => require('path').join(process.cwd(), 'scraper');
router.get('/bot/scraper-version', botAuth, asyncHandler(async (_req, res) => {
  const fs = require('fs');
  const h = crypto.createHash('sha256');
  for (const f of SCRAPER_FILES) { try { h.update(f + '\0' + fs.readFileSync(require('path').join(scraperDir(), f))); } catch { /* missing */ } }
  ok(res, { version: h.digest('hex').slice(0, 16), files: SCRAPER_FILES });
}));
router.get('/bot/scraper-file/:name', botAuth, asyncHandler(async (req, res) => {
  const name = String(req.params.name);
  if (!SCRAPER_FILES.includes(name)) throw new BadRequestError('Unknown file');
  const fs = require('fs');
  ok(res, { name, content: fs.readFileSync(require('path').join(scraperDir(), name), 'utf8') });
}));

// The showroom PC says "still here" while it is busy with long work (e.g. reading
// website listings) so the ERP does not show it as offline in the meantime.
router.post('/bot/ping', botAuth, asyncHandler(async (req, res) => {
  if (req.query.worker === 'local') svc.markLocalWorker();
  ok(res, { ok: true });
}));
router.get('/bot/jobs', botAuth, asyncHandler(async (req, res) => {
  if (req.query.worker === 'local') svc.markLocalWorker();
  ok(res, await svc.agentJobs({ limit: Number(req.query.limit) || 100, maxLimit: 300, requestedOnly: req.query.queued === '1' }));
}));
router.post('/bot/results/:itemId', botAuth, asyncHandler(async (req, res) => {
  if (req.query.worker === 'local') svc.markLocalWorker();
  ok(res, await svc.agentSubmit(req.params.itemId, req.body?.results, req.query.worker === 'local' ? 'showroom-pc' : 'scraper'));
  // a fresh price for something waiting on Price approvals: check it again (in the background)
  import('../shopify/sync.service').then(m => m.recheckItem(req.params.itemId)).catch(() => {});
}));

// Bank offers on Amazon, read from the banks' own websites (scraper/banks.mjs).
router.post('/bot/bank-offers', botAuth, asyncHandler(async (req, res) => { const r = await bank.ingest(req.body?.sources); svc.forgetList(); ok(res, r); }));

// Price sheets for products that are not in the ERP: Amazon's own search and prices, read-only,
// through Amazon's API (its website is never read). Nothing is saved and nothing changes on Amazon.
router.post('/bot/amazon/search', botAuth, asyncHandler(async (req, res) => {
  const keywords = String(req.body?.keywords ?? '').trim().slice(0, 200);
  if (!keywords) throw new BadRequestError('keywords missing');
  const amz = await import('../amazon/client');
  const r = await amz.cataloguePage({ keywords, brand: req.body?.brand ? String(req.body.brand).slice(0, 80) : undefined, token: req.body?.token ? String(req.body.token) : undefined });
  ok(res, { items: r.items.map(({ asin, name, brand, eans, modelNo }) => ({ asin, name, brand, eans, modelNo })), next: r.next });
}));
router.post('/bot/amazon/prices', botAuth, asyncHandler(async (req, res) => {
  const asins = [...new Set((Array.isArray(req.body?.asins) ? req.body.asins : []).map(String))].filter((a): a is string => /^[A-Z0-9]{10}$/.test(a as string)).slice(0, 20);
  if (!asins.length) throw new BadRequestError('asins missing');
  const amz = await import('../amazon/client');
  ok(res, Object.fromEntries(await amz.marketPrices(asins)));
}));

// Signed-in administrators only (the wildcard permission). Market pricing is
// commercial information — staff roles never see it, whatever else they hold.
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new UnauthorizedError());
  if (!req.user.permissions.has(WILDCARD)) return next(new ForbiddenError('Admins only'));
  next();
};
router.use(authenticate, adminOnly);

const storeParam = (s: string): StoreKey => {
  if (!STORE_KEYS.includes(s as StoreKey)) throw new BadRequestError('Unknown store');
  return s as StoreKey;
};

router.get('/items', asyncHandler(async (req, res) => { const [list, status] = await Promise.all([svc.listFor(req.query.since ? String(req.query.since) : null), svc.status()]); ok(res, { ...list, status, builtAt: new Date(svc.listBuiltAt()).toISOString() }); }));
router.post('/items', asyncHandler(async (req, res) => ok(res, await svc.addItem(req.body ?? {}), 201)));
router.patch('/items/:id', asyncHandler(async (req, res) => { await svc.updateItem(req.params.id, req.body ?? {}); ok(res, { ok: true }); }));
router.delete('/items/:id', asyncHandler(async (req, res) => { await svc.removeItem(req.params.id); ok(res, { ok: true }); }));
router.put('/items/:id/our-price', asyncHandler(async (req: any, res) => {
  const v = req.body?.price;
  const price = v === null || v === '' || v === undefined ? null : Number(v);
  if (price !== null && !(price > 0 && price < 10_000_000)) throw new BadRequestError('Enter a price above 0');
  ok(res, await svc.setOurPrice(req.params.id, price, req.user?.id ?? null));
}));
router.post('/items/:id/request', asyncHandler(async (req, res) => { await svc.requestRefresh(req.params.id, !!req.body?.rediscover); ok(res, { ok: true }); }));
router.get('/drops', asyncHandler(async (req, res) => ok(res, await svc.priceDrops(Number(req.query.days) || 1))));
router.get('/items/:id/history', asyncHandler(async (req, res) => ok(res, await svc.history(req.params.id, Number(req.query.days) || 30))));
router.put('/items/:id/links/:store', asyncHandler(async (req, res) => {
  await svc.setLink(req.params.id, storeParam(req.params.store), req.body?.url || null, !!req.body?.notListed);
  ok(res, { ok: true });
}));
router.delete('/items/:id/links/:store', asyncHandler(async (req, res) => ok(res, await svc.removeLink(req.params.id, storeParam(req.params.store)))));
router.post('/sync', asyncHandler(async (_req, res) => ok(res, await svc.syncFromInventory())));
router.get('/settings', asyncHandler(async (_req, res) => ok(res, { ...(await svc.getSettings()), options: await svc.settingsOptions() })));
router.get('/run-status', asyncHandler(async (_req, res) => ok(res, await svc.runStatus())));
router.put('/settings', asyncHandler(async (req, res) => {
  const { options, ...body } = req.body ?? {};
  const saved = await svc.saveSettings(body);
  await svc.syncFromInventory();
  ok(res, saved);
}));

// Bank offers on Amazon: read from bank websites or pasted by the admin, worked out on every Amazon price until their last day.
router.get('/amazon-offers', asyncHandler(async (_req, res) => ok(res, { today: bank.today(), offers: await bank.list(), run: await bank.lastRun(), trust: await bank.trusts(), sites: await bank.sites(), api: await (await import('../amazon/store')).getMeta('pricesInfo').catch(() => null) })));
router.post('/amazon-offers/sites', asyncHandler(async (req, res) => ok(res, await bank.setSites(!!req.body?.on))));
router.post('/amazon-offers/check', asyncHandler(async (_req, res) => ok(res, { started: await svc.dispatchWorkflow('bank-offers.yml') })));
router.post('/amazon-offers/trust', asyncHandler(async (req, res) => ok(res, await bank.trust(!!req.body?.on))));
router.post('/amazon-offers/:id/answer', asyncHandler(async (req, res) => ok(res, await bank.answer(req.params.id, !!req.body?.use))));
router.post('/amazon-offers/read', asyncHandler(async (req, res) => ok(res, await bank.read(req.body?.text))));
router.post('/amazon-offers', asyncHandler(async (req: any, res) => ok(res, await bank.save(req.body, req.user?.id ?? null), 201)));
router.put('/amazon-offers/:id', asyncHandler(async (req: any, res) => ok(res, await bank.save(req.body, req.user?.id ?? null, req.params.id))));
router.delete('/amazon-offers/:id', asyncHandler(async (req, res) => ok(res, await bank.remove(req.params.id))));

// Browser-agent endpoints (used by the /market-prices/agent page).
router.post('/agent/request', asyncHandler(async (req, res) => ok(res, await svc.requestMany(req.body?.ids, req.body?.replace !== false))));
router.get('/agent/jobs', asyncHandler(async (req, res) =>
  ok(res, await svc.agentJobs({
    itemId: req.query.item ? String(req.query.item) : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
    requestedOnly: req.query.queued === '1',
  }))));
router.post('/agent/results/:itemId', asyncHandler(async (req, res) =>
  ok(res, await svc.agentSubmit(req.params.itemId, req.body?.results))));

export default router;
