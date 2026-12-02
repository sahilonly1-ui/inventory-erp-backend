import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors';
import { authenticate } from '../../middlewares/authenticate';
import { WILDCARD } from '../../constants/permissions';
import * as svc from './sync.service';

const router = Router();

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
  ok(res, await svc.link(req.params.productId, variantId, req.user?.id ?? null));
}));
router.patch('/links/:productId', h(async (req, res) => ok(res, await svc.setLinkFlags(req.params.productId, req.body ?? {}))));
router.delete('/links/:productId', h(async (req, res) => ok(res, await svc.unlink(req.params.productId))));
router.post('/links/bulk', h(async (req, res) => ok(res, await svc.linkMany(Array.isArray(req.body?.pairs) ? req.body.pairs.map((p: any) => ({ productId: String(p?.productId ?? ''), variantId: String(p?.variantId ?? '') })) : [], req.user?.id ?? null))));
router.post('/links/confirm-exact', h(async (req, res) => ok(res, await svc.linkAllExact(req.user?.id ?? null))));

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
router.get('/log', h(async (req, res) => ok(res, await svc.runLog(req.query.runId ? String(req.query.runId) : undefined, Math.min(2000, Number(req.query.limit) || 500)))));

router.get('/holds', h(async (_req, res) => ok(res, await svc.listHolds())));
router.post('/holds/:productId/approve', h(async (req, res) => ok(res, await svc.approveHold(req.params.productId))));
router.post('/holds/:productId/reject', h(async (req, res) => ok(res, await svc.rejectHold(req.params.productId))));

export default router;
