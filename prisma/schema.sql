-- Full schema — compatible with Supabase transaction pooler (no dollar-quoting)
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ENUMS (simple IF NOT EXISTS via cast trick)
CREATE TYPE "TransactionType" AS ENUM ('OPENING','STOCK_IN','STOCK_OUT','MARKETPLACE_DISPATCH','RETURN','CANCELLATION','TRANSFER_IN','TRANSFER_OUT','ADJUSTMENT');
CREATE TYPE "ImeiStatus" AS ENUM ('IN_STOCK','SOLD','RETURNED','OPEN_BOX','DAMAGED','CANCELLED','BLOCKED');

-- DEMO, SERVICE and LOST were offered as options in the Change Status dropdown
-- but were never added to this enum, so selecting either of them failed
-- outright. Added individually — Postgres requires one ALTER TYPE ADD VALUE
-- statement per new value, and each is IF NOT EXISTS so this file stays safe
-- to re-run.
ALTER TYPE "ImeiStatus" ADD VALUE IF NOT EXISTS 'DEMO';
ALTER TYPE "ImeiStatus" ADD VALUE IF NOT EXISTS 'SERVICE';
ALTER TYPE "ImeiStatus" ADD VALUE IF NOT EXISTS 'LOST';
CREATE TYPE "Marketplace" AS ENUM ('AMAZON','FLIPKART','JIOMART','PRIME','OTHER');
CREATE TYPE "MarketplaceOrderStatus" AS ENUM ('PENDING','CONFIRMED','DISPATCHED','DELIVERED','CANCELLED','RETURNED');
CREATE TYPE "OpenBoxGrade" AS ENUM ('A','B','C','D');
CREATE TYPE "ReportType" AS ENUM ('STOCK_IN','STOCK_OUT','VENDOR','MARKETPLACE','IMEI','PROFIT','OPEN_BOX','INVENTORY_VALUATION','DEAD_STOCK','LOW_STOCK');
CREATE TYPE "ReportStatus" AS ENUM ('QUEUED','PROCESSING','COMPLETED','FAILED');
CREATE TYPE "ImportType" AS ENUM ('STOCK_IN','STOCK_OUT','PRODUCTS','IMEI','VENDORS');
CREATE TYPE "ImportStatus" AS ENUM ('PENDING','VALIDATING','PARTIAL','COMPLETED','REJECTED');
CREATE TYPE "AuditAction" AS ENUM ('CREATE','UPDATE','DELETE','RESTORE','LOGIN','EXPORT','IMPORT');
CREATE TYPE "NotificationType" AS ENUM ('LOW_STOCK','DEAD_STOCK','IMPORT_DONE','EXPORT_DONE','SYSTEM');

-- TABLES
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  email TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "lastLoginAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  code TEXT NOT NULL UNIQUE,
  description TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- These two tables hold every role assignment and every granted permission.
-- They were previously DROPped and recreated on each deploy, which ran on every
-- Render restart — so an admin's grants and staff role assignments vanished a
-- few hours after being set. Create-if-absent only: this file runs constantly
-- and must never destroy live data.
CREATE TABLE IF NOT EXISTS "_UserRoles" (
  "A" TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  "B" TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE("A","B")
);

