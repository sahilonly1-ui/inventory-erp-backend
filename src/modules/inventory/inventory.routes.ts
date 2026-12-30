import { z } from 'zod';
import { prisma, inOneTransaction } from '../../config/prisma';
import { imeiService } from '../imei/imei.service';
import { receiveImeiSchema, dispatchImeiSchema, returnImeiSchema } from '../imei/imei.validator';
import { WILDCARD } from '../../constants/permissions';
import { BadRequestError, NotFoundError } from '../../common/errors';
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { ok } from '../../common/apiResponse';
import { inventoryService, applyLedgerMovementTx } from './inventory.service';
import { assertConsistentTx } from './reconciliation.service';
import { eventsForTxns } from '../imei/imei.events';
import { writeAudit } from '../../common/audit.service';
import { TransactionType } from '@prisma/client';
import { inventoryController } from './inventory.controller';
import { authenticate } from '../../middlewares/authenticate';
import { authorize } from '../../middlewares/authorize';
import { validate } from '../../middlewares/validate';
import { PERMISSIONS } from '../../constants/permissions';
import {
  stockInSchema, stockOutSchema, adjustSchema, transferSchema, openingStockSchema,
  stockQuerySchema, ledgerQuerySchema, reconcileSchema, eanLookupSchema,
} from './inventory.validator';

const router = Router();
router.use(authenticate);

router.post('/stock-in',       authorize(PERMISSIONS.INVENTORY_STOCK_IN),    validate(stockInSchema),              inventoryController.stockIn);
router.post('/stock-out',      authorize(PERMISSIONS.INVENTORY_STOCK_OUT),   validate(stockOutSchema),             inventoryController.stockOut);
router.post('/adjust',         authorize(PERMISSIONS.INVENTORY_ADJUST),      validate(adjustSchema),               inventoryController.adjust);
router.post('/transfer',       authorize(PERMISSIONS.INVENTORY_TRANSFER),    validate(transferSchema),             inventoryController.transfer);
router.post('/reset-all-stock', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req, res) => ok(res, await inventoryService.resetAllStock({ id: req.user!.id, ip: req.ip ?? null }))));
router.post('/opening-stock',  authorize(PERMISSIONS.INVENTORY_STOCK_IN),    validate(openingStockSchema),         inventoryController.openingStock);
router.post('/reconcile',      authorize(PERMISSIONS.INVENTORY_RECONCILE),   validate(reconcileSchema),            inventoryController.reconcile);

router.get('/stock',  authorize(PERMISSIONS.INVENTORY_READ), validate(stockQuerySchema,  'query'), inventoryController.getStock);
router.get('/ledger', authorize(PERMISSIONS.INVENTORY_READ), validate(ledgerQuerySchema, 'query'), inventoryController.getLedger);
router.get('/lookup', authorize(PERMISSIONS.INVENTORY_READ), validate(eanLookupSchema,   'query'), inventoryController.lookup);

// ── Stock Report — brand-wise Qty / Retail (unswiped) / Activated (swiped) ──
router.get('/stock-report', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  // Support multiple brands/categories via comma-separated values
  const categoryIds = req.query.categoryId
    ? String(req.query.categoryId).split(',').filter(Boolean)
    : [];
  const brands = req.query.brand
    ? String(req.query.brand).split(',').filter(Boolean)
    : [];
  const productWhere: any = { isDeleted: false };
  if (categoryIds.length === 1)  productWhere.categoryId = categoryIds[0];
  else if (categoryIds.length > 1) productWhere.categoryId = { in: categoryIds };
  if (brands.length === 1)  productWhere.brand = brands[0];
  else if (brands.length > 1) productWhere.brand = { in: brands };
  // An "as of" date rebuilds the position at the end of that day from the
  // movement history, rather than reading today's stock levels. Stock levels
  // only ever hold the current figure, so a past date cannot be read from them.
  const asOfRaw = req.query.date ? String(req.query.date).trim() : '';
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) ? asOfRaw : null;
  const todayStr = new Date().toISOString().slice(0, 10);
  const isHistorical = !!asOf && asOf < todayStr;

  let historicalQty: Map<string, number> | null = null;
  if (isHistorical) {
    const cutoff = new Date(`${asOf}T23:59:59.999Z`);
    // Sum every movement up to the end of that day. The result is the balance
    // the product actually held then.
    const sums = await prisma.inventoryTransaction.groupBy({
      by: ['productId'],
      where: { createdAt: { lte: cutoff } },
      _sum: { quantity: true },
    });
    historicalQty = new Map(
      sums
        .map(r => [r.productId, r._sum.quantity ?? 0] as [string, number])
        .filter(([, q]) => q > 0),
    );
  }

  const products = await prisma.product.findMany({
    where: isHistorical
      // A product with no stock today may well have had some on the chosen day,
      // so the live-stock filter has to be dropped for a historical view.
      ? { ...productWhere, id: { in: [...historicalQty!.keys()] } }
      : { ...productWhere, stockLevels: { some: { quantity: { gt: 0 } } } },
    include: {
      stockLevels: { select: { quantity: true } },
      category:    { select: { id: true, name: true } },
    },
    orderBy: [{ brand: 'asc' }, { model: 'asc' }],
  });
  // Query ALL products — don't filter by imeiRequired (may be false for phones)
  const imeiProductIds = products.map(p => p.id);
  // Use raw SQL — bypasses Prisma client cache, always reflects actual DB schema
  // Open Box, Demo and Second-IMEI are three distinct types, not one "other"
  // bucket — lumping them together is what mislabelled Open Box units as
  // "demo" in the report. NIL is the sellable (regular) type and is the only
  // one counted as Retail; Open Box is excluded from stock figures entirely,
  // per business rule, and reported only in its own separate report.
  // The base filter used to require status = 'IN_STOCK' unconditionally, which
  // hid a unit ENTIRELY from every count here — including the demo/openBox
  // tallies — the moment its status was set to DEMO or OPEN_BOX (their own
  // marking makes status no longer IN_STOCK). That defeated the very purpose
  // of tracking them: a unit becomes untraceable in this report at exactly the
  // moment it is flagged. Retail/Activated still require status='IN_STOCK'
  // (only unsold, available units are sellable stock); Demo/Open Box are
  // matched by EITHER field and only excluded once actually SOLD, since a
  // demo or open-box unit that has left the business should stop being
  // counted as stock at all, sold status aside.
  type ImeiCount = { productId: string; total: bigint; activated: bigint; demo: bigint; openBox: bigint };
  const imeiRaw = await prisma.$queryRaw<ImeiCount[]>`
    SELECT
      "productId",
      COUNT(*) FILTER (WHERE "imeiType" = 'NIL' AND status = 'IN_STOCK') AS total,
      COUNT(*) FILTER (WHERE "imeiType" = 'NIL' AND status = 'IN_STOCK' AND activated = true) AS activated,
      COUNT(*) FILTER (WHERE ("imeiType" = 'DEMO' OR status = 'DEMO') AND status != 'SOLD') AS demo,
      COUNT(*) FILTER (WHERE ("imeiType" = 'OPEN_BOX' OR status = 'OPEN_BOX') AND status != 'SOLD') AS "openBox"
    FROM imei_inventory
    WHERE "productId" = ANY(${imeiProductIds}::text[])
      AND "isDeleted" = false
    GROUP BY "productId"
  `;
  // A historical view cannot use today's unit statuses: a unit sold since then
  // is IN_STOCK no longer, but was on the chosen day. Fall back to the balance
  // from the ledger, which is the figure that is actually knowable for a past
  // date.
  if (isHistorical) imeiRaw.length = 0;
  const imeiMap = new Map<string, { total: number; activated: number; demo: number; openBox: number }>();
  for (const row of imeiRaw) {
    imeiMap.set(row.productId, {
      total:     Number(row.total),
      activated: Number(row.activated),
      demo:      Number(row.demo),
      openBox:   Number(row.openBox),
    });
  }
  const rows = products.map(p => {
    const totalStock = isHistorical
      ? (historicalQty!.get(p.id) ?? 0)
      : p.stockLevels.reduce((s, sl) => s + sl.quantity, 0);
    if (totalStock <= 0) return null;
    let totalQty = totalStock, activated = 0, retail = totalStock, demo = 0, openBox = 0;
    // Use IMEI counts if records exist for this product
    // (don't rely on imeiRequired flag — may be false even for phones due to data issue)
    const imei = imeiMap.get(p.id);
    if (imei && (imei.total > 0 || imei.demo > 0 || imei.openBox > 0)) {
      totalQty  = imei.total;               // sellable (NIL) units only
      activated = imei.activated;
      retail    = imei.total - imei.activated;
      demo      = imei.demo;
      openBox   = imei.openBox;
    }
    // A product whose only stock is Open Box has nothing sellable to show in
    // this report at all — Open Box is a separate report by design.
    if (totalQty === 0 && openBox > 0 && demo === 0) return null;
    return { productId: p.id, ean: p.ean, model: p.model, brand: p.brand,
      category: (p as any).category?.name ?? '', categoryId: p.categoryId ?? '',
      imeiRequired: p.imeiRequired, totalQty, retail, activated, demo, openBox };
  }).filter(Boolean);
  const categories = await prisma.productCategory.findMany({
    where: { isDeleted: false }, select: { id: true, name: true }, orderBy: { name: 'asc' },
  });
  const brandsRaw = await prisma.product.groupBy({
    by: ['brand'],
    where: { isDeleted: false, stockLevels: { some: { quantity: { gt: 0 } } } },
    orderBy: { brand: 'asc' },
  });
  ok(res, {
    rows, categories,
    brands: brandsRaw.map(b => b.brand).filter(Boolean),
    // Echoed so the page can label the report and show it is not live stock.
    asOf: isHistorical ? asOf : null,
  });
}));

