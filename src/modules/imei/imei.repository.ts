import { Prisma, ImeiStatus } from '@prisma/client';
import { mergeHistory, FlagRow, CarriedFlags } from './imei.history';
import { prisma } from '../../config/prisma';

export interface LockedImei {
  id: string;
  imei1: string;
  imei2: string | null;
  status: ImeiStatus;
  imeiType?: string;
  productId: string;
  warehouseId: string;
}

export const imeiRepository = {
  async createReceived(
    tx: Prisma.TransactionClient,
    productId: string,
    warehouseId: string,
    imeis: { imei1: string; imei2?: string | null; serialNo?: string | null; imeiType?: string }[],
    createdBy: string,
    vendorId?: string,
    stockInTxnId?: string,
    occurredAt?: Date,
  ) {
    // Editing a stock-in entry soft-deletes its IMEI rows and re-creates them.
    // Swipe/activation state lives on those rows, so without carrying it over
    // an unrelated edit silently wipes months of activation history. Look up
    // the most recent soft-deleted row per IMEI and restore its flags.
    // Every deleted generation is read, not just the newest: an earlier edit
    // may already have produced a generation without the flags, and copying
    // only that one would pass the loss on while the real history sat a
    // generation further back. See mergeHistory.
    const prior = await tx.imeiInventory.findMany({
      where: { imei1: { in: imeis.map(i => i.imei1) }, isDeleted: true },
      select: { imei1: true, swiped: true, swipedAt: true, activated: true, activatedAt: true, updatedAt: true },
    });
    const gens = new Map<string, FlagRow[]>();
    for (const p of prior) {
      if (!gens.has(p.imei1)) gens.set(p.imei1, []);
      gens.get(p.imei1)!.push(p);
    }
    const priorByImei = new Map<string, CarriedFlags>();
    for (const [k, rows] of gens) priorByImei.set(k, mergeHistory(rows));

    return tx.imeiInventory.createMany({
      data: imeis.map((i) => {
        const p = priorByImei.get(i.imei1);
        return {
          productId,
          warehouseId,
          imei1: i.imei1,
          imei2: i.imei2 ?? null,
          serialNo: i.serialNo ?? null,
          imeiType: i.imeiType ?? 'NIL',
          status: ImeiStatus.IN_STOCK,
          supplierId: vendorId ?? null,
          stockInTxnId: stockInTxnId ?? null,
          swiped: p?.swiped ?? false,
          swipedAt: p?.swipedAt ?? null,
          activated: p?.activated ?? false,
          activatedAt: p?.activatedAt ?? null,
          createdBy,
          // Use the backdated timestamp so the unit appears under the correct
          // day in the IMEI Tracker and the Product History.
          ...(occurredAt ? { createdAt: occurredAt } : {}),
        };
      }),
    });
  },

  // Row-locks the given IMEIs FOR UPDATE so concurrent dispatches can't double-sell.
  lockByImei1(tx: Prisma.TransactionClient, imei1List: string[]) {
    return tx.$queryRaw<LockedImei[]>`
      SELECT "id", "imei1", "imei2", "status", "imeiType", "productId", "warehouseId"
      FROM imei_inventory
      WHERE "imei1" IN (${Prisma.join(imei1List)}) AND "isDeleted" = false
      FOR UPDATE`;
  },

  setStatus(tx: Prisma.TransactionClient, ids: string[], status: ImeiStatus, updatedBy: string) {
    return tx.imeiInventory.updateMany({ where: { id: { in: ids } }, data: { status, updatedBy } });
  },

  moveWarehouse(tx: Prisma.TransactionClient, ids: string[], toWarehouseId: string, updatedBy: string) {
    return tx.imeiInventory.updateMany({
      where: { id: { in: ids } },
      data: { warehouseId: toWarehouseId, updatedBy },
    });
  },

  countInStock(tx: Prisma.TransactionClient, productId: string, warehouseId: string) {
    return tx.imeiInventory.count({
      where: { productId, warehouseId, status: ImeiStatus.IN_STOCK, isDeleted: false },
    });
  },

  findByImei1(imei1: string) {
    // A unit is found by its IMEI or, for devices that have both, its serial.
    return prisma.imeiInventory.findFirst({
      // Case-insensitive: the serial may be scanned with caps lock on or off.
      where: { isDeleted: false, OR: [
        { imei1: { equals: imei1.trim(), mode: 'insensitive' } },
        { serialNo: { equals: imei1.trim(), mode: 'insensitive' } },
      ] },
      include: {
        product: { select: { id: true, ean: true, sku: true, model: true, brand: true } },
        warehouse: { select: { id: true, name: true, code: true } },
      },
    });
  },

  list(params: {
    status?: ImeiStatus; productId?: string; warehouseId?: string; search?: string;
    swiped?: boolean; activated?: boolean; imeiType?: string; brand?: string;
    categoryId?: string;
    skip: number; take: number;
  }) {
    // brand and categoryId both filter through the related product, so they
    // must build ONE combined `product` clause — two separate `product: {...}`
    // entries in the same object would silently overwrite each other and only
    // the last-applied filter would actually take effect.
    const productFilter: Prisma.ProductWhereInput = {
      ...(params.brand ? { brand: { equals: params.brand, mode: 'insensitive' } } : {}),
      ...(params.categoryId ? { categoryId: params.categoryId } : {}),
    };

    const where: Prisma.ImeiInventoryWhereInput = {
      isDeleted: false,
      ...(params.status    ? { status:    params.status    } : {}),
      ...(params.imeiType  ? { imeiType:  params.imeiType  } : {}),
      ...(params.swiped    !== undefined ? { swiped:    params.swiped    } : {}),
      ...(params.activated !== undefined ? { activated: params.activated } : {}),
      ...(params.productId ? { productId: params.productId } : {}),
      ...(params.warehouseId ? { warehouseId: params.warehouseId } : {}),
      ...(Object.keys(productFilter).length ? { product: productFilter } : {}),
      ...(params.search ? (() => {
        const words = params.search.trim().split(/\s+/).filter(Boolean);
        if (words.length <= 1) {
          // Small and capital letters are the same: a serial saved as "…b51868e…" is found
          // by "…B51868E…" (accessory serials are stored in imei1 as they were scanned).
          const w = words[0] ?? '';
          return { OR: [
            { imei1: { contains: w, mode: 'insensitive' } },
            { imei2: { contains: w, mode: 'insensitive' } },
            { serialNo: { contains: w, mode: 'insensitive' } },
            { product: { ean: { contains: w } } },
            { product: { model: { contains: w, mode: 'insensitive' } } },
            { product: { brand: { contains: w, mode: 'insensitive' } } },
          ]};
        }
        // Multi-word: product model must contain ALL words
        return { AND: words.map((w: string) => ({ OR: [
          { imei1: { contains: w, mode: 'insensitive' } },
          { imei2: { contains: w, mode: 'insensitive' } },
          { serialNo: { contains: w, mode: 'insensitive' } },
          { product: { model: { contains: w, mode: 'insensitive' } } },
          { product: { brand: { contains: w, mode: 'insensitive' } } },
        ]}))};
      })() : {}),
    };
    return prisma.$transaction([
      prisma.imeiInventory.findMany({
        where,
        include: {
          product: { select: { ean: true, model: true, brand: true, categoryId: true } },
          warehouse: { select: { name: true } },
          supplier: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: params.skip,
        take: params.take,
      }),
      prisma.imeiInventory.count({ where }),
    ]);
  },
};
