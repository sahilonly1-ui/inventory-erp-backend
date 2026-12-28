import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors';
import { authenticate } from '../../middlewares/authenticate';
import { WILDCARD } from '../../constants/permissions';
import * as svc from './listings.service';
import * as amz from './client';
import * as pages from './pages.service';
import * as shipments from './shipments.service';
import { saveSettings } from './store';

const router = Router();

// Admins only: this decides what is sold on Amazon and what is sent there.
const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new UnauthorizedError());
  if (!req.user.permissions.has(WILDCARD)) return next(new ForbiddenError('Admins only'));
  next();
};
router.use(authenticate, adminOnly);

// Service errors carry a message meant for the admin: show them as 400s.
const h = (fn: (req: any) => Promise<unknown>) => asyncHandler(async (req, res) => {
  try { ok(res, await fn(req)); }
  catch (e: any) {
    if (e?.statusCode) throw e;
    throw new BadRequestError(String(e?.message || e));
  }
});
const me = (req: any): string | null => req.user?.id ?? null;

router.get('/status', h(() => svc.status()));
router.put('/settings', h(req => saveSettings(req.body ?? {})));
router.post('/test', h(() => svc.testConnection()));

router.get('/stock', h(() => svc.stock()));
router.post('/listings/import', h(req => svc.importReport(String(req.body?.text ?? ''))));
router.post('/listings/refresh', h(() => svc.refreshListings()));
router.post('/fix-all', h(req => svc.fixAll(me(req), (Array.isArray(req.body?.items) ? req.body.items : []).map((i: any) => ({ productId: String(i?.productId ?? ''), sku: String(i?.sku ?? '') })))));
router.put('/fix/:productId', h(req => svc.fixListing(req.params.productId, String(req.body?.sku ?? ''), me(req))));
router.delete('/fix/:productId', h(req => svc.unfix(req.params.productId)));

router.get('/brands', h(() => svc.brands()));
router.put('/brands', h(req => svc.setBrand(String(req.body?.brand ?? ''), String(req.body?.status ?? ''), req.body?.note ?? null)));
router.post('/brands/check', h(req => pages.checkPages({ brands: Array.isArray(req.body?.brands) ? req.body.brands.map(String) : [], force: true })));

router.get('/find/:productId', h(req => svc.findPages(req.params.productId, { words: req.query.q ? String(req.query.q) : undefined, by: req.query.by === 'ean' || req.query.by === 'name' ? req.query.by : undefined, token: req.query.token ? String(req.query.token) : undefined })));
// Only checks with Amazon unless send is exactly true.
router.get('/permission/:asin', h(async req => { const asin = String(req.params.asin); if (!/^[A-Z0-9]{10}$/.test(asin)) throw new Error('Choose an Amazon page first'); return amz.permission(asin); }));
router.get('/battery/:asin', h(async req => { const asin = String(req.params.asin); if (!/^[A-Z0-9]{10}$/.test(asin)) throw new Error('Choose an Amazon page first'); return amz.pageBattery(asin); }));
router.post('/offer', h(req => svc.offer({ productId: String(req.body?.productId ?? ''), asin: String(req.body?.asin ?? ''), price: Number(req.body?.price), productType: req.body?.productType ?? null, send: req.body?.send === true, belowCost: req.body?.belowCost === true, battery: req.body?.battery ?? null, batteryInfo: req.body?.batteryInfo ?? null }, me(req))));

router.get('/shipments', h(() => shipments.list()));
router.post('/shipments', h(req => shipments.create(req.body ?? {}, me(req))));
router.put('/shipments/:id/warehouse', h(req => shipments.setWarehouse(req.params.id, String(req.body?.warehouse ?? ''))));
router.post('/shipments/:id/plan', h(req => shipments.plan(req.params.id)));
router.post('/shipments/:id/boxes', h(req => shipments.boxes(req.params.id, req.body?.boxes)));
router.post('/shipments/:id/confirm', h(req => shipments.confirm(req.params.id)));
router.post('/shipments/:id/transport', h(req => shipments.transport(req.params.id, req.body?.choice ?? {})));
router.post('/shipments/:id/slots', h(req => shipments.newSlots(req.params.id)));
router.post('/shipments/:id/book', h(req => shipments.book(req.params.id, String(req.body?.shipmentId ?? ''), String(req.body?.slotId ?? ''))));
router.post('/shipments/:id/cancel', h(req => shipments.cancel(req.params.id)));

export default router;