export default router;

// ── Session-based scanning endpoints ─────────────────────────────────────────
// A "session" is a single stock-in or stock-out document (SIN/SOUT).
// The frontend creates a session, scans products/IMEIs into it, then commits.

router.post('/sessions', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const { type, warehouseId, vendorId, remarks } = req.body;
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  ok(res, await inventoryService.createSession({ type, warehouseId, vendorId, remarks }, actor), 201);
}));

router.get('/sessions', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  const limit = Math.min(100, parseInt(String(req.query.limit || '30')) || 30);
  const type = req.query.type ? String(req.query.type) : undefined;
  ok(res, await inventoryService.listSessions({ limit, type }));
}));

router.get('/sessions/:id', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  ok(res, await inventoryService.getSession(req.params.id));
}));

router.post('/sessions/:id/lines', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  ok(res, await inventoryService.addSessionLine(req.params.id, req.body, actor));
}));

router.post('/sessions/:id/commit', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  ok(res, await inventoryService.commitSession(req.params.id, actor));
}));

router.delete('/sessions/:id', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  ok(res, await inventoryService.cancelSession(req.params.id, actor));
}));

// ── Edit a stock transaction (update vendor/remarks) ─────────────────────────
router.patch('/transactions/:id', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const { vendorId, remarks } = req.body;
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  const patch: any = {};
  if (vendorId !== undefined) patch.vendorId = vendorId || null;
  if (remarks !== undefined) patch.remarks = remarks;
  const txn = await prisma.inventoryTransaction.update({ where: { id: req.params.id }, data: patch });
  await writeAudit(prisma, { userId: actor.id, action: 'UPDATE', entityName: 'inventory_transactions', entityId: req.params.id, newValue: patch, ipAddress: actor.ip });
  ok(res, txn);
}));

// ── Restore a deleted stock transaction from audit log ───────────────────────
router.post('/transactions/restore/:auditId', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  const auditLog = await prisma.auditLog.findUnique({ where: { id: req.params.auditId } });
  if (!auditLog || auditLog.action !== 'DELETE' || auditLog.entityName !== 'inventory_transactions') {
    throw new BadRequestError('Audit log not found or is not a transaction deletion');
  }
  const old = auditLog.oldValue as any;

  // Never restore the same deletion twice — that would double the stock.
  const alreadyRestored = await prisma.auditLog.findFirst({
    where: { action: 'CREATE', entityName: 'inventory_transactions',
             oldValue: { path: ['restoredFromAuditId'], equals: auditLog.id } },
    select: { id: true },
  });
  if (alreadyRestored) throw new BadRequestError('This entry has already been restored.');

  // A whole entry deleted from the Dashboard (one grouped Version History row).
  if (old?.bulk && Array.isArray(old.txnIds)) {
    ok(res, await restoreBulkDeletion(auditLog, actor));
    return;
  }

  if (!old?.productId || !old?.warehouseId) {
    throw new BadRequestError('Insufficient data to restore — transaction was deleted before restore feature was enabled');
  }

  await prisma.$transaction(async (tx) => {
    // Re-create the inventory transaction
    const restored = await tx.inventoryTransaction.create({
      data: {
        productId: old.productId, warehouseId: old.warehouseId,
        type: old.type as TransactionType, quantity: Number(old.quantity),
        vendorId: old.vendorId ?? null,
        remarks: `RESTORED — ${old.remarks ?? ''} (audit: ${auditLog.id.slice(0, 8)})`,
        createdBy: actor.id,
      }
    });
    // Restore the stock level
    await tx.stockLevel.updateMany({
      where: { productId: old.productId, warehouseId: old.warehouseId },
      data: { quantity: { increment: Number(old.quantity) } },
    });
    // Write restore audit
    await writeAudit(tx, {
      userId: actor.id, action: 'CREATE', entityName: 'inventory_transactions', entityId: restored.id,
      oldValue: { restoredFromAuditId: auditLog.id }, newValue: { restored: true, product: old.product },
      ipAddress: actor.ip,
    });
  });
  ok(res, { restored: true, auditId: req.params.auditId });
}));


// ── Fetch full entry detail for editing (products + IMEIs per transaction) ──
// One-time migration: turn serials that older code wrote into the remarks text
// into real unit records.
//
// Before serials were routed through /imei/receive, a serial-only row took the
// plain-quantity path and its serial was appended to the transaction remarks as
// "... | S/N:a,b,c". Those units therefore exist nowhere in the tracker, do not
// appear when the entry is reopened, and cannot be dispatched by serial. This
// reads them back out and creates the missing records, linked to the exact
// transaction they came from. Dry run by default.
router.post('/migrate-remark-serials', authorize(PERMISSIONS.IMEI_MANAGE), asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun !== false;

  const txns = await prisma.inventoryTransaction.findMany({
    where: { quantity: { gt: 0 }, remarks: { contains: 'S/N:' } },
    select: { id: true, productId: true, warehouseId: true, quantity: true, remarks: true, createdAt: true, vendorId: true },
    orderBy: { createdAt: 'asc' },
  });

  const planned: { txnId: string; serials: string[] }[] = [];
  let skippedExisting = 0;

  for (const t of txns) {
    const m = /S\/N:\s*([^|]+)/i.exec(t.remarks ?? '');
    if (!m) continue;
    const serials = m[1].split(',').map(x => x.trim()).filter(Boolean);
    if (!serials.length) continue;

    // Never create a second record for a serial that already exists.
    const already = await prisma.imeiInventory.findMany({
      where: { imei1: { in: serials }, isDeleted: false },
      select: { imei1: true },
    });
    const taken = new Set(already.map(a => a.imei1));
    const missing = serials.filter(sn => !taken.has(sn));
    skippedExisting += serials.length - missing.length;
    if (missing.length) planned.push({ txnId: t.id, serials: missing });
  }

  let created = 0;
  if (!dryRun) {
    for (const p of planned) {
      const t = txns.find(x => x.id === p.txnId)!;
      await prisma.imeiInventory.createMany({
        data: p.serials.map(sn => ({
          productId: t.productId,
          warehouseId: t.warehouseId,
          imei1: sn,
          imeiType: 'NIL',
          status: 'IN_STOCK' as const,
          supplierId: t.vendorId ?? null,
          stockInTxnId: t.id,
          // Dated to the movement, not to the migration run, so the tracker
          // reflects when the unit actually arrived.
          createdAt: t.createdAt,
          createdBy: req.user!.id,
        })),
        skipDuplicates: true,
      });
      created += p.serials.length;
    }
  }

  ok(res, {
    dryRun,
    entriesScanned: txns.length,
    entriesWithMissingUnits: planned.length,
    serialsToCreate: planned.reduce((n, p) => n + p.serials.length, 0),
    created,
    skippedAlreadyPresent: skippedExisting,
    sample: planned.slice(0, 15),
  });
}));

