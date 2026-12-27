import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors';
import { authenticate } from '../../middlewares/authenticate';
import { WILDCARD } from '../../constants/permissions';
import * as svc from './sync.service';

const router = Router();

// Admins only: this decides what customers can buy on Amazon.
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new UnauthorizedError());
  if (!req.user.permissions.has(WILDCARD)) return next(new ForbiddenError('Admins only'));
  next();
};
router.use(authenticate, adminOnly);

// Service errors carry a message meant for the admin: show them as 400s.
const h = (fn: (req: any, res: Response) => Promise<unknown>) => asyncHandler(async (req, res) => {
  try { await fn(req, res); }
  catch (e: any) {
    if (e?.statusCode) throw e;
    throw new BadRequestError(String(e?.message || e));
  }
});
const me = (req: any): string | null => req.user?.id ?? null;

router.get('/status', h(async (_req, res) => ok(res, await svc.status())));
router.put('/settings', h(async (req, res) => ok(res, await svc.saveSettings(req.body ?? {}))));
router.post('/test', h(async (_req, res) => ok(res, await svc.testConnection())));

router.get('/candidates', h(async (req, res) => ok(res, await svc.candidates(req.query.fresh === '1'))));
router.post('/links/exact', h(async (req, res) => ok(res, await svc.linkExact(me(req)))));
router.put('/links/:productId', h(async (req, res) => ok(res, await svc.link(req.params.productId, String(req.body?.sku ?? ''), me(req)))));
router.patch('/links/:productId', h(async (req, res) => ok(res, await svc.setSyncStock(req.params.productId, req.body?.syncStock === true))));
router.delete('/links/:productId', h(async (req, res) => ok(res, await svc.unlink(req.params.productId))));

router.get('/not-listed', h(async (_req, res) => ok(res, await svc.notListed())));
router.post('/not-listed/check', h(async (req, res) => ok(res, await svc.checkCatalogue(Array.isArray(req.body?.productIds) ? req.body.productIds.map(String) : []))));

// A run is a dry run unless explicitly asked otherwise.
router.post('/run', h(async (req, res) => ok(res, await svc.run({ dry: req.body?.dry !== false, check: req.body?.check === true, confirmZeros: req.body?.confirmZeros === true, userId: me(req) }))));
router.get('/history', h(async (req, res) => ok(res, await svc.history(Number(req.query.limit)))));

export default router;
