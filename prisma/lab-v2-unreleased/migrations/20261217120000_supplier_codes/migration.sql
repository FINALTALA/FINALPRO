-- VIA Phases 6/8 (plan section 4.2): private supplier codes and the
-- admin-approved supplier crosswalk. See schema.prisma for the rules.

CREATE TYPE "SupplierCrosswalkStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED');

CREATE TABLE "offer_variant_supplier_codes" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "offerVariantId" TEXT NOT NULL,
    "supplierName" TEXT NOT NULL,
    "supplierKey" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "codeNorm" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "offer_variant_supplier_codes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "offer_variant_supplier_codes_nonempty_chk"
      CHECK (length("supplierKey") > 0 AND length("codeNorm") > 0)
);

CREATE UNIQUE INDEX "offer_variant_supplier_codes_one_per_variant"
  ON "offer_variant_supplier_codes"("offerVariantId", "supplierKey", "codeNorm");
CREATE INDEX "offer_variant_supplier_codes_lookup_idx"
  ON "offer_variant_supplier_codes"("vendorId", "supplierKey", "codeNorm");

ALTER TABLE "offer_variant_supplier_codes"
  ADD CONSTRAINT "offer_variant_supplier_codes_vendorId_fkey"
  FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "offer_variant_supplier_codes"
  ADD CONSTRAINT "offer_variant_supplier_codes_offerVariantId_fkey"
  FOREIGN KEY ("offerVariantId") REFERENCES "offer_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "supplier_crosswalks" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "supplierName" TEXT NOT NULL,
    "supplierKey" TEXT NOT NULL,
    "codeNorm" TEXT NOT NULL,
    "canonicalVariantId" TEXT NOT NULL,
    "status" "SupplierCrosswalkStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,

    CONSTRAINT "supplier_crosswalks_pkey" PRIMARY KEY ("id"),
    -- a decided crosswalk names who decided and when
    CONSTRAINT "supplier_crosswalks_decided_chk"
      CHECK ("status" = 'PENDING' OR ("decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL))
);

CREATE INDEX "supplier_crosswalks_lookup_idx"
  ON "supplier_crosswalks"("vendorId", "supplierKey", "codeNorm", "status");
CREATE INDEX "supplier_crosswalks_queue_idx"
  ON "supplier_crosswalks"("status", "requestedAt");
-- at most one LIVE crosswalk (pending or approved) per store supplier code
CREATE UNIQUE INDEX "supplier_crosswalks_one_live"
  ON "supplier_crosswalks"("vendorId", "supplierKey", "codeNorm")
  WHERE "status" IN ('PENDING', 'APPROVED');

ALTER TABLE "supplier_crosswalks"
  ADD CONSTRAINT "supplier_crosswalks_vendorId_fkey"
  FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_crosswalks"
  ADD CONSTRAINT "supplier_crosswalks_canonicalVariantId_fkey"
  FOREIGN KEY ("canonicalVariantId") REFERENCES "canonical_product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