// Clean up a product whose stock and units survived without any transaction.
//
// A failed edit could remove the transaction while leaving the stock level and
// the IMEI units behind, so the product shows stock with no movement history
// and cannot be re-entered (the serials are still taken). This removes the
// orphaned units and zeroes the level for that product so the entry can be
// recorded again from scratch.
//
// Refuses to run when transactions still exist, so it can never be used to
// wipe a product that has real history. Dry run by default.
router.post('/cleanup-orphans', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun !== false;
  const ean = String(req.body?.ean ?? '').trim();
  if (!ean) throw new BadRequestError('ean is required');

  const product = await prisma.product.findFirst({ where: { ean }, select: { id: true, model: true, ean: true } });
  if (!product) throw new NotFoundError('Product not found');

  const txnCount = await prisma.inventoryTransaction.count({ where: { productId: product.id } });
  if (txnCount > 0) {
    throw new BadRequestError(
      `This product has ${txnCount} transaction(s), so nothing here is orphaned. ` +
      `Delete the entry from the Dashboard instead.`,
    );
  }

  const units = await prisma.imeiInventory.findMany({
    where: { productId: product.id, isDeleted: false },
    select: { id: true, imei1: true },
  });
  const levels = await prisma.stockLevel.findMany({
    where: { productId: product.id },
    select: { id: true, warehouseId: true, quantity: true },
  });

  if (!dryRun) {
    // Soft-delete rather than hard-delete. Other tables reference these rows,
    // so removing them outright fails on a foreign key; soft-deleting also
    // frees the serial for re-entry, because the uniqueness rule on imei1
    // only applies to rows that are not deleted.
    if (units.length) {
      await prisma.imeiInventory.updateMany({
        where: { id: { in: units.map(u => u.id) } },
        data: { isDeleted: true, deletedAt: new Date(), deletedBy: req.user!.id },
      });
    }
    for (const l of levels) {
      if (l.quantity !== 0) {
        await prisma.stockLevel.update({ where: { id: l.id }, data: { quantity: 0 } });
      }
    }
    // The audit trail is useful but must never be what fails the cleanup.
    try {
      await writeAudit(prisma, {
        userId: req.user!.id,
        action: 'DELETE',
        entityName: 'imei_inventory',
        entityId: product.id,
        oldValue: { ean: product.ean, model: product.model, units: units.length, levels: levels.map(l => l.quantity) },
      });
    } catch { /* cleanup already applied */ }
  }

  ok(res, {
    dryRun,
    product: { ean: product.ean, model: product.model },
    unitsRemoved: dryRun ? 0 : units.length,
    unitsFound: units.length,
    stockZeroed: levels.map(l => ({ warehouseId: l.warehouseId, was: l.quantity })),
    sample: units.slice(0, 10).map(u => u.imei1),
  });
}));

// Link units to the receipt they came from.
//
// Units created before per-unit linking carry no stockInTxnId, which forces
// deletion to guess which units belong to an entry — and guessing is what let
// one entry's deletion remove another entry's stock. Every link established
// here is one less guess the system ever has to make.
//
// A unit is linked only when exactly one receipt can account for it: same
// product and warehouse, within twelve hours, and with room left under that
// receipt's quantity. Anything ambiguous is left alone and reported.
router.post('/backfill-unit-links', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun !== false;

  const orphans = await prisma.imeiInventory.findMany({
    where: { isDeleted: false, stockInTxnId: null },
    select: { id: true, imei1: true, productId: true, warehouseId: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
    take: 5000,
  });
  if (!orphans.length) { ok(res, { dryRun, orphans: 0, linked: 0, ambiguous: [], unmatched: [] }); return; }

  const productIds = [...new Set(orphans.map(o => o.productId))];
  const receipts = await prisma.inventoryTransaction.findMany({
    where: { productId: { in: productIds }, quantity: { gt: 0 } },
    select: { id: true, productId: true, warehouseId: true, quantity: true, createdAt: true },
  });

  // How much room each receipt still has for units.
  const used = new Map<string, number>();
  const existing = await prisma.imeiInventory.groupBy({
    by: ['stockInTxnId'],
    where: { stockInTxnId: { in: receipts.map(r => r.id) }, isDeleted: false },
    _count: { _all: true },
  });
  for (const e of existing) if (e.stockInTxnId) used.set(e.stockInTxnId, e._count._all);

  const plan: { unitId: string; imei: string; txnId: string }[] = [];
  const ambiguous: any[] = [];
  const unmatched: any[] = [];

  for (const u of orphans) {
    const candidates = receipts.filter(r =>
      r.productId === u.productId &&
      r.warehouseId === u.warehouseId &&
      Math.abs(r.createdAt.getTime() - u.createdAt.getTime()) <= 12 * 60 * 60 * 1000 &&
      (used.get(r.id) ?? 0) < r.quantity,
    );

    if (candidates.length === 0) { unmatched.push({ imei: u.imei1, at: u.createdAt.toISOString().slice(0, 10) }); continue; }
    if (candidates.length > 1) {
      // Two receipts could equally account for it; picking one would be a guess
      // of exactly the kind this is meant to eliminate.
      ambiguous.push({ imei: u.imei1, at: u.createdAt.toISOString().slice(0, 10), receipts: candidates.length });
      continue;
    }

    const r = candidates[0];
    used.set(r.id, (used.get(r.id) ?? 0) + 1);
    plan.push({ unitId: u.id, imei: u.imei1, txnId: r.id });
  }

  if (!dryRun && plan.length) {
    // Grouped by receipt so this is a handful of statements, not one per unit.
    const byTxn = new Map<string, string[]>();
    for (const p of plan) {
      if (!byTxn.has(p.txnId)) byTxn.set(p.txnId, []);
      byTxn.get(p.txnId)!.push(p.unitId);
    }
    await prisma.$transaction(async tx => {
      for (const [txnId, unitIds] of byTxn) {
        await tx.imeiInventory.updateMany({ where: { id: { in: unitIds } }, data: { stockInTxnId: txnId } });
      }
    }, { timeout: 120_000, maxWait: 20_000 });
  }

  ok(res, {
    dryRun,
    orphans: orphans.length,
    linked: dryRun ? 0 : plan.length,
    willLink: plan.length,
    ambiguous: ambiguous.slice(0, 50),
    ambiguousTotal: ambiguous.length,
    unmatched: unmatched.slice(0, 50),
    unmatchedTotal: unmatched.length,
  });
}));

