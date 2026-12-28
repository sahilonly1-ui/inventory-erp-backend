import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors';
import { authenticate } from '../../middlewares/authenticate';
import { WILDCARD } from '../../constants/permissions';
import crypto from 'crypto';
import * as svc from './sync.service';
import { addAsVariant } from './addVariant';
import * as listing from './listing.service';

const router = Router();

// ── Scraper bot: reads the store page for a new listing ─────────────────────
// Same shared secret as the price scraper (PRICE_AGENT_KEY, x-agent-key header).
const botAuth = (req: Request, _res: Response, next: NextFunction) => {
  const key = process.env.PRICE_AGENT_KEY || '';
  const got = String(req.headers['x-agent-key'] ?? '');
  if (key.length < 20) return next(new ForbiddenError('Bot not configured (PRICE_AGENT_KEY)'));
  if (got.length !== key.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(key))) return next(new UnauthorizedError('Bad agent key'));
  next();
};
router.get('/bot/listing-jobs', botAuth, asyncHandler(async (req, res) => ok(res, await listing.botJobs(Number(req.query.limit) || 5))));
router.post('/bot/listing-result/:id', botAuth, asyncHandler(async (req, res) => ok(res, await listing.botResult(req.params.id, req.body ?? {}))));

// Admins only: this changes what customers see and pay on the website.
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new UnauthorizedError());
  if (!req.user.permissions.has(WILDCARD)) return next(new ForbiddenError('Admins only'));
  next();
};
router.use(authenticate, adminOnly);

// Service errors are plain Errors with a message meant for the admin: show them as 400s.
const h = (fn: (req: any, res: Response) => Promise<unknown>) => asyncHandler(async (req, res) => {
  try { await fn(req, res); }
  catch (e: any) {
    if (e?.statusCode || e?.status) throw e;
    throw new BadRequestError(String(e?.message || e));
  }
});

router.get('/status', h(async (_req, res) => ok(res, await svc.status())));
router.put('/settings', h(async (req, res) => ok(res, await svc.saveSettings(req.body ?? {}))));
router.get('/locations', h(async (_req, res) => {
  const s = await svc.getSettings();
  if (!s.shop) throw new Error('Choose the store first');
  ok(res, await svc.locations(s.shop));
}));

router.get('/candidates', h(async (req, res) => ok(res, await svc.candidates({ fresh: req.query.fresh === '1' }))));
router.put('/links/:productId', h(async (req, res) => {
  const variantId = String(req.body?.variantId ?? '');
  ok(res, await svc.link(req.params.productId, variantId, req.user?.id ?? null, req.body?.move === true));
}));
// The whole chain of one product: ERP → website item → Market Prices → price rule store → page → next price.
router.get('/chain/:productId', h(async (req, res) => ok(res, await svc.chain(req.params.productId))));
// Same phone under another ERP product (other EAN): add its stock to the website item.
router.post('/links/:productId/extra', h(async (req, res) => ok(res, await svc.addExtra(req.params.productId, String(req.body?.variantId ?? ''), req.user?.id ?? null))));
router.delete('/links/:productId/extra', h(async (req, res) => ok(res, await svc.removeExtra(req.params.productId))));
// A size / colour the website product doesn't have yet: add it there as a new variant and link it.
router.post('/links/:productId/add-variant', h(async (req, res) => ok(res, await addAsVariant(req.params.productId, String(req.body?.shopifyProductId ?? ''), req.user?.id ?? null))));
router.patch('/links/:productId', h(async (req, res) => ok(res, await svc.setLinkFlags(req.params.productId, req.body ?? {}))));
router.delete('/links/:productId', h(async (req, res) => ok(res, await svc.unlink(req.params.productId))));
router.post('/links/:productId/verify', h(async (req, res) => ok(res, await svc.verifyLink(req.params.productId, req.user?.id ?? null, req.body?.ok !== false))));
router.post('/links/bulk', h(async (req, res) => ok(res, await svc.linkMany(Array.isArray(req.body?.pairs) ? req.body.pairs.map((p: any) => ({ productId: String(p?.productId ?? ''), variantId: String(p?.variantId ?? '') })) : [], req.user?.id ?? null))));
router.post('/links/confirm-exact', h(async (req, res) => ok(res, await svc.linkAllExact(req.user?.id ?? null))));
router.get('/mismatches', h(async (req, res) => ok(res, await svc.mismatches({ fresh: req.query.fresh === '1' }))));
router.post('/mismatches/fix-stock', h(async (req, res) => ok(res, await svc.fixStock(Array.isArray(req.body?.productIds) ? req.body.productIds.map(String) : []))));
router.post('/links/auto', h(async (_req, res) => ok(res, await svc.autoLink(true))));