CREATE TABLE IF NOT EXISTS "_RolePermissions" (
  "A" TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  "B" TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  UNIQUE("A","B")
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT NOT NULL REFERENCES users(id),
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "revokedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS "replacedByHash" TEXT;

-- Per-unit sale/return history. A unit's stockOutTxnId only remembers its
-- CURRENT sale, so once it is returned and sold again the earlier sale would
-- vanish from Product History. Each return records the sale it undoes (SOLD)
-- and the return itself (RETURNED), keyed by the transaction involved, so
-- every movement can still show which units it covered.
CREATE TABLE IF NOT EXISTS imei_events (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "imeiId" TEXT NOT NULL,
  imei1 TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "txnId" TEXT,
  "createdBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_imei_events_txn ON imei_events("txnId");
CREATE INDEX IF NOT EXISTS idx_imei_events_imei ON imei_events("imeiId");

-- Tablets carry both an IMEI and a serial number and both are needed. Until
-- now a row with both saved only the IMEI and silently dropped the serial.
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "serialNo" TEXT;
CREATE INDEX IF NOT EXISTS idx_imei_serial_no ON imei_inventory("serialNo");

-- Lookups compare codes in lower case (a serial scanned with caps lock off must
-- still find the unit saved in capitals), these keep that from scanning the table.
CREATE INDEX IF NOT EXISTS idx_imei_lower_imei1 ON imei_inventory (lower(imei1)) WHERE "isDeleted" = false;
CREATE INDEX IF NOT EXISTS idx_imei_lower_serial ON imei_inventory (lower("serialNo")) WHERE "isDeleted" = false;



CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT NOT NULL REFERENCES users(id),
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "usedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS login_audits (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT REFERENCES users(id),
  email TEXT NOT NULL,
  success BOOLEAN NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_categories (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  "parentId" TEXT REFERENCES product_categories(id),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS vendors (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  "contactPerson" TEXT,
  phone TEXT,
  email TEXT,
  gstin TEXT,
  address TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS warehouses (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  address TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  ean TEXT NOT NULL,
  sku TEXT NOT NULL,
  model TEXT NOT NULL,
  brand TEXT NOT NULL,
  "categoryId" TEXT REFERENCES product_categories(id),
  description TEXT,
  "costPrice" NUMERIC(12,2) NOT NULL,
  "sellingPrice" NUMERIC(12,2) NOT NULL,
  "gstRate" NUMERIC(5,2) NOT NULL DEFAULT 0,
  "hsnCode" TEXT,
  "vendorId" TEXT REFERENCES vendors(id),
  "imeiRequired" BOOLEAN NOT NULL DEFAULT false,
  "serialRequired" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS stock_locations (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "warehouseId" TEXT NOT NULL REFERENCES warehouses(id),
  "binCode" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT,
  UNIQUE("warehouseId","binCode")
);

CREATE TABLE IF NOT EXISTS inventory_transactions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT NOT NULL REFERENCES products(id),
  "warehouseId" TEXT NOT NULL REFERENCES warehouses(id),
  type "TransactionType" NOT NULL,
  quantity INTEGER NOT NULL,
  "unitCost" NUMERIC(12,2),
  "vendorId" TEXT REFERENCES vendors(id),
  "referenceType" TEXT,
  "referenceId" TEXT,
  remarks TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT
);

CREATE TABLE IF NOT EXISTS stock_levels (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT NOT NULL REFERENCES products(id),
  "warehouseId" TEXT NOT NULL REFERENCES warehouses(id),
  quantity INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE("productId","warehouseId")
);

CREATE TABLE IF NOT EXISTS imei_inventory (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT NOT NULL REFERENCES products(id),
  "warehouseId" TEXT NOT NULL REFERENCES warehouses(id),
  imei1 TEXT NOT NULL,
  imei2 TEXT,
  status "ImeiStatus" NOT NULL DEFAULT 'IN_STOCK',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS open_box_inventory (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT NOT NULL REFERENCES products(id),
  imei TEXT,
  grade "OpenBoxGrade" NOT NULL,
  "testingNotes" TEXT,
  remarks TEXT,
  images TEXT[] DEFAULT '{}',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS marketplace_orders (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  marketplace "Marketplace" NOT NULL,
  "orderNumber" TEXT NOT NULL,
  "shipmentNumber" TEXT,
  status "MarketplaceOrderStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT,
  UNIQUE(marketplace,"orderNumber")
);

CREATE TABLE IF NOT EXISTS marketplace_order_items (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "orderId" TEXT NOT NULL REFERENCES marketplace_orders(id),
  sku TEXT NOT NULL,
  ean TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  imei TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS returns (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "orderId" TEXT REFERENCES marketplace_orders(id),
  "productId" TEXT,
  imei TEXT,
  quantity INTEGER NOT NULL,
  reason TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS cancellations (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "orderId" TEXT NOT NULL UNIQUE REFERENCES marketplace_orders(id),
  reason TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT,
  action "AuditAction" NOT NULL,
  "entityName" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "oldValue" JSONB,
  "newValue" JSONB,
  "ipAddress" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS report_exports (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  type "ReportType" NOT NULL,
  status "ReportStatus" NOT NULL DEFAULT 'QUEUED',
  params JSONB,
  "filePath" TEXT,
  "requestedBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS import_logs (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  type "ImportType" NOT NULL,
  status "ImportStatus" NOT NULL DEFAULT 'PENDING',
  "fileName" TEXT NOT NULL,
  "totalRows" INTEGER NOT NULL DEFAULT 0,
  "successRows" INTEGER NOT NULL DEFAULT 0,
  "failedRows" INTEGER NOT NULL DEFAULT 0,
  errors JSONB,
  "importedBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT,
  type "NotificationType" NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  "isRead" BOOLEAN NOT NULL DEFAULT false,
  meta JSONB,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- Fix tables created in earlier runs without timestamp defaults
-- Links a dispatched unit to the transaction that sold it. Matching by time
-- window breaks as soon as an entry is backdated, which left the edit screen
-- and the per-entry export showing no IMEIs at all for Stock Out.
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "stockOutTxnId" TEXT;
CREATE INDEX IF NOT EXISTS idx_imei_stock_out_txn ON imei_inventory("stockOutTxnId");

ALTER TABLE permissions ALTER COLUMN "updatedAt" SET DEFAULT now();
ALTER TABLE permissions ALTER COLUMN "createdAt" SET DEFAULT now();
ALTER TABLE roles ALTER COLUMN "updatedAt" SET DEFAULT now();
ALTER TABLE roles ALTER COLUMN "createdAt" SET DEFAULT now();
ALTER TABLE users ALTER COLUMN "updatedAt" SET DEFAULT now();
ALTER TABLE users ALTER COLUMN "createdAt" SET DEFAULT now();

-- INDEXES
CREATE INDEX IF NOT EXISTS ix_users_email ON users(email);
CREATE INDEX IF NOT EXISTS ix_users_deleted ON users("isDeleted");
CREATE INDEX IF NOT EXISTS ix_products_ean ON products(ean);
CREATE INDEX IF NOT EXISTS ix_products_sku ON products(sku);
CREATE INDEX IF NOT EXISTS ix_products_brand ON products(brand);
CREATE INDEX IF NOT EXISTS ix_products_deleted ON products("isDeleted");
CREATE INDEX IF NOT EXISTS ix_inv_txn_product_wh ON inventory_transactions("productId","warehouseId");
CREATE INDEX IF NOT EXISTS ix_inv_txn_type ON inventory_transactions(type);
CREATE INDEX IF NOT EXISTS ix_inv_txn_created ON inventory_transactions("createdAt");
CREATE INDEX IF NOT EXISTS ix_imei_product ON imei_inventory("productId");
CREATE INDEX IF NOT EXISTS ix_imei_status ON imei_inventory(status);
CREATE INDEX IF NOT EXISTS ix_imei_imei1 ON imei_inventory(imei1);
CREATE INDEX IF NOT EXISTS ix_imei_pwh_status ON imei_inventory("productId","warehouseId",status);
CREATE INDEX IF NOT EXISTS ix_audit_entity ON audit_logs("entityName","entityId");
CREATE INDEX IF NOT EXISTS ix_audit_user ON audit_logs("userId");
CREATE INDEX IF NOT EXISTS ix_login_email ON login_audits(email);
CREATE INDEX IF NOT EXISTS ix_notif_user ON notifications("userId","isRead");

-- UNIQUE PARTIAL INDEXES (soft-delete safe)
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email ON users(email) WHERE "isDeleted" = false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_ean ON products(ean) WHERE "isDeleted" = false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_sku ON products(sku) WHERE "isDeleted" = false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_imei_imei1 ON imei_inventory(imei1) WHERE "isDeleted" = false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_imei_imei2 ON imei_inventory(imei2) WHERE "isDeleted" = false AND imei2 IS NOT NULL;

-- CONSTRAINTS
ALTER TABLE stock_levels DROP CONSTRAINT IF EXISTS chk_stock_nonneg;
ALTER TABLE stock_levels ADD CONSTRAINT chk_stock_nonneg CHECK (quantity >= 0);

-- ProductStatus enum
CREATE TYPE "ProductStatus" AS ENUM ('ACTIVE','INACTIVE','DISCONTINUED','OPEN_BOX_ONLY','BLOCKED');

-- Brand master table
CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMPTZ,
  "deletedBy" TEXT
);

-- Product attributes (dynamic key-value)
CREATE TABLE IF NOT EXISTS product_attributes (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE("productId", key)
);

-- Saved views
CREATE TABLE IF NOT EXISTS saved_views (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT NOT NULL,
  name TEXT NOT NULL,
  filters JSONB NOT NULL DEFAULT '{}',
  columns JSONB NOT NULL DEFAULT '[]',
  "sortBy" TEXT,
  "sortDir" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Add new columns to products table
ALTER TABLE products ADD COLUMN IF NOT EXISTS "brandId" TEXT REFERENCES brands(id);
ALTER TABLE products ADD COLUMN IF NOT EXISTS status "ProductStatus" NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE products ADD COLUMN IF NOT EXISTS images TEXT[] DEFAULT '{}';
ALTER TABLE products ADD COLUMN IF NOT EXISTS "minStock" INTEGER NOT NULL DEFAULT 0;

-- New indexes
CREATE INDEX IF NOT EXISTS ix_products_brandid ON products("brandId");
CREATE INDEX IF NOT EXISTS ix_products_status ON products(status);
CREATE INDEX IF NOT EXISTS ix_brands_name ON brands(name);
CREATE INDEX IF NOT EXISTS ix_product_attrs ON product_attributes("productId");


-- ════════════════════════════════════════════════════════════════
-- ADD MISSING COLUMNS (safe to re-run — IF NOT EXISTS prevents errors)
-- ════════════════════════════════════════════════════════════════

-- Vendor: normalizedName (dedup key), state, notes
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "normalizedName" TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS notes TEXT;

-- IMEI Inventory: type tracking, swiped flag, supplier link
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "imeiType" TEXT NOT NULL DEFAULT 'NIL';
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS swiped BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "supplierId" TEXT;
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "purchaseDate" TIMESTAMPTZ;
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "invoiceNo" TEXT;

-- inventory_transactions: soft-delete columns (for dashboard delete)
ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS "isDeleted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMPTZ;
ALTER TABLE inventory_transactions ADD COLUMN IF NOT EXISTS "deletedBy" TEXT;

-- Backfill: set normalizedName for existing vendors where it is null
UPDATE vendors 
SET "normalizedName" = lower(regexp_replace(trim(name), '\s+', '', 'g'))
WHERE "normalizedName" IS NULL;

-- imei_inventory: swipedAt timestamp for tracking when IMEI was swiped
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "swipedAt" TIMESTAMPTZ;

-- imei_inventory: stockInTxnId — permanent link to the InventoryTransaction that created this IMEI
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "stockInTxnId" TEXT REFERENCES inventory_transactions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS imei_inventory_stock_in_txn_id ON imei_inventory("stockInTxnId");

-- brands: add imeiRequired and srnoRequired columns
ALTER TABLE brands ADD COLUMN IF NOT EXISTS "imeiRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS "srnoRequired" BOOLEAN NOT NULL DEFAULT false;

-- Pre-populate brand IMEI/SrNo requirements from brand configuration
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Amazon';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Apple';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Bang & Olufsen';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Google';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Harman Kardon';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Honor';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Infinity';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Infinix';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='JBL';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Lenovo';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='LG';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Marshall';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Micromax';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Motorola';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Nokia';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Nothing';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='OnePlus';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='OPPO';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Poco';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Realme';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Samsung';
UPDATE brands SET "imeiRequired"=false, "srnoRequired"=true WHERE name='Sennheiser';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Tecno';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=false WHERE name='Videocon';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Vivo';
UPDATE brands SET "imeiRequired"=true, "srnoRequired"=true WHERE name='Xiaomi';

-- imei_inventory: activated + activatedAt (unit demo'd/activated by customer)
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "activated"   BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE imei_inventory ADD COLUMN IF NOT EXISTS "activatedAt" TIMESTAMPTZ;

-- ── Market Price Watch (admin-only) ─────────────────────────────────────────

CREATE TABLE IF NOT EXISTS price_watch_items (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "productId" TEXT REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  brand TEXT,
  variant TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  active BOOLEAN NOT NULL DEFAULT true,
  dismissed BOOLEAN NOT NULL DEFAULT false,
  priority BOOLEAN NOT NULL DEFAULT false,
  requested BOOLEAN NOT NULL DEFAULT false,
  "lastRefreshedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS price_watch_items_product_uq ON price_watch_items("productId") WHERE "productId" IS NOT NULL;

-- One product-page URL per item per store. lockedByUser = the admin pasted or
-- confirmed it, so automatic discovery never replaces it.
CREATE TABLE IF NOT EXISTS price_watch_links (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "itemId" TEXT NOT NULL REFERENCES price_watch_items(id) ON DELETE CASCADE,
  store TEXT NOT NULL,
  url TEXT,
  "lockedByUser" BOOLEAN NOT NULL DEFAULT false,
  "notListed" BOOLEAN NOT NULL DEFAULT false,
  "discoveredAt" TIMESTAMPTZ,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE("itemId", store)
);

-- Every fetch result is kept (90 days) so price movement can be charted.
CREATE TABLE IF NOT EXISTS price_snapshots (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "itemId" TEXT NOT NULL REFERENCES price_watch_items(id) ON DELETE CASCADE,
  store TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL,
  price NUMERIC(12,2),
  mrp NUMERIC(12,2),
  "inStock" BOOLEAN,
  title TEXT,
  offers JSONB NOT NULL DEFAULT '[]'::jsonb,
  "effectivePrice" NUMERIC(12,2),
  "bestOffer" TEXT,
  "priceText" TEXT,
  notes TEXT,
  method TEXT,
  "fetchedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS price_snapshots_item_store_time ON price_snapshots("itemId", store, "fetchedAt" DESC);
-- Latest good reading per product and store (Market Prices list, price drops): skips failed readings.
CREATE INDEX IF NOT EXISTS price_snapshots_good_item_store_time ON price_snapshots("itemId", store, "fetchedAt" DESC) WHERE status IN ('ok','suspect');

CREATE TABLE IF NOT EXISTS price_watch_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ── Brand name clean-up (idempotent, runs on every boot) ──────────────────
-- The IMEI Tracker / Stock Report brand filters are built from the brand text
-- on each product. A stray trailing space, non-breaking space or invisible
-- character made the same brand appear twice (e.g. "JBL" and "JBL ").
UPDATE products SET brand = btrim(regexp_replace(translate(brand, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g')) WHERE brand <> btrim(regexp_replace(translate(brand, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g'));
UPDATE brands v SET "isDeleted" = true, "deletedAt" = now()
  FROM brands c
  WHERE v.id <> c.id AND v."isDeleted" = false AND c."isDeleted" = false
    AND v.name <> btrim(regexp_replace(translate(v.name, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g')) AND c.name = btrim(regexp_replace(translate(v.name, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g'));
UPDATE brands SET name = btrim(regexp_replace(translate(name, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g')), "updatedAt" = now()
  WHERE name <> btrim(regexp_replace(translate(name, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g'))
    AND NOT EXISTS (SELECT 1 FROM brands c WHERE c.name = btrim(regexp_replace(translate(brands.name, chr(160)||chr(8203)||chr(8204)||chr(8205)||chr(65279), ' '), '[[:space:]]+', ' ', 'g')));
UPDATE products p SET brand = b.name, "brandId" = b.id
  FROM brands b
  WHERE b."isDeleted" = false AND lower(p.brand) = lower(b.name)
    AND (p.brand <> b.name OR p."brandId" IS DISTINCT FROM b.id)
    AND NOT EXISTS (SELECT 1 FROM brands b2 WHERE b2.id <> b.id AND b2."isDeleted" = false AND lower(b2.name) = lower(b.name));

-- ── Specifications tab ────────────────────────────────────────────────────
-- One row per model+variant (colour ignored): specs are fetched once and kept.
CREATE TABLE IF NOT EXISTS spec_entries (
  key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  brand TEXT,
  "categoryName" TEXT,
  specs JSONB NOT NULL DEFAULT '{}'::jsonb,
  sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'PENDING',
  error TEXT,
  "sourceUrl" TEXT,
  manual BOOLEAN NOT NULL DEFAULT false,
  "fetchedAt" TIMESTAMPTZ,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedBy" TEXT
);
-- Price shown on the specs sheet. Separate from the product's cost price.
CREATE TABLE IF NOT EXISTS spec_prices (
  "productId" TEXT PRIMARY KEY,
  price NUMERIC(12,2) NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedBy" TEXT
);
-- Columns for categories without a built-in template (suggested once, then kept).
CREATE TABLE IF NOT EXISTS spec_templates (
  "categoryName" TEXT PRIMARY KEY,
  fields JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ── Serial tracking follows the units (idempotent) ─────────────────────────
-- A product whose units were stocked in with serial numbers is serial-tracked:
-- Stock In / Stock Out then ask for the serial of every unit, so the serials
-- and the stock count can't drift apart again.
UPDATE products p SET "serialRequired" = true
  WHERE p."isDeleted" = false AND p."imeiRequired" = false AND p."serialRequired" = false
    AND EXISTS (SELECT 1 FROM imei_inventory u WHERE u."productId" = p.id AND u."isDeleted" = false);


-- ── Market Prices by variant (colours merged) ─────────────────────────────
ALTER TABLE price_watch_items ADD COLUMN IF NOT EXISTS "groupKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS price_watch_items_group_uq ON price_watch_items("groupKey") WHERE "groupKey" IS NOT NULL;
CREATE TABLE IF NOT EXISTS price_watch_group_products (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  "itemId" TEXT NOT NULL REFERENCES price_watch_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS price_watch_group_products_item ON price_watch_group_products("itemId");

-- Offer lines as shown on the store page, kept with each result (to check offers).
ALTER TABLE price_snapshots ADD COLUMN IF NOT EXISTS "offerRaw" TEXT;
-- Delivery pincode the price was read for. Flipkart's price depends on it: without a location it
-- shows the cheapest seller anywhere in India, who may not deliver to the showroom's pincode.
ALTER TABLE price_snapshots ADD COLUMN IF NOT EXISTS pincode TEXT;

-- Festival calendar for the ERP's festive look, read from Drik Panchang (one row per event per day).
CREATE TABLE IF NOT EXISTS festive_events (
  day DATE NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  href TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (day, name)
);
CREATE TABLE IF NOT EXISTS festive_sync (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pages the admin removed as wrong for a product: never picked for it again.
CREATE TABLE IF NOT EXISTS price_watch_rejected (
  "itemId" TEXT NOT NULL,
  store TEXT NOT NULL,
  url TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("itemId", store, url)
);

-- When a spec entry was last re-checked in the background (for a real source, or by a newer parser).
ALTER TABLE spec_entries ADD COLUMN IF NOT EXISTS "checkedAt" TIMESTAMPTZ;

-- ── Shopify sync (admin-only) ─────────────────────────────────────────────
-- Tokens are AES-GCM encrypted by the server before they are stored here.
CREATE TABLE IF NOT EXISTS shopify_auth (
  shop TEXT PRIMARY KEY,
  "accessToken" TEXT NOT NULL,
  "refreshToken" TEXT,
  "expiresAt" TIMESTAMPTZ,
  "refreshExpiresAt" TIMESTAMPTZ,
  scope TEXT NOT NULL DEFAULT '',
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One ERP product is one Shopify variant, confirmed by the admin. Nothing unlinked is ever touched.
CREATE TABLE IF NOT EXISTS shopify_links (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  shop TEXT NOT NULL,
  "variantId" TEXT NOT NULL,
  "inventoryItemId" TEXT NOT NULL,
  "shopifyProductId" TEXT NOT NULL,
  "variantName" TEXT,
  "syncStock" BOOLEAN NOT NULL DEFAULT true,
  "syncPrice" BOOLEAN NOT NULL DEFAULT true,
  "linkedBy" TEXT,
  "linkedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS shopify_links_variant_uq ON shopify_links(shop, "variantId");
-- Other ERP products that are the same phone as a linked website item (another EAN): their stock is
-- added to the website quantity, and the price follows the linked product.
CREATE TABLE IF NOT EXISTS shopify_link_extras (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  shop TEXT NOT NULL,
  "variantId" TEXT NOT NULL,
  "linkedBy" TEXT,
  "linkedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shopify_link_extras_variant ON shopify_link_extras(shop, "variantId");
-- Brand → which store's price the website follows (amazon, flipkart, reliance, croma, official).
CREATE TABLE IF NOT EXISTS shopify_price_rules (
  "brandKey" TEXT PRIMARY KEY,
  brand TEXT NOT NULL,
  store TEXT NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedBy" TEXT
);
CREATE TABLE IF NOT EXISTS shopify_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every planned or made change, kept 90 days. dry = only planned (dry run).
CREATE TABLE IF NOT EXISTS shopify_sync_log (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "runId" TEXT NOT NULL,
  kind TEXT NOT NULL,
  "productId" TEXT,
  "variantId" TEXT,
  name TEXT,
  "oldValue" TEXT,
  "newValue" TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  dry BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shopify_sync_log_time ON shopify_sync_log("createdAt" DESC);
CREATE INDEX IF NOT EXISTS shopify_sync_log_run ON shopify_sync_log("runId");
-- Price changes that broke a safety rule wait here for the admin.
CREATE TABLE IF NOT EXISTS shopify_price_holds (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  "currentPrice" NUMERIC(12,2),
  "proposedPrice" NUMERIC(12,2) NOT NULL,
  store TEXT NOT NULL,
  reason TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE shopify_price_holds ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';

-- New website listings built from the store page the brand's price rule points at.
CREATE TABLE IF NOT EXISTS shopify_listing_jobs (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "itemId" TEXT NOT NULL REFERENCES price_watch_items(id) ON DELETE CASCADE,
  shop TEXT NOT NULL,
  store TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  page JSONB,
  "shopifyProductId" TEXT,
  "requestedBy" TEXT,
  "leasedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS shopify_listing_jobs_item_uq ON shopify_listing_jobs("itemId", shop);
-- One website listing per model (all colours and RAM/storage variants).
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS "familyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS shopify_listing_jobs_family_uq ON shopify_listing_jobs("familyKey", shop) WHERE "familyKey" IS NOT NULL;
-- Prices that need an admin's yes before the listing is made (below cost / above MRP), and the ones they accepted
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS approval JSONB;
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS "allowed" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS "approvedBy" TEXT;
-- Store pages already tried for a listing (it moves to the next store's page when one gives no listing) and why each failed
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS tried TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shopify_listing_jobs ADD COLUMN IF NOT EXISTS history TEXT;
-- An admin checked a "Check link" warning and said the link is right (only for that website variant)
ALTER TABLE shopify_links ADD COLUMN IF NOT EXISTS "verifiedVariantId" TEXT;
ALTER TABLE shopify_links ADD COLUMN IF NOT EXISTS "verifiedBy" TEXT;
ALTER TABLE shopify_links ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMPTZ;
-- What started each change on the website (automatic after a stock movement, the 3-minute check, a Fix, an approval…)
ALTER TABLE shopify_sync_log ADD COLUMN IF NOT EXISTS "trigger" TEXT;
-- MRP shown on the store page the held price came from (used as the website MRP when the new price is above the ERP MRP)
ALTER TABLE shopify_price_holds ADD COLUMN IF NOT EXISTS "storeMrp" NUMERIC(12,2);
-- When this exact price was first proposed (createdAt = last time it was checked)
ALTER TABLE shopify_price_holds ADD COLUMN IF NOT EXISTS "firstAt" TIMESTAMPTZ;
-- Selling below cost, said OK to by the admin: at this website price and this cost. Asked again
-- when the price goes lower or the cost goes up.
CREATE TABLE IF NOT EXISTS shopify_below_cost_ok (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  price NUMERIC(12,2) NOT NULL,
  cost NUMERIC(12,2) NOT NULL,
  "okAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "okBy" TEXT
);
-- Last price and stock seen on Shopify per variant: a difference the ERP didn't make is a change made on Shopify (by hand or an order)
CREATE TABLE IF NOT EXISTS shopify_variant_state (
  "variantId" TEXT PRIMARY KEY,
  shop TEXT NOT NULL,
  price NUMERIC(12,2),
  available INTEGER,
  "seenAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shopify_sync_log_live ON shopify_sync_log("createdAt" DESC) WHERE dry = false AND status IN ('applied', 'failed', 'held');

-- ── Amazon sync (admin-only) ──────────────────────────────────────────────
-- Amazon keys are NOT stored here, they live only in the server's environment.
-- One ERP product is one Amazon SKU, confirmed by the admin. Nothing unlinked is ever touched.
CREATE TABLE IF NOT EXISTS amazon_links (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  asin TEXT,
  name TEXT,
  "syncStock" BOOLEAN NOT NULL DEFAULT true,
  "linkedBy" TEXT,
  "linkedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS amazon_links_sku_uq ON amazon_links(sku);
CREATE TABLE IF NOT EXISTS amazon_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every planned or sent stock change. dry = only planned (dry run).
CREATE TABLE IF NOT EXISTS amazon_sync_log (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "runId" TEXT NOT NULL,
  "productId" TEXT,
  sku TEXT,
  name TEXT,
  "oldValue" INTEGER,
  "newValue" INTEGER,
  status TEXT NOT NULL,
  reason TEXT,
  dry BOOLEAN NOT NULL DEFAULT true,
  "createdBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_sync_log_time ON amazon_sync_log("createdAt" DESC);
CREATE INDEX IF NOT EXISTS amazon_sync_log_run ON amazon_sync_log("runId");

-- Your Amazon listings, from the All Listings report or Amazon's API
CREATE TABLE IF NOT EXISTS amazon_listings (
  sku TEXT PRIMARY KEY,
  asin TEXT,
  ean TEXT,
  name TEXT NOT NULL,
  price NUMERIC(12,2),
  quantity INTEGER,
  channel TEXT NOT NULL DEFAULT 'fba',
  status TEXT,
  "fbaAvailable" INTEGER,
  "fbaInbound" INTEGER,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- May this brand be sold? Set by hand, or worked out from Amazon's own answers per product page
CREATE TABLE IF NOT EXISTS amazon_brands (
  "brandKey" TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  note TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  "checkedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- FBA shipments made from the ERP. step says how far Amazon's process has got
CREATE TABLE IF NOT EXISTS amazon_shipments (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  warehouse TEXT NOT NULL,
  items JSONB NOT NULL,
  boxes JSONB NOT NULL DEFAULT '[]',
  step TEXT NOT NULL DEFAULT 'draft',
  state JSONB NOT NULL DEFAULT '{}',
  problem TEXT,
  "createdBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_shipments_time ON amazon_shipments("createdAt" DESC);

-- Sign-in security: one row per person with their authenticator app and the date
-- their password was last chosen under the 12-character rule. The secret is stored
-- encrypted and recovery codes only as hashes.
CREATE TABLE IF NOT EXISTS user_security (
  "userId" TEXT PRIMARY KEY,
  "totpSecret" TEXT,
  "pendingSecret" TEXT,
  "mfaEnabledAt" TIMESTAMPTZ,
  "lastStep" BIGINT NOT NULL DEFAULT 0,
  "recoveryCodes" JSONB NOT NULL DEFAULT '[]',
  "failedCodes" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMPTZ,
  "passwordChangedAt" TIMESTAMPTZ,
  "oldPasswords" JSONB NOT NULL DEFAULT '[]',
  "failedLogins" INTEGER NOT NULL DEFAULT 0,
  "loginLockedUntil" TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS security_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Amazon: the identity of a listing and its photo
ALTER TABLE amazon_listings ADD COLUMN IF NOT EXISTS fnsku TEXT;
ALTER TABLE amazon_listings ADD COLUMN IF NOT EXISTS image TEXT;
-- The Amazon page of each product in stock and whether we may sell there, looked at once a day.
-- openedAt = the day Amazon changed its answer from no to yes
CREATE TABLE IF NOT EXISTS amazon_pages (
  "productId" TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  asin TEXT,
  name TEXT,
  image TEXT,
  "productType" TEXT,
  "foundBy" TEXT,
  "position" INTEGER,
  verdict TEXT,
  note TEXT,
  permission TEXT,
  message TEXT,
  link TEXT,
  "openedAt" TIMESTAMPTZ,
  "searchedAt" TIMESTAMPTZ,
  "checkedAt" TIMESTAMPTZ
);
-- Bank and card offers on Amazon, put in by the admin with their last day (no Amazon API gives them)
CREATE TABLE IF NOT EXISTS amazon_bank_offers (
  id TEXT PRIMARY KEY,
  bank TEXT,
  "cardType" TEXT,
  "offerType" TEXT NOT NULL,
  mode TEXT,
  amount NUMERIC(12,2),
  percent NUMERIC(6,2),
  "maxDiscount" NUMERIC(12,2),
  "minTxn" NUMERIC(12,2),
  summary TEXT NOT NULL DEFAULT '',
  "itemId" TEXT REFERENCES price_watch_items(id) ON DELETE CASCADE,
  brands TEXT[] NOT NULL DEFAULT '{}',
  categories TEXT[] NOT NULL DEFAULT '{}',
  "startsOn" DATE,
  "endsOn" DATE NOT NULL,
  "createdBy" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Offers read from bank websites: source, terms key (same terms = same offer, also next month), on / wait (for the admin) / no
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS tiers JSONB NOT NULL DEFAULT '[]';
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'on';
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS ask TEXT;
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS "sourceUrl" TEXT;
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS "termsKey" TEXT;
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS "seenAt" TIMESTAMPTZ;
ALTER TABLE amazon_bank_offers ADD COLUMN IF NOT EXISTS third BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS amazon_bank_offers_terms ON amazon_bank_offers ("termsKey");
-- What an Amazon page sells for now, from Amazon's pricing API
CREATE TABLE IF NOT EXISTS amazon_prices (
  asin TEXT PRIMARY KEY,
  price NUMERIC(12,2),
  offers INTEGER NOT NULL DEFAULT 0,
  "checkedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