// Rebuild the entry behind units that survived a deletion.
//
// Restoring units brings back the goods but not the entry that recorded them,
// so the Dashboard shows nothing for that day and the ledger no longer adds up
// to the stock level. This recreates the missing receipt and links the units to
// it.
//
// The stock level is deliberately left alone: the units are already counted in
// it, and the missing piece is the movement that explains them.
router.post('/rebuild-entry', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun !== false;
  const codes: string[] = Array.isArray(req.body?.imeis) ? req.body.imeis.filter(Boolean) : [];
  const supplierName = req.body?.supplier ? String(req.body.supplier).trim() : '';
  const dateRaw = req.body?.date ? String(req.body.date).trim() : '';
  const invoiceNo = req.body?.invoiceNo ? String(req.body.invoiceNo).trim() : '';
  if (!codes.length) throw new BadRequestError('imeis is required');

  const units = await prisma.imeiInventory.findMany({
    where: {
      isDeleted: false,
      OR: codes.map(c => ({ imei1: { equals: String(c).trim(), mode: 'insensitive' as const } })),
    },
    select: {
      id: true, imei1: true, productId: true, warehouseId: true, createdAt: true,
      stockInTxnId: true, supplierId: true,
      product: { select: { model: true, ean: true } },
    },
  });

  const notFound = codes.filter(c => !units.some(u => u.imei1.toLowerCase() === String(c).trim().toLowerCase()));
  const alreadyLinked = units.filter(u => u.stockInTxnId);
  const orphans = units.filter(u => !u.stockInTxnId);
  if (!orphans.length) {
    ok(res, { dryRun, created: 0, notFound, alreadyLinked: alreadyLinked.map(u => u.imei1), groups: [] });
    return;
  }

  // Resolve the supplier by name if one was given; otherwise reuse whatever the
  // units already carry.
  let vendorId: string | null = null;
  if (supplierName) {
    const v = await prisma.vendor.findFirst({
      where: { name: { equals: supplierName, mode: 'insensitive' }, isDeleted: false },
      select: { id: true },
    });
    if (!v) throw new BadRequestError(`No supplier named "${supplierName}". Create it in Supplier Master first.`);
    vendorId = v.id;
  }

  // One receipt per product and warehouse, matching how entries are recorded.
  const byKey = new Map<string, typeof orphans>();
  for (const u of orphans) {
    const k = `${u.productId}::${u.warehouseId}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(u);
  }

  const groups = [...byKey.entries()].map(([k, list]) => ({
    key: k,
    product: list[0].product?.model,
    ean: list[0].product?.ean,
    quantity: list.length,
    // Dated to when the units were created unless told otherwise, so the entry
    // lands on the day the goods actually arrived.
    date: (dateRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw))
      ? `${dateRaw}T12:00:00.000Z`
      : list[0].createdAt.toISOString(),
    imeis: list.map(u => u.imei1),
  }));

  if (!dryRun) {
    await prisma.$transaction(async tx => {
      for (const g of groups) {
        const [productId, warehouseId] = g.key.split('::');
        const list = byKey.get(g.key)!;
        const created = await tx.inventoryTransaction.create({
          data: {
            productId, warehouseId,
            type: 'STOCK_IN',
            quantity: g.quantity,
            vendorId: vendorId ?? list[0].supplierId ?? null,
            referenceType: invoiceNo ? 'INVOICE' : null,
            referenceId: invoiceNo || null,
            remarks: 'Entry rebuilt for units left without a receipt',
            createdAt: new Date(g.date),
            createdBy: req.user!.id,
          },
          select: { id: true },
        });
        await tx.imeiInventory.updateMany({
          where: { id: { in: list.map(u => u.id) } },
          data: { stockInTxnId: created.id, ...(vendorId ? { supplierId: vendorId } : {}) },
        });
      }
    }, { timeout: 120_000, maxWait: 20_000 });
  }

  ok(res, {
    dryRun,
    created: dryRun ? 0 : groups.length,
    groups,
    alreadyLinked: alreadyLinked.map(u => u.imei1),
    notFound,
  });
}));

// Find every barcode that exists on more than one product row.
//
// Read-only survey before any merging: a unique constraint cannot be added to
// EAN while duplicates remain, and merging blind would be worse than the split
// it fixes. Reports where the stock and history actually sit for each one, so
// the row worth keeping is obvious.
router.get('/duplicate-eans', authorize(PERMISSIONS.PRODUCTS_READ), asyncHandler(async (_req: Request, res: Response) => {
  const rows = await prisma.$queryRawUnsafe<any[]>(`
    SELECT ean, COUNT(*)::int AS n
    FROM products
    WHERE "isDeleted" = false
    GROUP BY ean
    HAVING COUNT(*) > 1
    ORDER BY COUNT(*) DESC, ean
  `);

  if (!rows.length) { ok(res, { duplicateBarcodes: 0, safeToAddConstraint: true, items: [] }); return; }

  const eans = rows.map(r => r.ean as string);
  const products = await prisma.product.findMany({
    where: { ean: { in: eans }, isDeleted: false },
    select: { id: true, ean: true, model: true, brand: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  const ids = products.map(p => p.id);
  const [txnCounts, unitCounts, levels] = await Promise.all([
    prisma.inventoryTransaction.groupBy({ by: ['productId'], where: { productId: { in: ids } }, _count: { _all: true } }),
    prisma.imeiInventory.groupBy({ by: ['productId'], where: { productId: { in: ids }, isDeleted: false }, _count: { _all: true } }),
    prisma.stockLevel.groupBy({ by: ['productId'], where: { productId: { in: ids } }, _sum: { quantity: true } }),
  ]);
  const txnBy = new Map(txnCounts.map((c: any) => [c.productId, c._count._all]));
  const unitBy = new Map(unitCounts.map((c: any) => [c.productId, c._count._all]));
  const stockBy = new Map(levels.map((c: any) => [c.productId, c._sum.quantity ?? 0]));

  const byEan = new Map<string, any[]>();
  for (const p of products) {
    if (!byEan.has(p.ean)) byEan.set(p.ean, []);
    byEan.get(p.ean)!.push({
      id: p.id,
      model: p.model,
      brand: p.brand,
      transactions: txnBy.get(p.id) ?? 0,
      units: unitBy.get(p.id) ?? 0,
      stock: stockBy.get(p.id) ?? 0,
    });
  }

  const items = [...byEan.entries()].map(([ean, rowsForEan]) => {
    // Rows carrying nothing at all are safe to retire without thought.
    const empty = rowsForEan.filter(r => r.transactions === 0 && r.units === 0 && r.stock === 0);
    return {
      ean,
      copies: rowsForEan.length,
      // Flagged when more than one row holds real data, since merging those
      // combines figures and deserves a look first.
      needsReview: rowsForEan.length - empty.length > 1,
      emptyRows: empty.length,
      rows: rowsForEan,
    };
  }).sort((a, b) => Number(b.needsReview) - Number(a.needsReview) || b.copies - a.copies);

  ok(res, {
    duplicateBarcodes: items.length,
    needingReview: items.filter(i => i.needsReview).length,
    trivial: items.filter(i => !i.needsReview).length,
    safeToAddConstraint: false,
    items,
  });
}));

// Merge duplicate product rows that share a barcode.
//
// EAN is not unique on Product, so the same barcode can end up on several rows.
// Stock, units and history then split across them: one screen reads one row and
// another reads a different one, and the numbers disagree with no way to tell
// which is right. This moves everything onto a single row and retires the rest.
//
// Dry run by default, and it reports exactly what would move.
router.post('/merge-duplicate-products', authorize(PERMISSIONS.PRODUCTS_UPDATE), asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun !== false;
  const ean = String(req.body?.ean ?? '').trim();
  const keepId = req.body?.keepId ? String(req.body.keepId) : null;
  if (!ean) throw new BadRequestError('ean is required');

  const products = await prisma.product.findMany({
    where: { ean },
    select: { id: true, model: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  if (products.length < 2) throw new BadRequestError('That barcode is not duplicated');

  // Default to the row with the most history, since that is the one other
  // records already point at.
  let keep = keepId ? products.find(p => p.id === keepId) : undefined;
  if (keepId && !keep) throw new BadRequestError('keepId is not one of the duplicates');
  if (!keep) {
    const counts = await Promise.all(products.map(async p => ({
      p,
      n: await prisma.inventoryTransaction.count({ where: { productId: p.id } }),
    })));
    counts.sort((a, b) => b.n - a.n);
    keep = counts[0].p;
  }
  const drop = products.filter(p => p.id !== keep!.id);
  const dropIds = drop.map(p => p.id);

  const [txns, units, levels] = await Promise.all([
    prisma.inventoryTransaction.count({ where: { productId: { in: dropIds } } }),
    prisma.imeiInventory.count({ where: { productId: { in: dropIds } } }),
    prisma.stockLevel.findMany({ where: { productId: { in: dropIds } }, select: { id: true, warehouseId: true, quantity: true } }),
  ]);

  if (!dryRun) {
    await prisma.$transaction(async tx => {
      await tx.inventoryTransaction.updateMany({ where: { productId: { in: dropIds } }, data: { productId: keep!.id } });
      await tx.imeiInventory.updateMany({ where: { productId: { in: dropIds } }, data: { productId: keep!.id } });

      // Stock levels are per warehouse, so fold each one into the kept row's
      // level for that warehouse rather than moving the row and creating a
      // second level for the same place.
      for (const l of levels) {
        const target = await tx.stockLevel.findFirst({ where: { productId: keep!.id, warehouseId: l.warehouseId } });
        if (target) {
          await tx.stockLevel.update({ where: { id: target.id }, data: { quantity: target.quantity + l.quantity } });
          await tx.stockLevel.delete({ where: { id: l.id } });
        } else {
          await tx.stockLevel.update({ where: { id: l.id }, data: { productId: keep!.id } });
        }
      }

      // Retire rather than delete: the row may still be referenced elsewhere,
      // and its history is now attached to the kept row anyway.
      await tx.product.updateMany({
        where: { id: { in: dropIds } },
        data: { isDeleted: true, status: 'DISCONTINUED', updatedBy: req.user!.id },
      });
    });
  }

  ok(res, {
    dryRun,
    ean,
    keeping: { id: keep.id, model: keep.model },
    retiring: drop.map(d => ({ id: d.id, model: d.model })),
    moves: { transactions: txns, units, stockLevels: levels.length, stockAdded: levels.reduce((n, l) => n + l.quantity, 0) },
  });
}));

// Full movement history for one product.
//
// The IMEI Tracker only answers "where is this unit", and only for units that
// carry a code. It cannot answer "how did this product's stock get to five" —
// which is what you need when a count looks wrong, or when accessories and
// older quantity-only receipts are involved. This lists every movement for a
// product with a running balance, so the entry responsible for any figure can
// be found and opened.
router.get('/product-history', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  const productId = req.query.productId ? String(req.query.productId) : '';
  const ean = req.query.ean ? String(req.query.ean).trim() : '';
  if (!productId && !ean) throw new BadRequestError('productId or ean is required');

  // EAN is not unique on Product, so the same barcode can exist on several
  // rows. Picking just one is why the IMEI Tracker and this page disagreed:
  // the units sat on a different row than the one chosen here. Search by EAN
  // covers every row carrying it.
  const select = { id: true, ean: true, model: true, brand: true, imeiRequired: true, isDeleted: true };
  let products = await prisma.product.findMany({ where: productId ? { id: productId } : { ean }, select });
  // Not a barcode: it can be the IMEI / serial of one unit (small or capital letters). Its product's
  // history is shown, and where that unit is now.
  let unit: { code: string; status: string; imeiType: string; since: Date } | null = null;
  if (!products.length && ean) {
    const u = await prisma.imeiInventory.findFirst({
      where: { isDeleted: false, OR: [
        { imei1: { equals: ean, mode: 'insensitive' } }, { imei2: { equals: ean, mode: 'insensitive' } }, { serialNo: { equals: ean, mode: 'insensitive' } },
      ] },
      select: { imei1: true, status: true, imeiType: true, updatedAt: true, productId: true },
    });
    if (u) {
      products = await prisma.product.findMany({ where: { id: u.productId }, select });
      unit = { code: u.imei1, status: String(u.status), imeiType: String(u.imeiType), since: u.updatedAt };
    }
  }
  if (!products.length) throw new NotFoundError('Product not found');

  // Retired rows still hold history worth reading, so they stay in the totals —
  // but they are not a duplicate anyone needs to act on, and reporting them as
  // one sent the operator looking for a second product that no longer exists.
  const liveProducts = products.filter(p => !p.isDeleted);

  const product = products[0];
  const productIds = products.map(p => p.id);

  const txns = await prisma.inventoryTransaction.findMany({
    where: { productId: { in: productIds } },
    include: {
      vendor: { select: { name: true } },
      warehouse: { select: { name: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  // Resolve who made each movement in one query rather than per row.
  const userIds = [...new Set(txns.map(t => t.createdBy).filter(Boolean))] as string[];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true, email: true } })
    : [];
  const userName = new Map<string, string>(users.map((u: any) => [u.id as string, (u.fullName || u.email) as string]));

  // Units carrying a code, so the history can show which movements are
  // unit-tracked and which were plain quantities.
  const units = await prisma.imeiInventory.findMany({
    where: { productId: { in: productIds }, isDeleted: false },
    select: { imei1: true, status: true, stockInTxnId: true, stockOutTxnId: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  const inByTxn = new Map<string, string[]>();
  const outByTxn = new Map<string, string[]>();
  for (const u of units) {
    if (u.stockInTxnId) { if (!inByTxn.has(u.stockInTxnId)) inByTxn.set(u.stockInTxnId, []); inByTxn.get(u.stockInTxnId)!.push(u.imei1); }
    if (u.stockOutTxnId) { if (!outByTxn.has(u.stockOutTxnId)) outByTxn.set(u.stockOutTxnId, []); outByTxn.get(u.stockOutTxnId)!.push(u.imei1); }
  }

  // Sale/return history: a returned unit's current record no longer points at
  // the sale it came back from, so those units are read from the event log.
  // This is what lets one unit read "sold on 3 Oct, returned on 9 Oct".
  const historyEvents = await eventsForTxns(prisma, txns.map(t => t.id));
  const evByTxn = new Map<string, string[]>();
  const returnTxnSet = new Set<string>();
  for (const ev of historyEvents) {
    const k = ev.txnId as string;
    if (!evByTxn.has(k)) evByTxn.set(k, []);
    evByTxn.get(k)!.push(ev.imei1);
    if (ev.eventType === 'RETURNED') returnTxnSet.add(k);
  }

  // Units that were never linked to a transaction — receipts made before the
  // link existed. They are matched by time instead, which is imprecise but far
  // better than reporting "no unit codes" for an entry that plainly had some.
  const unlinked = units.filter(u => !u.stockInTxnId && !u.stockOutTxnId);

  // Older entries recorded serials only inside the remarks text, in the form
  // "... | S/N:abc,def". Those units were never stored individually, so the
  // text is the only record of them and is worth surfacing.
  const serialsFromRemarks = (remarks?: string | null): string[] => {
    if (!remarks) return [];
    const m = /S\/N:\s*([^|]+)/i.exec(remarks);
    if (!m) return [];
    return m[1].split(',').map(x => x.trim()).filter(Boolean);
  };

  let balance = 0;
  const movements = txns.map(t => {
    balance += t.quantity;

    let codes = t.quantity > 0 ? (inByTxn.get(t.id) ?? []) : (outByTxn.get(t.id) ?? []);
    const fromHistory = evByTxn.get(t.id);
    if (fromHistory?.length) codes = [...new Set([...codes, ...fromHistory])];
    let codeSource: 'linked' | 'matched' | 'remarks' | 'none' = codes.length ? 'linked' : 'none';

    if (!codes.length && t.quantity > 0) {
      const from = new Date(t.createdAt.getTime() - 60 * 60 * 1000);
      const to   = new Date(t.createdAt.getTime() + 60 * 60 * 1000);
      const near = unlinked
        .filter(u => u.createdAt >= from && u.createdAt <= to)
        .slice(0, Math.abs(t.quantity));
      if (near.length) { codes = near.map(u => u.imei1); codeSource = 'matched'; }
    }

    if (!codes.length) {
      const fromRemarks = serialsFromRemarks(t.remarks);
      if (fromRemarks.length) { codes = fromRemarks; codeSource = 'remarks'; }
    }

    return {
      isReturn: returnTxnSet.has(t.id),
      codeSource,
      id: t.id,
      date: t.createdAt,
      type: t.type,
      quantity: t.quantity,
      balanceAfter: balance,
      counterparty: t.vendor?.name ?? null,
      // Only surface referenceId when it is an invoice; the same column also
      // carries internal markers like transfer ids, which mean nothing here.
      invoiceNo: t.referenceType === 'INVOICE' ? t.referenceId : null,
      warehouse: t.warehouse?.name ?? null,
      user: t.createdBy ? (userName.get(t.createdBy) ?? null) : null,
      remarks: t.remarks ?? null,
      codes,
      // Flags a movement whose units were never recorded individually, which is
      // usually the explanation for a count that cannot be traced.
      untracked: codes.length === 0,
    };
  });

  const levels = await prisma.stockLevel.findMany({
    where: { productId: { in: productIds } },
    include: { warehouse: { select: { name: true } } },
  });

  ok(res, {
    product,
    unit,
    // Surfaced deliberately: duplicate rows for one barcode split a product's
    // stock and history, and the operator needs to know they exist.
    duplicateProducts: liveProducts.length > 1
      ? liveProducts.map(p => ({ id: p.id, model: p.model }))
      : null,
    currentStock: levels.reduce((n, l) => n + l.quantity, 0),
    byWarehouse: levels.map(l => ({ warehouse: l.warehouse?.name ?? '', quantity: l.quantity })),
    trackedUnits: units.filter(u => u.status === 'IN_STOCK').length,
    totalIn: txns.filter(t => t.quantity > 0).reduce((n, t) => n + t.quantity, 0),
    totalOut: Math.abs(txns.filter(t => t.quantity < 0).reduce((n, t) => n + t.quantity, 0)),
    movements: movements.reverse(),   // newest first for reading
  });
}));

router.get('/transactions/entry-detail', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  if (!ids.length) throw new BadRequestError('ids query param required');

  const txns = await prisma.inventoryTransaction.findMany({
    where: { id: { in: ids } },
    include: {
      product: { select: { id: true, ean: true, model: true, brand: true, imeiRequired: true } },
      vendor:  { select: { id: true, name: true } },
      warehouse: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  // A return entry has no units linked as its receipt — it put previously
  // sold units back — so they are found through the return history instead.
  const returnEvents = await eventsForTxns(prisma, txns.map(t => t.id), 'RETURNED');
  const returnedUnitIds = new Map<string, string[]>();
  for (const ev of returnEvents) {
    const k = ev.txnId as string;
    if (!returnedUnitIds.has(k)) returnedUnitIds.set(k, []);
    returnedUnitIds.get(k)!.push(ev.imeiId);
  }

  // Serial numbers of the units found below, filled in once per transaction.
  const serialOf = new Map<string, string | null>();

  // For each transaction, fetch IMEIs — no imeiRequired gate (may be false in DB).
  const enriched = await Promise.all(txns.map(async (t) => {
    let imeis: { id: string; imei1: string; imeiType: string; status: string }[] = [];
    const returnedIds = returnedUnitIds.get(t.id);
    if (returnedIds?.length) {
      imeis = await prisma.imeiInventory.findMany({
        where: { id: { in: returnedIds }, isDeleted: false },
        select: { id: true, imei1: true, imeiType: true, status: true },
        orderBy: { imei1: 'asc' },
      });
    } else if (t.quantity > 0) {
      // Stock In — PRIMARY: exact link set at scan time
      imeis = await prisma.imeiInventory.findMany({
        where: { stockInTxnId: t.id, isDeleted: false },
        select: { id: true, imei1: true, imeiType: true, status: true },
        orderBy: { createdAt: 'asc' },
      });
      // LEGACY: entries before stockInTxnId existed
      if (imeis.length === 0) {
        imeis = await prisma.imeiInventory.findMany({
          where: {
            productId: t.productId,
            warehouseId: t.warehouseId,
            isDeleted: false,
            status: 'IN_STOCK',
          },
          select: { id: true, imei1: true, imeiType: true, status: true },
          orderBy: { createdAt: 'asc' },
          take: Math.abs(t.quantity),
        });
      }

      // LAST RESORT: serials that older code stored only in the remarks text.
      // Surfacing them here means reopening the entry shows the serials that
      // were actually scanned, and saving it writes them in properly — the
      // entry repairs itself.
      if (imeis.length === 0 && t.remarks) {
        const m = /S\/N:\s*([^|]+)/i.exec(t.remarks);
        if (m) {
          imeis = m[1].split(',').map(x => x.trim()).filter(Boolean).map(sn => ({
            id: '', imei1: sn, imeiType: 'NIL', status: 'IN_STOCK',
          }));
        }
      }
    } else {
      // Stock Out — the dispatched units are now SOLD; fetch them by product +
      // warehouse + approximate time window so the edit screen shows the right
      // IMEIs and can re-dispatch them when saved.
      //
      // The fix that was missing: quantity < 0 was treated as "no IMEIs",
      // which left the IMEI column blank in edit mode and made re-save look
      // like a fresh dispatch of random in-stock units rather than the
      // original ones.
      const absQty = Math.abs(t.quantity);

      // PRIMARY: the exact link written at dispatch time.
      imeis = await prisma.imeiInventory.findMany({
        where: { stockOutTxnId: t.id, isDeleted: false },
        select: { id: true, imei1: true, imeiType: true, status: true },
        orderBy: { updatedAt: 'asc' },
      });

      // LEGACY: dispatches made before the link existed. The window is keyed on
      // updatedAt (when the unit was sold) and deliberately wide, because the
      // transaction may have been backdated to a completely different day.
      if (imeis.length === 0) {
        imeis = await prisma.imeiInventory.findMany({
          where: {
            productId: t.productId,
            warehouseId: t.warehouseId,
            status: 'SOLD',
            isDeleted: false,
            stockOutTxnId: null,
          },
          select: { id: true, imei1: true, imeiType: true, status: true },
          orderBy: { updatedAt: 'desc' },
          take: absQty,
        });
      }
    }
    const unitIds = imeis.map(i => i.id).filter(Boolean);
    if (unitIds.length) {
      const withSerial = await prisma.imeiInventory.findMany({ where: { id: { in: unitIds } }, select: { id: true, serialNo: true } });
      for (const u of withSerial) serialOf.set(u.id, u.serialNo ?? null);
    }
    return {
      id: t.id,
      productId: t.product.id,
      ean: t.product.ean,
      model: t.product.model,
      brand: t.product.brand,
      imeiRequired: t.product.imeiRequired || imeis.length > 0, // true if product says so OR IMEIs exist
      quantity: t.quantity,
      remarks: t.remarks,
      vendorId: t.vendor?.id ?? null,
      vendorName: t.vendor?.name ?? null,
      warehouseId: t.warehouseId,
      warehouseName: t.warehouse.name,
      createdAt: t.createdAt,
      isReturn: !!returnedIds?.length,
      imeis: imeis.map(i => ({ ...i, serialNo: serialOf.get(i.id) ?? null, isReturn: !!returnedIds?.length })),
    };
  }));

  ok(res, { transactions: enriched });
}));


// ── Edit Session store (server-side, survives page refresh, 24h TTL) ───────
// Stores the full draft row list for a stock-in edit so localStorage isn't needed.
const EDIT_SESSIONS = new Map<string, { data: any; expires: number }>();
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24 hours

router.post('/edit-sessions', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const id = `es_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
  EDIT_SESSIONS.set(id, { data: req.body, expires: Date.now() + SESSION_TTL });
  // Prune expired sessions
  for (const [k, v] of EDIT_SESSIONS) { if (v.expires < Date.now()) EDIT_SESSIONS.delete(k); }
  ok(res, { sessionId: id });
}));