router.get('/rules', h(async (_req, res) => ok(res, await svc.rules())));
router.put('/rules', h(async (req, res) => {
  const list = Array.isArray(req.body?.rules) ? req.body.rules : [req.body];
  for (const r of list) await svc.setRule(String(r?.brand ?? ''), r?.store ?? null, req.user?.id ?? null);
  ok(res, await svc.rules());
}));

router.post('/run', h(async (req, res) => {
  const dry = req.body?.dry !== false; // a run is a dry run unless explicitly asked otherwise
  ok(res, await svc.run({ dry, stock: req.body?.stock, price: req.body?.price, trigger: dry ? 'manual-dry' : 'manual' }));
}));
router.get('/history', h(async (req, res) => ok(res, await svc.history({ kind: req.query.kind as string, status: req.query.status as string, who: req.query.who as string, q: req.query.q as string,
  from: req.query.from as string, to: req.query.to as string, before: req.query.before as string, beforeId: req.query.beforeId as string, limit: Number(req.query.limit) || 200 }))));
router.get('/log', h(async (req, res) => ok(res, await svc.runLog(req.query.runId ? String(req.query.runId) : undefined, Math.min(2000, Number(req.query.limit) || 500)))));

router.post('/listings', h(async (req, res) => ok(res, await listing.requestListings(Array.isArray(req.body?.productIds) ? req.body.productIds.map(String) : [], req.user?.id ?? null))));
router.get('/listings', h(async (_req, res) => ok(res, await listing.listJobs())));
router.post('/listings/:id/retry', h(async (req, res) => ok(res, await listing.retryJob(req.params.id))));
router.post('/listings/:id/approve', h(async (req, res) => ok(res, await listing.approveJob(req.params.id, Array.isArray(req.body?.codes) ? req.body.codes.map(String) : [], req.user?.id ?? null))));
router.delete('/listings/:id', h(async (req, res) => ok(res, await listing.cancelJob(req.params.id))));

const priced = (v: any) => (Array.isArray(v) ? v : []).slice(0, 500).map((p: any) => ({ productId: String(p?.productId ?? ''), price: Number(p?.price) })).filter(p => p.productId);
router.get('/below-cost', h(async (_req, res) => ok(res, await svc.belowCost())));
router.post('/below-cost/keep', h(async (req, res) => ok(res, await svc.belowCostKeep(priced(req.body?.items), req.user?.id ?? null))));
router.post('/below-cost/set', h(async (req, res) => ok(res, await svc.belowCostSet(priced(req.body?.items)))));
router.get('/holds', h(async (_req, res) => ok(res, await svc.listHolds())));
router.post('/holds/refresh', h(async (_req, res) => ok(res, await svc.refreshHolds())));
router.post('/holds/bulk', h(async (req, res) => {
  const action = req.body?.action === 'approve' ? 'approve' : req.body?.action === 'reject' ? 'reject' : null;
  if (!action) throw new Error('action must be approve or reject');
  ok(res, await svc.holdsBulk(Array.isArray(req.body?.productIds) ? req.body.productIds.map(String) : [], action));
}));
router.post('/holds/:productId/approve', h(async (req, res) => ok(res, await svc.approveHold(req.params.productId))));
router.post('/holds/:productId/reject', h(async (req, res) => ok(res, await svc.rejectHold(req.params.productId))));

export default router;
