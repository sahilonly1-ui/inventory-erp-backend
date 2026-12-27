import { Router, Request, Response } from 'express';
import { prisma } from '../config/prisma';
import authRoutes from '../modules/auth/auth.routes';
import userRoutes from '../modules/users/user.routes';
import roleRoutes from '../modules/roles/role.routes';
import productRoutes from '../modules/products/product.routes';
import auditRoutes from '../modules/audit/audit.routes';
import warehouseRoutes from '../modules/warehouses/warehouse.module';
import vendorRoutes from '../modules/vendors/vendor.routes';
import inventoryRoutes from '../modules/inventory/inventory.routes';
import imeiRoutes from '../modules/imei/imei.routes';
import marketplaceRoutes from '../modules/marketplace/marketplace.routes';
import reportRoutes from '../modules/reports/report.routes';
import importRoutes from '../modules/imports/import.routes';
import priceWatchRoutes from '../modules/pricewatch/pricewatch.routes';
import specsRoutes from '../modules/specs/specs.routes';
import festiveRoutes from '../modules/festive/festive.routes';
import shopifyRoutes from '../modules/shopify/shopify.routes';
import amazonRoutes from '../modules/amazon/amazon.routes';
import { stockMaybeChanged } from '../modules/shopify/sync.service';

const router = Router();

// Any successful change on a route that can move stock asks the Shopify sync to
// re-check within ~15 s. Covers every Stock In / Stock Out / IMEI / import path,
// including ones that don't raise a stock event. Does nothing while the sync is off.
const STOCK_ROUTES = /^\/(inventory|imei|marketplace|products|imports|warehouses)(\/|$)/;
router.use((req, res, next) => {
  if (req.method !== 'GET' && STOCK_ROUTES.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) stockMaybeChanged(); });
  }
  next();
});

router.get('/health', async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', db: 'up', ts: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: 'degraded', db: 'down' });
  }
});

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/roles', roleRoutes);
router.use('/products', productRoutes);
router.use('/audit', auditRoutes);
router.use('/warehouses', warehouseRoutes);
router.use('/vendors', vendorRoutes);
router.use('/inventory', inventoryRoutes);
router.use('/imei', imeiRoutes);
router.use('/marketplace', marketplaceRoutes);
router.use('/reports', reportRoutes);
router.use('/imports', importRoutes);
router.use('/specs', specsRoutes);
router.use('/festive', festiveRoutes); // festival calendar for the ERP's look (public read)
router.use('/price-watch', priceWatchRoutes); // admin-only market price tracker
router.use('/shopify', shopifyRoutes); // admin-only ERP → Shopify stock & price sync
router.use('/amazon', amazonRoutes); // admin-only ERP → Amazon stock sync (manual, locked until AMAZON_ALLOW_LIVE)

export default router;