router.get('/edit-sessions/:id', authorize(PERMISSIONS.INVENTORY_STOCK_IN), asyncHandler(async (req: Request, res: Response) => {
  const entry = EDIT_SESSIONS.get(req.params.id);
  if (!entry || entry.expires < Date.now()) throw new BadRequestError('Edit session not found or expired');
  EDIT_SESSIONS.delete(req.params.id); // consume once
  ok(res, entry.data);
}));


// ── Admin: full purge — delete ALL imei + transaction data (fresh start) ────
router.post('/admin/cleanup-orphaned-imeis', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const { purgeAll, confirm } = req.body;

  if (purgeAll) {
    // This hard-deletes every unit and every transaction, swipe/activation
    // history included, and nothing can bring it back. A single stray request
    // with purgeAll:true used to be enough; it now has to be spelled out.
    if (confirm !== 'DELETE ALL DATA') {
      throw new BadRequestError(
        'Full purge permanently erases every unit, transaction and activation record. ' +
        'If that is really intended, send confirm: "DELETE ALL DATA" with purgeAll.',
      );
    }
    // FULL PURGE: delete ALL imei_inventory and ALL inventory_transactions
    // Resets stock levels to 0 as well. Used for a clean slate.
    await prisma.$transaction(async (tx) => {
      await tx.imeiInventory.deleteMany({});
      await tx.inventoryTransaction.deleteMany({});
      await tx.stockLevel.updateMany({ data: { quantity: 0 } });
    });
    ok(res, { cleaned: 'ALL', message: 'Full purge complete — all IMEI records, transactions and stock levels reset to zero' });
    return;
  }

  // SELECTIVE PURGE: remove orphaned IMEIs and their ghost transactions
  // Step 1: Soft-delete IMEI records that shouldn't exist
  const allImeis = await prisma.imeiInventory.findMany({
    where: { isDeleted: false },
    select: { id: true, imei1: true, productId: true, warehouseId: true, stockInTxnId: true }
  });

  const orphanedIds: string[] = [];
  for (const ii of allImeis) {
    if (ii.stockInTxnId) {
      // Check if linked transaction still exists
      const txn = await prisma.inventoryTransaction.findUnique({ where: { id: ii.stockInTxnId } });
      if (!txn) orphanedIds.push(ii.id);
    } else {
      // No transaction link — check if any STOCK_IN txn exists for this product
      const txn = await prisma.inventoryTransaction.findFirst({
        where: { productId: ii.productId, warehouseId: ii.warehouseId, type: 'STOCK_IN', quantity: { gt: 0 } }
      });
      if (!txn) orphanedIds.push(ii.id);
    }
  }

  let cleanedImeis = 0;
  if (orphanedIds.length) {
    const r = await prisma.imeiInventory.updateMany({
      where: { id: { in: orphanedIds }, isDeleted: false },
      data: { isDeleted: true, deletedAt: new Date(), deletedBy: req.user!.id },
    });
    cleanedImeis = r.count;
  }

  // Step 2: Fix stock levels to match remaining valid IMEI records
  const stockCounts = await prisma.imeiInventory.groupBy({
    by: ['productId', 'warehouseId'],
    where: { isDeleted: false, status: 'IN_STOCK' },
    _count: { id: true },
  });

  for (const sc of stockCounts) {
    await prisma.stockLevel.updateMany({
      where: { productId: sc.productId, warehouseId: sc.warehouseId },
      data: { quantity: sc._count.id },
    });
  }

  ok(res, {
    cleanedImeis,
    message: `Cleaned ${cleanedImeis} orphaned IMEI records and recalculated stock levels`,
  });
}));


// ── List transactions by type (for Opening Stock history, etc.) ──────────────
// (Was previously registered twice with near-identical bodies — Express only
// ever executed the first, silently discarding the second's Number()/ISO
// fixes. Merged into a single route with those fixes kept.)
router.get('/transactions', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  const { type, page = '1', limit = '100' } = req.query as Record<string, string>;
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const where: any = {};
  if (type) where.type = type;
  const [items, total] = await prisma.$transaction([
    prisma.inventoryTransaction.findMany({
      where, include: {
        product:   { select: { id: true, ean: true, model: true, brand: true, imeiRequired: true } },
        vendor:    { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip, take: parseInt(limit),
    }),
    prisma.inventoryTransaction.count({ where }),
  ]);
  const enriched = await Promise.all(items.map(async (t) => {
    let imeis: string[] = [];
    if (t.quantity > 0) {
      const recs = await prisma.imeiInventory.findMany({ where: { stockInTxnId: t.id, isDeleted: false }, select: { imei1: true } });
      imeis = recs.map(r => r.imei1);
    }
    return { id: t.id, type: t.type, quantity: t.quantity,
      productId: t.product.id, ean: t.product.ean, model: t.product.model, brand: t.product.brand, imeiRequired: t.product.imeiRequired,
      vendorId: t.vendorId, vendorName: t.vendor?.name ?? null,
      warehouseId: t.warehouseId, warehouseName: t.warehouse.name,
      unitCost: t.unitCost ? Number(t.unitCost) : null, remarks: t.remarks, createdAt: t.createdAt.toISOString(), imeis };
  }));
  ok(res, { items: enriched, total, page: parseInt(page), limit: parseInt(limit) });
}));



// ── Bulk-delete a supplier's full entry (single grouped audit record) ────────
router.post('/transactions/bulk-delete', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  ok(res, await inventoryController.bulkReverseTransactions(req, res));
}));

// ── Edit an entry: replace it, all or nothing ────────────────────────────────
// The old entry is reversed and the new lines saved in ONE database transaction.
// If any step fails (a unit no longer in stock, a bad code, a dropped
// connection), everything rolls back and the original entry stays exactly as it was.
// New Stock In / Stock Out entry in ONE request and ONE transaction: every line
// saves, or none does. (Each line used to be its own request — slow, and a
// failure half-way left a half-saved entry.) Each line still needs its own permission.
router.post('/entries/save', asyncHandler(async (req: Request, res: Response) => {
  (req.body as any).deleteIds = [];
  return replaceEntry(req, res);
}));

router.post('/entries/replace', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => replaceEntry(req, res)));

async function replaceEntry(req: Request, res: Response) {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  const body = z.object({
    deleteIds: z.array(z.string().min(1)).max(2000),
    ops: z.array(z.object({
      type: z.enum(['imeiDispatch', 'imeiReceive', 'imeiReturn', 'stockIn', 'stockOut']),
      body: z.any(),
    })).max(500),
  }).parse(req.body);

  // Each new line is checked exactly as its normal screen would check it, before anything changes.
  const need: Record<string, string> = {
    imeiDispatch: PERMISSIONS.INVENTORY_STOCK_OUT, stockOut: PERMISSIONS.INVENTORY_STOCK_OUT,
    imeiReceive: PERMISSIONS.INVENTORY_STOCK_IN, imeiReturn: PERMISSIONS.INVENTORY_STOCK_IN, stockIn: PERMISSIONS.INVENTORY_STOCK_IN,
  };
  const schemas: Record<string, any> = { imeiDispatch: dispatchImeiSchema, imeiReceive: receiveImeiSchema, imeiReturn: returnImeiSchema, stockIn: stockInSchema, stockOut: stockOutSchema };
  const perms: Set<string> = req.user!.permissions as any;
  const ops = body.ops.map((op, i) => {
    if (!perms.has(WILDCARD) && !perms.has(need[op.type])) throw new BadRequestError(`You are not allowed to save line ${i + 1} (${op.type}).`);
    const parsed = schemas[op.type].safeParse(op.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BadRequestError(`Line ${i + 1}: ${issue?.path?.join('.') || ''} ${issue?.message || 'invalid'}`.trim());
    }
    return { type: op.type, body: parsed.data };
  });

  if (body.deleteIds.length) {
    const found = await prisma.inventoryTransaction.count({ where: { id: { in: body.deleteIds } } });
    if (found !== body.deleteIds.length) {
      throw new BadRequestError('The original entry is no longer there — it was already deleted or edited (maybe Update was pressed twice). Nothing was changed. Open the entry again from the Dashboard, or restore it from Version History.');
    }
  }

  const results = await inOneTransaction(async () => {
    if (body.deleteIds.length > 1) await (inventoryService as any).bulkReverseTransactions(body.deleteIds, actor);
    else if (body.deleteIds.length === 1) await (inventoryService as any).reverseTransaction(body.deleteIds[0], actor);
    const out: any[] = [];
    for (const op of ops) {
      if (op.type === 'imeiDispatch') out.push(await imeiService.dispatch(op.body, actor));
      else if (op.type === 'imeiReceive') out.push(await imeiService.receive(op.body, actor));
      else if (op.type === 'imeiReturn') out.push(await (imeiService as any).returnUnits(op.body, actor));
      else if (op.type === 'stockIn') out.push(await inventoryService.stockIn(op.body, actor));
      else out.push(await inventoryService.stockOut(op.body, actor));
    }
    return out;
  });
  ok(res, { replaced: body.deleteIds.length, saved: results.length, results });
}

// ── Reverse / delete a stock transaction ─────────────────────────────────────
router.delete('/transactions/:id', authorize(PERMISSIONS.INVENTORY_ADJUST), asyncHandler(async (req: Request, res: Response) => {
  const actor = { id: req.user!.id, ip: req.ip ?? null };
  ok(res, await inventoryService.reverseTransaction(req.params.id, actor));
}));

// ── Daily Summary ─────────────────────────────────────────────────────────────
router.get('/daily-summary', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  const date = req.query.date ? String(req.query.date) : new Date().toISOString().slice(0, 10);
  ok(res, await inventoryService.dailySummary(date));
}));

// ── Enhanced dashboard stats ──────────────────────────────────────────────────
router.get('/dashboard-stats', authorize(PERMISSIONS.INVENTORY_READ), asyncHandler(async (req: Request, res: Response) => {
  ok(res, await inventoryService.dashboardStats());
}));


// ── Restore a whole deleted entry (grouped bulk deletion) ────────────────────
// Newer deletions store every transaction in the audit row (old.txns). Older
// ones stored only the transaction ids, so each transaction is rebuilt from the
// CREATE audit written when it was first saved (product, warehouse, type,
// quantity), and the units the deletion soft-deleted are brought back from the
// IMEI table (same deleter, same moment, same products).
async function restoreBulkDeletion(auditLog: { id: string; userId: string | null; createdAt: Date; oldValue: any }, actor: { id: string; ip: string | null }) {
  const old = auditLog.oldValue as any;
  const txnIds: string[] = old.txnIds;

  type T = { txnId: string; productId: string; warehouseId: string; type: string; quantity: number;
             vendorId: string | null; remarks: string | null; referenceType: string | null; referenceId: string | null;
             createdAt: Date; unitIds?: string[] };
  let txns: T[] = [];

  if (Array.isArray(old.txns) && old.txns.length) {
    txns = old.txns.map((t: any) => ({ ...t, createdAt: new Date(t.createdAt) }));
  } else {
    const creates = await prisma.auditLog.findMany({
      where: { action: 'CREATE', entityName: 'inventory_transactions', entityId: { in: txnIds } },
      orderBy: { createdAt: 'asc' },
    });
    const byId = new Map<string, any>();
    for (const c of creates) if (!byId.has(c.entityId!)) byId.set(c.entityId!, c);
    const missing = txnIds.filter(id => !byId.has(id));
    if (missing.length) {
      throw new BadRequestError(`Cannot restore: ${missing.length} of ${txnIds.length} line(s) in this entry have no saved record to rebuild from.`);
    }
    let vendorId: string | null = null;
    if (old.vendor && old.vendor !== 'Unknown Supplier') {
      const v = await prisma.vendor.findFirst({ where: { name: old.vendor, isDeleted: false }, select: { id: true } });
      vendorId = v?.id ?? null;
    }
    txns = txnIds.map(id => {
      const c = byId.get(id); const n = c.newValue as any;
      return { txnId: id, productId: n.productId, warehouseId: n.warehouseId, type: n.type,
               quantity: Number(n.quantity), vendorId, remarks: null, referenceType: null, referenceId: null,
               createdAt: c.createdAt };
    });
  }

  // Sanity check against what Version History showed for this deletion.
  const total = txns.reduce((n, t) => n + Math.abs(t.quantity), 0);
  if (old.totalQty != null && Number(old.totalQty) !== total) {
    throw new BadRequestError(`Cannot restore safely: rebuilt ${total} unit(s) but the deletion recorded ${old.totalQty}.`);
  }

  const productIds = [...new Set(txns.map(t => t.productId))];
  const at = auditLog.createdAt.getTime();
  const win = { gte: new Date(at - 60_000), lte: new Date(at + 60_000) };
  const hasUnitIds = Array.isArray(old.txns) && old.txns.some((t: any) => t.unitIds?.length);
  const inbound  = txns.filter(t => t.quantity > 0);
  const outbound = txns.filter(t => t.quantity < 0);

  // Receipts: the units the deletion soft-deleted (same person, within a minute, same products).
  const inProducts = [...new Set(inbound.map(t => t.productId))];
  const units = !inbound.length ? [] : hasUnitIds
    ? await prisma.imeiInventory.findMany({ where: { id: { in: inbound.flatMap(t => t.unitIds ?? []) } }, orderBy: { createdAt: 'asc' } })
    : await prisma.imeiInventory.findMany({
        where: { isDeleted: true, productId: { in: inProducts },
                 ...(auditLog.userId ? { deletedBy: auditLog.userId } : {}), deletedAt: win },
        orderBy: { createdAt: 'asc' },
      });

  // Dispatches: deleting a Stock Out put its units back IN_STOCK. Restoring it must
  // mark those same units sold again — found by who/when the deletion touched them,
  // and only if nothing has happened to them since.
  const outProducts = [...new Set(outbound.map(t => t.productId))];
  const soldBack = !outbound.length ? [] : hasUnitIds
    ? await prisma.imeiInventory.findMany({ where: { id: { in: outbound.flatMap(t => t.unitIds ?? []) } } })
    : await prisma.imeiInventory.findMany({
        where: { isDeleted: false, status: 'IN_STOCK', stockOutTxnId: null, productId: { in: outProducts },
                 ...(auditLog.userId ? { updatedBy: auditLog.userId } : {}), updatedAt: win },
      });
  for (const pid of outProducts) {
    const need = outbound.filter(t => t.productId === pid).reduce((n, t) => n + Math.abs(t.quantity), 0);
    const mine = soldBack.filter(u => u.productId === pid);
    if (mine.some(u => u.isDeleted || u.status !== 'IN_STOCK')) {
      throw new BadRequestError(`Cannot restore: some units of this Stock Out (${mine.filter(u => u.status !== 'IN_STOCK' || u.isDeleted).slice(0, 5).map(u => u.imei1).join(', ')}) have been sold or removed since. Re-enter the dispatch instead.`);
    }
    if (mine.length && mine.length !== need) {
      throw new BadRequestError(`Cannot restore safely: the Stock Out had ${need} unit(s) of one product but ${mine.length} matching unit(s) were found. Re-enter the dispatch instead.`);
    }
  }
  // A received unit already back in stock under the same code (re-entered since) must not be duplicated.
  const codes = units.map(u => u.imei1);
  const live = codes.length ? await prisma.imeiInventory.findMany({
    where: { imei1: { in: codes }, isDeleted: false }, select: { imei1: true } }) : [];
  const liveSet = new Set(live.map(l => l.imei1));
  if (liveSet.size) {
    throw new BadRequestError(`Cannot restore: ${liveSet.size} unit(s) from this entry are already in stock again (${[...liveSet].slice(0, 5).join(', ')}). It looks like the entry was re-entered.`);
  }

  // The entry's date: received units carry the date the stock was entered for;
  // otherwise use when the lines were originally saved.
  const entryDate = units.length ? units[0].createdAt : txns.reduce((d, t) => t.createdAt < d ? t.createdAt : d, txns[0].createdAt);

  const names = new Map((await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, model: true } }))
    .map((p: any) => [p.id, p.model]));
  let restored: { product: string; qty: number; units: number }[];
  try {
  restored = await prisma.$transaction(async (tx) => {
    const unitPool = [...units];
    const soldPool = [...soldBack];
    const out: { product: string; qty: number; units: number }[] = [];
    for (const t of txns) {
      const move = await applyLedgerMovementTx(tx, {
        productId: t.productId, warehouseId: t.warehouseId, type: t.type as TransactionType,
        signedQty: t.quantity, vendorId: t.vendorId,
        referenceType: t.referenceType ?? 'RESTORE', referenceId: t.referenceId ?? auditLog.id,
        remarks: t.remarks ?? null, occurredAt: entryDate,
      } as any, actor);
      if (t.quantity > 0) {
        // Give this line back exactly as many of its own units as it received.
        const mine = unitPool.filter(u => u.productId === t.productId && u.warehouseId === t.warehouseId).slice(0, t.quantity);
        for (const u of mine) unitPool.splice(unitPool.indexOf(u), 1);
        if (mine.length) {
          await tx.imeiInventory.updateMany({
            where: { id: { in: mine.map(u => u.id) } },
            data: { isDeleted: false, deletedAt: null, deletedBy: null, stockInTxnId: move.transactionId, updatedBy: actor.id },
          });
        }
        out.push({ product: t.productId, qty: t.quantity, units: mine.length });
      } else {
        // Mark this dispatch's own units sold again and link them to it.
        const mine = soldPool.filter(u => u.productId === t.productId && u.warehouseId === t.warehouseId).slice(0, Math.abs(t.quantity));
        for (const u of mine) soldPool.splice(soldPool.indexOf(u), 1);
        if (mine.length) {
          await tx.imeiInventory.updateMany({
            where: { id: { in: mine.map(u => u.id) } },
            data: { status: 'SOLD', stockOutTxnId: move.transactionId, updatedBy: actor.id },
          });
        }
        out.push({ product: t.productId, qty: t.quantity, units: mine.length });
      }
    }
    for (const pid of productIds) {
      const wh = txns.find(t => t.productId === pid)!.warehouseId;
      // Restoring puts back exactly what existed before the deletion. A count that was
      // already off before is recorded as an alert, not used to block the restore.
      await assertConsistentTx(tx, pid, wh, true, { strict: false });
    }
    await writeAudit(tx, {
      userId: actor.id, action: 'CREATE', entityName: 'inventory_transactions', entityId: txnIds[0],
      oldValue: { restoredFromAuditId: auditLog.id },
      newValue: { restored: true, bulk: true, vendor: old.vendor ?? null, totalQty: total, products: old.products ?? null },
      ipAddress: actor.ip,
    });
    return out;
  }, { timeout: 120_000, maxWait: 20_000 });
  } catch (e: any) {
    // Say which product blocked it, in words the shop can act on.
    if (e?.code === 'INSUFFICIENT_STOCK') {
      const d = e.details ?? {};
      throw new BadRequestError(`Cannot restore: "${names.get(d.productId) ?? 'a product'}" has only ${d.available} in stock now, but this entry needs ${d.requested}. Some of it was sold or moved after the deletion.`);
    }
    throw e;
  }

  return { restored: true, auditId: auditLog.id, lines: restored.length, totalQty: total,
           unitsRestored: restored.reduce((n, r) => n + r.units, 0) };
}
