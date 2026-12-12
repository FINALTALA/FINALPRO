-- Lab v2 (track A, schema batch 1, 2026-12-10): identity v2 + automatic
-- linking. Folds in requests A-from-S-1 and A-from-U-1. Additive only: new
-- enums / tables / nullable columns, checks that every existing row
-- satisfies, one small backfill («مورديني» rows from existing supplier
-- codes) and the match_index view rebuilt with the new MPN columns (same
-- columns, same indexes). Apply ONLY to disposable via_lab_* test DBs.
--
--  * Manufacturer (governed, separate from Brand; PENDING when a store types it)
--  * Supplier = TRUSTED platform supplier identity (admin only, never shown
--    to stores); VendorSupplier = «مورديني», a store's own private supplier,
--    linked to a Supplier only by the platform admin (linkStatus VERIFIED)
--  * model scope (vendor_offers): manufacturer, store supplier + supplier
--    MODEL code, MPN, specs JSON; variant scope (offer_variants): MPN (the
--    global barcode stays in identifierType/identifierValue, separate from
--    storeInventoryBarcode); supplier VARIANT codes = the existing
--    offer_variant_supplier_codes, now pointing at the «مورديني» row
--  * image file sha256 on own uploads (supporting evidence only)
--  * auto-link: runs, decision log (evidence, class, engine version, margin,
--    correlation, idempotency key, revert group), per-class / per-type
--    policies = class status + kill switches (seeded LAB_UNPROVEN)
--  * evidence invalidation records, store objections, audit samples +
--    verdicts, versioned corrections exports
--  * MATCH_SCAN jobs (payload + engine version), engine id/version on shadow
--    decisions and review candidates, SUPERSEDED candidates with a reason,
--    correlation id on identity requests (merge-group revert, issue 1)
--
-- Phase-1 fix round (Codex CX-1-1..9): invalidation FKs restored + guard
-- trigger; same-store / same-offer composite FKs (supplier code <-> variant,
-- offer -> its AUTO decision, objection -> decision of the same offer and
-- model); null-safe «مورديني» backfill; decision-log combination checks;
-- audit sample items with real FKs; content-revision triggers widened to the
-- identity fields; the whole script runs in ONE explicit transaction.

-- prisma migrate deploy does not run a script atomically: wrap it (CX-1-7)
BEGIN;

-- CreateEnum
CREATE TYPE "ManufacturerStatus" AS ENUM ('ACTIVE', 'PENDING', 'REJECTED');

-- CreateEnum
CREATE TYPE "SupplierVerificationStatus" AS ENUM ('UNVERIFIED', 'VERIFIED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "VendorSupplierLinkStatus" AS ENUM ('NONE', 'PENDING', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AutoLinkClass" AS ENUM ('A_GTIN', 'B_BRAND_MPN', 'C_SUPPLIER_CODE', 'D_IMAGE_FILE', 'E_ENGINE');

-- CreateEnum
CREATE TYPE "AutoLinkClassStatus" AS ENUM ('LAB_UNPROVEN', 'SHADOW', 'APPROVED', 'DISABLED');

-- CreateEnum
CREATE TYPE "AutoLinkOutcome" AS ENUM ('EXACT_VARIANT', 'MODEL_LINK', 'SIMILAR_NOT_SAME', 'NEW_PRODUCT', 'NONE');

-- CreateEnum
CREATE TYPE "AutoLinkDecisionStatus" AS ENUM ('APPLIED', 'NOT_APPLIED', 'SHADOW', 'FAILED', 'REVERTED', 'OBJECTED');

-- CreateEnum
CREATE TYPE "IdentityObjectionKind" AS ENUM ('OBJECTION', 'MISSED_MATCH', 'CORRECTION');

-- CreateEnum
CREATE TYPE "IdentityObjectionStatus" AS ENUM ('OPEN', 'UPHELD', 'DISMISSED', 'RESOLVED');

-- AlterTable
ALTER TABLE "canonical_products" ADD COLUMN     "createdByDecisionId" TEXT,
ADD COLUMN     "createdBySource" TEXT,
ADD COLUMN     "identityKey" TEXT,
ADD COLUMN     "images" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "manufacturerId" TEXT,
ADD COLUMN     "mpn" TEXT,
ADD COLUMN     "specs" JSONB;

-- AlterTable
ALTER TABLE "identity_recheck_jobs" ADD COLUMN     "engineVersion" TEXT,
ADD COLUMN     "payload" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "identity_verification_requests" ADD COLUMN     "correlationId" TEXT;

-- AlterTable
ALTER TABLE "match_review_candidates" ADD COLUMN     "engineVersion" TEXT,
ADD COLUMN     "rankingMode" TEXT,
ADD COLUMN     "supersededByCandidateId" TEXT,
ADD COLUMN     "supersededReason" TEXT;

-- AlterTable
ALTER TABLE "match_shadow_decisions" ADD COLUMN     "engineId" TEXT,
ADD COLUMN     "engineVersion" TEXT;

-- AlterTable
ALTER TABLE "offer_variant_media" ADD COLUMN     "fileSha256" TEXT;

-- AlterTable
ALTER TABLE "offer_variant_supplier_codes" ADD COLUMN     "vendorSupplierId" TEXT;

-- AlterTable
ALTER TABLE "offer_variants" ADD COLUMN     "mpn" TEXT;

-- AlterTable
ALTER TABLE "vendor_offer_shared_media" ADD COLUMN     "fileSha256" TEXT;

-- AlterTable
ALTER TABLE "vendor_offers" ADD COLUMN     "identityAutoDecisionId" TEXT,
ADD COLUMN     "manufacturerId" TEXT,
ADD COLUMN     "mpn" TEXT,
ADD COLUMN     "specs" JSONB,
ADD COLUMN     "supplierModelCode" TEXT,
ADD COLUMN     "supplierModelCodeNorm" TEXT,
ADD COLUMN     "vendorSupplierId" TEXT;

-- CreateTable
CREATE TABLE "manufacturers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameAr" TEXT,
    "nameEn" TEXT,
    "nameKey" TEXT NOT NULL,
    "country" TEXT,
    "website" TEXT,
    "status" "ManufacturerStatus" NOT NULL DEFAULT 'PENDING',
    "createdByVendorId" TEXT,
    "createdById" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "manufacturers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppliers" (
    "id" TEXT NOT NULL,
    "nameAr" TEXT NOT NULL,
    "nameEn" TEXT,
    "nameKey" TEXT NOT NULL,
    "country" TEXT,
    "codeSystemNote" TEXT,
    "status" "SupplierVerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "verificationNote" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_suppliers" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "supplierKey" TEXT NOT NULL,
    "contactName" TEXT,
    "phone" TEXT,
    "country" TEXT,
    "notes" TEXT,
    "verificationEvidence" TEXT,
    "supplierId" TEXT,
    "linkStatus" "VendorSupplierLinkStatus" NOT NULL DEFAULT 'NONE',
    "linkRequestedAt" TIMESTAMP(3),
    "linkDecidedById" TEXT,
    "linkDecidedAt" TIMESTAMP(3),
    "linkNote" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "vendor_suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_link_runs" (
    "id" TEXT NOT NULL,
    "correlationId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "engineVersion" TEXT,
    "vendorOfferIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "stats" JSONB NOT NULL DEFAULT '{}',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

CONSTRAINT "auto_link_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_link_decisions" (
    "id" TEXT NOT NULL,
    "runId" TEXT,
    "correlationId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "canonicalProductId" TEXT,
    "canonicalCreated" BOOLEAN NOT NULL DEFAULT false,
    "partnerOfferId" TEXT,
    "outcome" "AutoLinkOutcome" NOT NULL,
    "evidenceClass" "AutoLinkClass",
    "classes" "AutoLinkClass"[] DEFAULT ARRAY[]::"AutoLinkClass"[],
    "classStatus" "AutoLinkClassStatus" NOT NULL DEFAULT 'LAB_UNPROVEN',
    "status" "AutoLinkDecisionStatus" NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "rankingMode" TEXT,
    "engineReason" TEXT,
    "inTransaction" BOOLEAN NOT NULL DEFAULT false,
    "resultComplete" BOOLEAN NOT NULL DEFAULT true,
    "score" DOUBLE PRECISION,
    "secondScore" DOUBLE PRECISION,
    "margin" DOUBLE PRECISION,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "evidenceHash" TEXT NOT NULL,
    "variantLinks" JSONB NOT NULL DEFAULT '[]',
    "reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "conflicts" JSONB NOT NULL DEFAULT '[]',
    "gate" JSONB,
    "auditLogId" TEXT,
    "identityRevisionBefore" INTEGER,
    "identityRevisionAfter" INTEGER,
    "revertGroup" TEXT NOT NULL,
    "appliedAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),
    "revertedAt" TIMESTAMP(3),
    "revertedById" TEXT,
    "revertCorrelationId" TEXT,
    "revertReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "auto_link_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_link_policies" (
    "id" TEXT NOT NULL,
    "evidenceClass" "AutoLinkClass" NOT NULL,
    "productTypeCode" TEXT NOT NULL DEFAULT '*',
    "status" "AutoLinkClassStatus" NOT NULL DEFAULT 'LAB_UNPROVEN',
    "killed" BOOLEAN NOT NULL DEFAULT false,
    "killedReason" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "auto_link_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_evidence_invalidations" (
    "id" TEXT NOT NULL,
    "evidenceId" TEXT NOT NULL,
    "invalidationEvidenceId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorRole" TEXT NOT NULL,
    "permission" TEXT,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "identity_evidence_invalidations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_objections" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "decisionId" TEXT,
    "canonicalProductId" TEXT,
    "targetCanonicalProductId" TEXT,
    "targetOfferId" TEXT,
    "kind" "IdentityObjectionKind" NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "note" TEXT,
    "status" "IdentityObjectionStatus" NOT NULL DEFAULT 'OPEN',
    "unlinkAuditLogId" TEXT,
    "identityRequestId" TEXT,
    "createdById" TEXT NOT NULL,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "identity_objections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_link_audit_samples" (
    "id" TEXT NOT NULL,
    "seed" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "population" INTEGER NOT NULL,
    "filters" JSONB NOT NULL DEFAULT '{}',
    "sha256" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "auto_link_audit_samples_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_link_audit_sample_items" (
    "sampleId" TEXT NOT NULL,
    "decisionId" TEXT NOT NULL,
    "stratum" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "auto_link_audit_sample_items_pkey" PRIMARY KEY ("sampleId","decisionId")
);

-- CreateTable
CREATE TABLE "auto_link_audit_verdicts" (
    "id" TEXT NOT NULL,
    "sampleId" TEXT NOT NULL,
    "decisionId" TEXT NOT NULL,
    "correct" BOOLEAN NOT NULL,
    "note" TEXT,
    "reviewerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "auto_link_audit_verdicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_correction_exports" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "fromAt" TIMESTAMP(3),
    "toAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "identity_correction_exports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "manufacturers_nameKey_key" ON "manufacturers"("nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "suppliers_nameKey_key" ON "suppliers"("nameKey");

-- CreateIndex
CREATE INDEX "suppliers_status_idx" ON "suppliers"("status");

-- CreateIndex
CREATE INDEX "vendor_suppliers_queue_idx" ON "vendor_suppliers"("linkStatus", "linkRequestedAt");

-- CreateIndex
CREATE INDEX "vendor_suppliers_supplier_idx" ON "vendor_suppliers"("supplierId", "linkStatus");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_suppliers_one_per_key" ON "vendor_suppliers"("vendorId", "supplierKey");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_suppliers_vendor_id_key" ON "vendor_suppliers"("vendorId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_runs_correlationId_key" ON "auto_link_runs"("correlationId");

-- CreateIndex
CREATE INDEX "auto_link_runs_started_idx" ON "auto_link_runs"("startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_decisions_idempotencyKey_key" ON "auto_link_decisions"("idempotencyKey");

-- CreateIndex
CREATE INDEX "auto_link_decisions_offer_idx" ON "auto_link_decisions"("vendorOfferId", "createdAt");

-- CreateIndex
CREATE INDEX "auto_link_decisions_status_idx" ON "auto_link_decisions"("status", "createdAt");

-- CreateIndex
CREATE INDEX "auto_link_decisions_engine_idx" ON "auto_link_decisions"("engineVersion", "status");

-- CreateIndex
CREATE INDEX "auto_link_decisions_group_idx" ON "auto_link_decisions"("revertGroup");

-- CreateIndex
CREATE INDEX "auto_link_decisions_corr_idx" ON "auto_link_decisions"("correlationId");

-- CreateIndex
CREATE INDEX "auto_link_decisions_class_idx" ON "auto_link_decisions"("evidenceClass", "status", "createdAt");

-- CreateIndex
CREATE INDEX "auto_link_decisions_product_idx" ON "auto_link_decisions"("canonicalProductId");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_decisions_id_offer_key" ON "auto_link_decisions"("id", "vendorOfferId");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_decisions_id_offer_product_key" ON "auto_link_decisions"("id", "vendorOfferId", "canonicalProductId");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_policies_one_per_scope" ON "auto_link_policies"("evidenceClass", "productTypeCode");

-- CreateIndex
CREATE UNIQUE INDEX "identity_evidence_invalidations_invalidationEvidenceId_key" ON "identity_evidence_invalidations"("invalidationEvidenceId");

-- CreateIndex
CREATE INDEX "identity_evidence_invalidations_evidence_idx" ON "identity_evidence_invalidations"("evidenceId");

-- CreateIndex
CREATE INDEX "identity_objections_status_idx" ON "identity_objections"("status", "createdAt");

-- CreateIndex
CREATE INDEX "identity_objections_offer_idx" ON "identity_objections"("vendorOfferId");

-- CreateIndex
CREATE INDEX "auto_link_audit_sample_items_decision_idx" ON "auto_link_audit_sample_items"("decisionId");

-- CreateIndex
CREATE UNIQUE INDEX "auto_link_audit_verdicts_one_per_decision" ON "auto_link_audit_verdicts"("sampleId", "decisionId");

-- CreateIndex
CREATE UNIQUE INDEX "identity_correction_exports_version_key" ON "identity_correction_exports"("version");

-- CreateIndex
CREATE UNIQUE INDEX "canonical_products_identityKey_key" ON "canonical_products"("identityKey");

-- CreateIndex
CREATE INDEX "offer_variant_supplier_codes_vs_code_idx" ON "offer_variant_supplier_codes"("vendorSupplierId", "codeNorm");

-- CreateIndex
CREATE INDEX "vendor_offers_supplier_model_code_idx" ON "vendor_offers"("vendorSupplierId", "supplierModelCodeNorm");

-- CreateIndex
CREATE INDEX "vendor_offers_manufacturer_idx" ON "vendor_offers"("manufacturerId");

-- CreateIndex
CREATE INDEX "vendor_offers_vendor_supplier_idx" ON "vendor_offers"("vendorId", "vendorSupplierId");

-- AddForeignKey
ALTER TABLE "canonical_products" ADD CONSTRAINT "canonical_products_manufacturerId_fkey" FOREIGN KEY ("manufacturerId") REFERENCES "manufacturers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_manufacturerId_fkey" FOREIGN KEY ("manufacturerId") REFERENCES "manufacturers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_vendorSupplierId_fkey" FOREIGN KEY ("vendorSupplierId") REFERENCES "vendor_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "offer_variant_supplier_codes" ADD CONSTRAINT "offer_variant_supplier_codes_vendorSupplierId_fkey" FOREIGN KEY ("vendorSupplierId") REFERENCES "vendor_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_runId_fkey" FOREIGN KEY ("runId") REFERENCES "auto_link_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_vendorOfferId_fkey" FOREIGN KEY ("vendorOfferId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_vendorOfferId_fkey" FOREIGN KEY ("vendorOfferId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_decisionId_fkey" FOREIGN KEY ("decisionId") REFERENCES "auto_link_decisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_link_audit_sample_items" ADD CONSTRAINT "auto_link_audit_sample_items_sampleId_fkey" FOREIGN KEY ("sampleId") REFERENCES "auto_link_audit_samples"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_link_audit_sample_items" ADD CONSTRAINT "auto_link_audit_sample_items_decisionId_fkey" FOREIGN KEY ("decisionId") REFERENCES "auto_link_decisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_link_audit_verdicts" ADD CONSTRAINT "auto_link_audit_verdicts_sampleId_decisionId_fkey" FOREIGN KEY ("sampleId", "decisionId") REFERENCES "auto_link_audit_sample_items"("sampleId", "decisionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- =============================================================== hand-written
-- ------------------------------------------------------------ suppliers
-- a store row is linked to a trusted supplier exactly when the admin verified it
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_link_shape"
  CHECK (("linkStatus" = 'VERIFIED') = ("supplierId" IS NOT NULL));
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_link_decided_shape"
  CHECK ("linkStatus" IN ('NONE', 'PENDING') OR ("linkDecidedById" IS NOT NULL AND "linkDecidedAt" IS NOT NULL));
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_nonempty_chk"
  CHECK (length("supplierKey") > 0 AND length(btrim("displayName")) > 0);
ALTER TABLE "vendor_suppliers" ADD CONSTRAINT "vendor_suppliers_country_chk"
  CHECK ("country" IS NULL OR "country" ~ '^[A-Z]{2}$');
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_verified_shape"
  CHECK ("status" <> 'VERIFIED' OR ("verifiedById" IS NOT NULL AND "verifiedAt" IS NOT NULL));
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_country_chk"
  CHECK ("country" IS NULL OR "country" ~ '^[A-Z]{2}$');
ALTER TABLE "manufacturers" ADD CONSTRAINT "manufacturers_nonempty_chk"
  CHECK (length("nameKey") > 0 AND length(btrim("name")) > 0);

-- no cross-store supplier: an offer / a variant code may only name a
-- «مورديني» row of its OWN store (composite FKs, MATCH SIMPLE: null = none)
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_vendor_supplier_same_store_fkey"
  FOREIGN KEY ("vendorId", "vendorSupplierId") REFERENCES "vendor_suppliers"("vendorId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "offer_variant_supplier_codes" ADD CONSTRAINT "offer_variant_supplier_codes_vs_same_store_fkey"
  FOREIGN KEY ("vendorId", "vendorSupplierId") REFERENCES "vendor_suppliers"("vendorId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- CX-1-2: a supplier code's store must be its VARIANT's store (until now only
-- offerVariantId -> offer_variants(id) was enforced). Legacy rows are checked
-- first: a mismatch stops the migration with a clear message instead of
-- being silently rewritten.
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT count(*) INTO n
  FROM "offer_variant_supplier_codes" c
  JOIN "offer_variants" v ON v."id" = c."offerVariantId"
  WHERE v."vendorId" <> c."vendorId";
  IF n > 0 THEN
    RAISE EXCEPTION 'LEGACY_SUPPLIER_CODE_STORE_MISMATCH: % supplier code row(s) name a variant of another store - correct them before this migration', n;
  END IF;
END $$;
ALTER TABLE "offer_variant_supplier_codes" ADD CONSTRAINT "offer_variant_supplier_codes_variant_same_store_fkey"
  FOREIGN KEY ("vendorId", "offerVariantId") REFERENCES "offer_variants"("vendorId", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- supplier MODEL code: both forms or neither, and only with a supplier
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_supplier_model_code_shape"
  CHECK ((("supplierModelCode" IS NULL) = ("supplierModelCodeNorm" IS NULL))
     AND ("supplierModelCode" IS NULL OR "vendorSupplierId" IS NOT NULL)
     AND ("supplierModelCodeNorm" IS NULL OR length("supplierModelCodeNorm") > 0));

-- CX-1-3 backfill: one «مورديني» row per (store, supplierKey) already used by
-- a supplier code; the codes then point at it. The previous schema only
-- required a non-empty supplierKey / codeNorm - supplierName may be blank or
-- whitespace. displayName is chosen deterministically per (store, key):
--   1. the OLDEST non-blank name (createdAt, id), trimmed of white space;
--   2. else the supplierKey itself (trimmed) when it is not blank;
--   3. else the fixed label 'مورد بدون اسم' (unnamed supplier).
-- Deliberately overrides track S's "no backfill" note (A-from-S-1 §header):
-- it is mechanical, invents nothing and keeps every existing code usable.
INSERT INTO "vendor_suppliers" ("id", "vendorId", "displayName", "supplierKey", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, g."vendorId",
       COALESCE(n.name, NULLIF(regexp_replace(g."supplierKey", '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), 'مورد بدون اسم'),
       g."supplierKey", g.at, g.at
FROM (
  SELECT "vendorId", "supplierKey", min("createdAt") AS at
  FROM "offer_variant_supplier_codes"
  GROUP BY "vendorId", "supplierKey") g
LEFT JOIN LATERAL (
  SELECT regexp_replace(c."supplierName", '^[[:space:]]+|[[:space:]]+$', '', 'g') AS name
  FROM "offer_variant_supplier_codes" c
  WHERE c."vendorId" = g."vendorId" AND c."supplierKey" = g."supplierKey"
    AND regexp_replace(c."supplierName", '^[[:space:]]+|[[:space:]]+$', '', 'g') <> ''
  ORDER BY c."createdAt", c."id"
  LIMIT 1) n ON true
ON CONFLICT ("vendorId", "supplierKey") DO NOTHING;
UPDATE "offer_variant_supplier_codes" c SET "vendorSupplierId" = vs."id"
FROM "vendor_suppliers" vs
WHERE vs."vendorId" = c."vendorId" AND vs."supplierKey" = c."supplierKey" AND c."vendorSupplierId" IS NULL;

-- ------------------------------------------------------------ identifiers
-- MPNs compare via via_match_mpn() (identity-gate normalizeMpn). The index
-- carries every MPN; the "real brand only" rule is applied by the readers
-- (match-index.service.ts brand-scoped MPN path) - an MPN alone never matches.
CREATE INDEX "vendor_offers_mpn_match_idx" ON "vendor_offers" ("via_match_mpn"("mpn")) WHERE "mpn" IS NOT NULL;
CREATE INDEX "offer_variants_mpn_match_idx" ON "offer_variants" ("via_match_mpn"("mpn")) WHERE "mpn" IS NOT NULL;
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_mpn_nonblank_chk"
  CHECK ("mpn" IS NULL OR length(btrim("mpn")) > 0);
ALTER TABLE "offer_variants" ADD CONSTRAINT "offer_variants_mpn_nonblank_chk"
  CHECK ("mpn" IS NULL OR length(btrim("mpn")) > 0);
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_specs_object_chk"
  CHECK ("specs" IS NULL OR jsonb_typeof("specs") = 'object');
ALTER TABLE "canonical_products" ADD CONSTRAINT "canonical_products_specs_object_chk"
  CHECK ("specs" IS NULL OR jsonb_typeof("specs") = 'object');

-- image files: lower-case hex sha256
ALTER TABLE "offer_variant_media" ADD CONSTRAINT "offer_variant_media_sha256_chk"
  CHECK ("fileSha256" IS NULL OR "fileSha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "vendor_offer_shared_media" ADD CONSTRAINT "vendor_offer_shared_media_sha256_chk"
  CHECK ("fileSha256" IS NULL OR "fileSha256" ~ '^[0-9a-f]{64}$');
CREATE INDEX "offer_variant_media_sha256_idx" ON "offer_variant_media" ("fileSha256") WHERE "fileSha256" IS NOT NULL;
CREATE INDEX "vendor_offer_shared_media_sha256_idx" ON "vendor_offer_shared_media" ("fileSha256") WHERE "fileSha256" IS NOT NULL;

-- ------------------------------------------------------------ jobs
-- MATCH_SCAN: one offer, no report / reporter / variant (like DUPLICATE_SCAN).
-- The legacy identity worker claims only RECHECK / REPORT / DUPLICATE_SCAN
-- (identity-recheck.service.ts LEGACY_RECHECK_KINDS, CX-1-5).
ALTER TABLE "identity_recheck_jobs" DROP CONSTRAINT "identity_recheck_jobs_kind_shape";
ALTER TABLE "identity_recheck_jobs" ADD CONSTRAINT "identity_recheck_jobs_kind_shape" CHECK (
  ("kind" = 'REPORT' AND "reportId" IS NOT NULL AND "offerVariantId" IS NOT NULL AND "reporterUserId" IS NOT NULL)
  OR ("kind" = 'RECHECK' AND "reportId" IS NULL AND "reporterUserId" IS NULL)
  OR ("kind" = 'DUPLICATE_SCAN' AND "reportId" IS NULL AND "reporterUserId" IS NULL AND "offerVariantId" IS NULL)
  OR ("kind" = 'MATCH_SCAN' AND "reportId" IS NULL AND "reporterUserId" IS NULL AND "offerVariantId" IS NULL)
);
-- one waiting match scan per offer (a later publish / edit joins it)
CREATE UNIQUE INDEX "identity_recheck_jobs_one_pending_match_scan"
  ON "identity_recheck_jobs" ("vendorOfferId")
  WHERE "kind" = 'MATCH_SCAN' AND "status" = 'PENDING';
ALTER TABLE "identity_recheck_jobs" ADD CONSTRAINT "identity_recheck_jobs_payload_object_chk"
  CHECK (jsonb_typeof("payload") = 'object');
CREATE INDEX "identity_verification_requests_correlation_idx"
  ON "identity_verification_requests" ("correlationId") WHERE "correlationId" IS NOT NULL;

-- ------------------------------------------------------------ candidates
ALTER TABLE "match_review_candidates" ADD CONSTRAINT "match_review_candidates_superseded_shape"
  CHECK (("status" = 'SUPERSEDED') = ("supersededReason" IS NOT NULL));
ALTER TABLE "match_review_candidates" ADD CONSTRAINT "match_review_candidates_ranking_mode_chk"
  CHECK ("rankingMode" IS NULL OR "rankingMode" IN ('ENGINE', 'RETRIEVAL_ONLY'));

-- ------------------------------------------------------------ auto-link
ALTER TABLE "auto_link_runs" ADD CONSTRAINT "auto_link_runs_mode_chk"
  CHECK ("mode" IN ('LAB', 'SHADOW', 'OFF'));
ALTER TABLE "auto_link_runs" ADD CONSTRAINT "auto_link_runs_trigger_chk"
  CHECK ("trigger" IN ('PUBLISH', 'EDIT', 'IMPORT', 'RESCAN', 'ADMIN'));

-- CX-1-6: the allowed combinations of status / outcome / engine path / target
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_ranking_mode_chk"
  CHECK ("rankingMode" IS NULL OR "rankingMode" IN ('ENGINE', 'RETRIEVAL_ONLY', 'NONE'));
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_json_shape_chk"
  CHECK (jsonb_typeof("variantLinks") = 'array' AND jsonb_typeof("evidence") = 'array'
     AND jsonb_typeof("conflicts") = 'array');
-- a decision that WROTE a link (APPLIED, later REVERTED or OBJECTED): a
-- linking outcome with its target and class, from a complete, out-of-
-- transaction result that was not RETRIEVAL_ONLY, with appliedAt
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_linked_shape"
  CHECK ("status" NOT IN ('APPLIED', 'REVERTED', 'OBJECTED') OR (
         "outcome" IN ('EXACT_VARIANT', 'MODEL_LINK', 'NEW_PRODUCT')
     AND "canonicalProductId" IS NOT NULL
     AND "evidenceClass" IS NOT NULL
     AND "rankingMode" IS DISTINCT FROM 'RETRIEVAL_ONLY'
     AND NOT "inTransaction"
     AND "resultComplete"
     AND "appliedAt" IS NOT NULL));
-- outcomes that never link are never written as a link
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_nonlinking_shape"
  CHECK ("outcome" NOT IN ('SIMILAR_NOT_SAME', 'NONE')
     OR ("status" IN ('NOT_APPLIED', 'SHADOW', 'FAILED') AND NOT "canonicalCreated"));
-- outcome context: EXACT_VARIANT names its model and >= 1 exact pair;
-- MODEL_LINK names its model; a canonical is created only by NEW_PRODUCT,
-- and an applied NEW_PRODUCT created it together with another store's offer
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_outcome_shape"
  CHECK (("outcome" <> 'EXACT_VARIANT' OR ("canonicalProductId" IS NOT NULL AND jsonb_array_length("variantLinks") > 0))
     AND ("outcome" <> 'MODEL_LINK' OR "canonicalProductId" IS NOT NULL)
     AND (NOT "canonicalCreated" OR "outcome" = 'NEW_PRODUCT')
     AND ("outcome" <> 'NEW_PRODUCT' OR "status" NOT IN ('APPLIED', 'REVERTED', 'OBJECTED')
          OR ("canonicalCreated" AND "partnerOfferId" IS NOT NULL))
     AND ("partnerOfferId" IS NULL OR "partnerOfferId" <> "vendorOfferId"));
-- class context: the deciding class is one of the classes that held; an
-- engine-class decision carries the engine path, its score and its margin
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_class_shape"
  CHECK (("evidenceClass" IS NULL OR "evidenceClass" = ANY("classes"))
     AND ("evidenceClass" IS DISTINCT FROM 'E_ENGINE'
          OR ("rankingMode" IS NOT DISTINCT FROM 'ENGINE' AND "score" IS NOT NULL AND "margin" IS NOT NULL)));
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_reverted_shape"
  CHECK (("status" = 'REVERTED') = ("revertedAt" IS NOT NULL)
     AND ("revertedAt" IS NULL OR ("revertReason" IS NOT NULL AND "revertCorrelationId" IS NOT NULL)));
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_margin_chk"
  CHECK ("margin" IS NULL OR "margin" >= 0);
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_vendor_offer_fkey"
  FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_canonical_fkey"
  FOREIGN KEY ("canonicalProductId") REFERENCES "canonical_products"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_partner_offer_fkey"
  FOREIGN KEY ("partnerOfferId") REFERENCES "vendor_offers"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- CX-1-2: the offer's AUTO decision pointer names a decision for THIS offer
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_auto_decision_same_offer_fkey"
  FOREIGN KEY ("identityAutoDecisionId", "id") REFERENCES "auto_link_decisions"("id", "vendorOfferId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- the auto decision pointer only lives with a link
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_auto_decision_needs_link"
  CHECK ("identityAutoDecisionId" IS NULL OR "canonicalProductId" IS NOT NULL);

ALTER TABLE "auto_link_policies" ADD CONSTRAINT "auto_link_policies_killed_shape"
  CHECK (NOT "killed" OR "killedReason" IS NOT NULL);
-- every class starts LAB_UNPROVEN, not killed, for all product types
INSERT INTO "auto_link_policies" ("id", "evidenceClass", "productTypeCode", "status", "killed")
SELECT gen_random_uuid()::text, c::"AutoLinkClass", '*', 'LAB_UNPROVEN', false
FROM unnest(ARRAY['A_GTIN', 'B_BRAND_MPN', 'C_SUPPLIER_CODE', 'D_IMAGE_FILE', 'E_ENGINE']) AS c
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------------ invalidations
-- CX-1-1: both references are real FKs (an invalidation record can never
-- name evidence that does not exist). identity_evidence stays append-only;
-- TRUNCATE of it is now refused by Postgres' FK check before the trigger -
-- either way it is refused and nothing is lost (phase5-identity-b2 #8).
ALTER TABLE "identity_evidence_invalidations" ADD CONSTRAINT "identity_evidence_invalidations_evidence_fkey"
  FOREIGN KEY ("evidenceId") REFERENCES "identity_evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "identity_evidence_invalidations" ADD CONSTRAINT "identity_evidence_invalidations_row_fkey"
  FOREIGN KEY ("invalidationEvidenceId") REFERENCES "identity_evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "identity_evidence_invalidations" ADD CONSTRAINT "identity_evidence_invalidations_category_chk"
  CHECK ("category" IN ('WRONG_DATA', 'WRONG_MATCH', 'MERCHANT_OBJECTION', 'ENGINE_ERROR', 'SUPERSEDED', 'OTHER'));
ALTER TABLE "identity_evidence_invalidations" ADD CONSTRAINT "identity_evidence_invalidations_actor_chk"
  CHECK ("actorType" IN ('USER', 'SYSTEM', 'ENGINE') AND (("actorType" = 'USER') = ("actorUserId" IS NOT NULL))
     AND length(btrim("reason")) > 0);
ALTER TABLE "identity_evidence_invalidations" ADD CONSTRAINT "identity_evidence_invalidations_distinct_chk"
  CHECK ("evidenceId" <> "invalidationEvidenceId");
-- consistency the DB can check (evidence rows never change, so checking at
-- insert is enough): the record's row IS an INVALIDATION of exactly that
-- evidence, by the same actor kind; the target is not itself an
-- INVALIDATION. The records are append-only like the evidence. (The rows'
-- scope is fixed by identity_evidence itself: an INVALIDATION row is
-- NEUTRAL / NONE and points at evidence of the same offer.)
CREATE FUNCTION "identity_evidence_invalidations_guard"() RETURNS trigger AS $$
DECLARE inv RECORD; tgt RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'APPEND_ONLY: identity_evidence_invalidations rows are never changed or removed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "kind", "invalidatesEvidenceId", "actorType", "vendorOfferId" INTO inv
    FROM "identity_evidence" WHERE "id" = NEW."invalidationEvidenceId";
  IF NOT FOUND THEN RETURN NEW; END IF; -- the FK refuses it
  SELECT "kind", "vendorOfferId" INTO tgt
    FROM "identity_evidence" WHERE "id" = NEW."evidenceId";
  IF NOT FOUND THEN RETURN NEW; END IF; -- the FK refuses it
  IF inv."kind" <> 'INVALIDATION' OR inv."invalidatesEvidenceId" IS DISTINCT FROM NEW."evidenceId" THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: row % is not the INVALIDATION of evidence %',
      NEW."invalidationEvidenceId", NEW."evidenceId" USING ERRCODE = 'check_violation';
  END IF;
  IF tgt."kind" = 'INVALIDATION' THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: an INVALIDATION row is never itself invalidated'
      USING ERRCODE = 'check_violation';
  END IF;
  IF inv."actorType" <> NEW."actorType" THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: actor type % differs from the INVALIDATION row (%)',
      NEW."actorType", inv."actorType" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "identity_evidence_invalidations_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "identity_evidence_invalidations"
  FOR EACH ROW EXECUTE FUNCTION "identity_evidence_invalidations_guard"();
CREATE TRIGGER "identity_evidence_invalidations_no_truncate"
  BEFORE TRUNCATE ON "identity_evidence_invalidations"
  FOR EACH STATEMENT EXECUTE FUNCTION "identity_evidence_invalidations_guard"();

-- ------------------------------------------------------------ objections
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_vendor_offer_fkey"
  FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- CX-1-2: an objection's decision is a decision of the SAME offer, and (when
-- the objection names the linked model) for that same model
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_decision_same_offer_fkey"
  FOREIGN KEY ("decisionId", "vendorOfferId") REFERENCES "auto_link_decisions"("id", "vendorOfferId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_decision_same_target_fkey"
  FOREIGN KEY ("decisionId", "vendorOfferId", "canonicalProductId")
  REFERENCES "auto_link_decisions"("id", "vendorOfferId", "canonicalProductId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- an objection to a decision always names the model it objects to (so the
-- same-target FK above is always checked)
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_decision_target_chk"
  CHECK ("decisionId" IS NULL OR "canonicalProductId" IS NOT NULL);
ALTER TABLE "identity_objections" ADD CONSTRAINT "identity_objections_resolved_shape"
  CHECK (("status" = 'OPEN') = ("resolvedAt" IS NULL));
-- one open objection per offer and kind (a repeat click changes nothing)
CREATE UNIQUE INDEX "identity_objections_one_open"
  ON "identity_objections" ("vendorOfferId", "kind") WHERE "status" = 'OPEN';

-- ------------------------------------------------------------ content revision
-- CX-1-8: an identity field written through the edit path is CONTENT: a
-- change raises vendor_offers."contentRevision" (an open edit draft based on
-- the old revision is then stale). Link pointers (canonicalProductId,
-- identityTrust, identityAutoDecisionId) and the image hash are NOT content.
DROP TRIGGER "vendor_offers_content_revision" ON "vendor_offers";
CREATE TRIGGER "vendor_offers_content_revision"
  BEFORE UPDATE ON "vendor_offers"
  FOR EACH ROW
  WHEN (OLD."titleAr" IS DISTINCT FROM NEW."titleAr"
     OR OLD."titleEn" IS DISTINCT FROM NEW."titleEn"
     OR OLD."brandId" IS DISTINCT FROM NEW."brandId"
     OR OLD."categoryTemplate" IS DISTINCT FROM NEW."categoryTemplate"
     OR OLD."templateAttributes"::text IS DISTINCT FROM NEW."templateAttributes"::text
     OR OLD."modelHeightCm" IS DISTINCT FROM NEW."modelHeightCm"
     OR OLD."modelSize" IS DISTINCT FROM NEW."modelSize"
     OR OLD."sizeGuideId" IS DISTINCT FROM NEW."sizeGuideId"
     OR OLD."taxonomyVersion" IS DISTINCT FROM NEW."taxonomyVersion"
     OR OLD."season" IS DISTINCT FROM NEW."season"
     OR OLD."manufacturerId" IS DISTINCT FROM NEW."manufacturerId"
     OR OLD."vendorSupplierId" IS DISTINCT FROM NEW."vendorSupplierId"
     OR OLD."supplierModelCode" IS DISTINCT FROM NEW."supplierModelCode"
     OR OLD."supplierModelCodeNorm" IS DISTINCT FROM NEW."supplierModelCodeNorm"
     OR OLD."mpn" IS DISTINCT FROM NEW."mpn"
     OR OLD."specs"::text IS DISTINCT FROM NEW."specs"::text)
  EXECUTE FUNCTION "vendor_offers_content_revision"();
DROP TRIGGER "offer_variants_content_revision_upd" ON "offer_variants";
CREATE TRIGGER "offer_variants_content_revision_upd"
  AFTER UPDATE ON "offer_variants"
  FOR EACH ROW
  WHEN (OLD."basePrice" IS DISTINCT FROM NEW."basePrice"
     OR OLD."salePrice" IS DISTINCT FROM NEW."salePrice"
     OR OLD."discountPercent" IS DISTINCT FROM NEW."discountPercent"
     OR OLD."discountStartAt" IS DISTINCT FROM NEW."discountStartAt"
     OR OLD."discountEndAt" IS DISTINCT FROM NEW."discountEndAt"
     OR OLD."specsTextAr" IS DISTINCT FROM NEW."specsTextAr"
     OR OLD."specsTextEn" IS DISTINCT FROM NEW."specsTextEn"
     OR OLD."offerColorId" IS DISTINCT FROM NEW."offerColorId"
     OR OLD."sellerSku" IS DISTINCT FROM NEW."sellerSku"
     OR OLD."identifierType" IS DISTINCT FROM NEW."identifierType"
     OR OLD."identifierValue" IS DISTINCT FROM NEW."identifierValue"
     OR OLD."mpn" IS DISTINCT FROM NEW."mpn")
  EXECUTE FUNCTION "offer_variants_content_revision"();
-- images: a hash written for an existing image (fileSha256 only) is not a
-- content change; every other insert / update / delete still is
DROP TRIGGER "offer_variant_media_content_revision" ON "offer_variant_media";
CREATE TRIGGER "offer_variant_media_content_revision"
  AFTER INSERT OR DELETE ON "offer_variant_media"
  FOR EACH ROW EXECUTE FUNCTION "offer_variant_media_content_revision"();
CREATE TRIGGER "offer_variant_media_content_revision_upd"
  AFTER UPDATE ON "offer_variant_media"
  FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'fileSha256') IS DISTINCT FROM (to_jsonb(NEW) - 'fileSha256'))
  EXECUTE FUNCTION "offer_variant_media_content_revision"();
DROP TRIGGER "vendor_offer_shared_media_content_revision" ON "vendor_offer_shared_media";
CREATE TRIGGER "vendor_offer_shared_media_content_revision"
  AFTER INSERT OR DELETE ON "vendor_offer_shared_media"
  FOR EACH ROW EXECUTE FUNCTION "offer_child_content_revision"();
CREATE TRIGGER "vendor_offer_shared_media_content_revision_upd"
  AFTER UPDATE ON "vendor_offer_shared_media"
  FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'fileSha256') IS DISTINCT FROM (to_jsonb(NEW) - 'fileSha256'))
  EXECUTE FUNCTION "offer_child_content_revision"();
-- a supplier VARIANT code (added / changed / removed) is identity content of
-- its variant's offer (created AFTER the backfill above: the backfill's own
-- pointer update is not a content change)
CREATE TRIGGER "offer_variant_supplier_codes_content_revision"
  AFTER INSERT OR UPDATE OR DELETE ON "offer_variant_supplier_codes"
  FOR EACH ROW EXECUTE FUNCTION "offer_variant_media_content_revision"();

-- ------------------------------------------------------------ match_index
-- CX-1-7: this whole migration runs inside ONE explicit transaction (BEGIN at
-- the top, COMMIT at the end): prisma migrate deploy does NOT apply a script
-- atomically (proved on a disposable DB - a failure after the DROP below left
-- search without match_index). With the wrap, any failure rolls everything
-- back and match_index stays as it was. Schema rollback (this migration) is
-- separate from data / link revert (auto-link decisions, merges).
-- The new MPN columns (model + variant scope) join the index's MPN array;
-- columns, row set and indexes are otherwise unchanged.
DROP TRIGGER "match_index_touch_vendor_offers" ON "vendor_offers";
CREATE TRIGGER "match_index_touch_vendor_offers"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "canonicalProductId", "titleAr", "titleEn",
    "brandId", "productTypeCode", "mpn", "manufacturerId"
  ON "vendor_offers" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
DROP TRIGGER "match_index_touch_offer_variants" ON "offer_variants";
CREATE TRIGGER "match_index_touch_offer_variants"
  AFTER INSERT OR DELETE OR UPDATE OF "colorCode", "sizeCode", "identifierType",
    "identifierValue", "vendorOfferId", "offerColorId", "mpn"
  ON "offer_variants" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
DROP TRIGGER "match_index_touch_canonical_products" ON "canonical_products";
CREATE TRIGGER "match_index_touch_canonical_products"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "brandId", "modelName", "canonicalNameAr",
    "canonicalNameEn", "isRestricted", "productType", "mergedIntoId", "categoryId", "mpn"
  ON "canonical_products" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();

DROP MATERIALIZED VIEW "match_index";
CREATE MATERIALIZED VIEW "match_index" AS
SELECT
  'PRODUCT'::text AS kind,
  cp.id AS entry_id,
  cp.id AS canonical_product_id,
  NULL::text AS offer_id,
  NULL::text AS vendor_id,
  CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE cp."brandId" END AS brand_id,
  CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE b.name END AS brand_name,
  cp."modelName" AS model_name,
  ty.code AS product_type_code,
  pc."groupCode" AS type_group_code,
  coalesce(au.v, '{}') AS audiences,
  coalesce(co.v, '{}') AS color_families,
  coalesce(sz.v, '{}') AS size_codes,
  coalesce(gt.v, '{}') AS gtins,
  coalesce(mp.v, '{}') AS mpns,
  coalesce(im.v, '{}') AS image_urls,
  "via_match_norm"(concat_ws(' ',
    CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE b.name END,
    cp."modelName", cp."canonicalNameAr", cp."canonicalNameEn",
    ty."nameAr", ty."nameEn", array_to_string(ty.aliases, ' '))) AS search_text
FROM "canonical_products" cp
JOIN "brands" b ON b.id = cp."brandId"
LEFT JOIN LATERAL (
  SELECT vo."productTypeCode" AS code FROM "vendor_offers" vo
  WHERE vo."canonicalProductId" = cp.id AND vo."productTypeCode" IS NOT NULL
  GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) t ON true
LEFT JOIN "product_types" ty ON ty.code = t.code
LEFT JOIN "product_categories" pc ON pc.code = ty."categoryCode"
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT a.audience::text ORDER BY a.audience::text) AS v
  FROM "vendor_offer_audiences" a JOIN "vendor_offers" vo ON vo.id = a."vendorOfferId"
  WHERE vo."canonicalProductId" = cp.id) au ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT coalesce(ov."colorCode", oc."familyCode") ORDER BY coalesce(ov."colorCode", oc."familyCode")) AS v
  FROM "offer_variants" ov JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
  LEFT JOIN "offer_colors" oc ON oc.id = ov."offerColorId"
  WHERE vo."canonicalProductId" = cp.id AND coalesce(ov."colorCode", oc."familyCode") IS NOT NULL) co ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT ov."sizeCode" ORDER BY ov."sizeCode") AS v
  FROM "offer_variants" ov JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
  WHERE vo."canonicalProductId" = cp.id AND ov."sizeCode" IS NOT NULL) sz ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT g ORDER BY g) AS v FROM (
    SELECT cv.gtin AS g FROM "canonical_product_variants" cv
    WHERE cv."canonicalProductId" = cp.id AND cv.gtin IS NOT NULL AND cv."mergedIntoVariantId" IS NULL
    UNION
    SELECT regexp_replace(ov."identifierValue", '[[:space:]-]', '', 'g') FROM "offer_variants" ov
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND ov."identifierType" IN ('GTIN', 'EAN', 'UPC', 'ISBN')
      AND ov."identifierValue" IS NOT NULL) x) gt ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT m ORDER BY m) AS v FROM (
    SELECT "via_match_mpn"(cv.mpn) AS m FROM "canonical_product_variants" cv
    WHERE cv."canonicalProductId" = cp.id AND cv."mergedIntoVariantId" IS NULL
    UNION
    SELECT "via_match_mpn"(ov."identifierValue") FROM "offer_variants" ov
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND ov."identifierType" = 'MPN'
    UNION
    SELECT "via_match_mpn"(cp.mpn)
    UNION
    SELECT "via_match_mpn"(vo.mpn) FROM "vendor_offers" vo
    WHERE vo."canonicalProductId" = cp.id AND vo.mpn IS NOT NULL
    UNION
    SELECT "via_match_mpn"(ov.mpn) FROM "offer_variants" ov
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND ov.mpn IS NOT NULL) x
  WHERE m IS NOT NULL) mp ON true
LEFT JOIN LATERAL (
  SELECT array_agg(url ORDER BY o) AS v FROM (
    SELECT m.url, row_number() OVER (ORDER BY (ov."canonicalVariantId" IS NOT NULL) DESC, vo.id, m."sortOrder", m.id) AS o
    FROM "offer_variant_media" m
    JOIN "offer_variants" ov ON ov.id = m."offerVariantId"
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND m."mediaType" = 'IMAGE'
    ORDER BY o LIMIT 3) x) im ON true
WHERE cp.status NOT IN ('MERGED', 'ARCHIVED') AND cp."mergedIntoId" IS NULL
  AND cp."productType" <> 'BUNDLE' AND NOT cp."isRestricted"

UNION ALL

SELECT
  'OFFER'::text,
  vo.id,
  NULL::text,
  vo.id,
  vo."vendorId",
  CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE vo."brandId" END,
  CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE b.name END,
  coalesce(NULLIF(vo."titleEn", ''), vo."titleAr"),
  ty.code,
  pc."groupCode",
  coalesce(au.v, '{}'),
  coalesce(co.v, '{}'),
  coalesce(sz.v, '{}'),
  coalesce(gt.v, '{}'),
  coalesce(mp.v, '{}'),
  coalesce(im.v, '{}'),
  "via_match_norm"(concat_ws(' ',
    CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE b.name END,
    vo."titleAr", vo."titleEn", ty."nameAr", ty."nameEn"))
FROM "vendor_offers" vo
LEFT JOIN "brands" b ON b.id = vo."brandId"
LEFT JOIN "product_types" ty ON ty.code = vo."productTypeCode"
LEFT JOIN "product_categories" pc ON pc.code = ty."categoryCode"
LEFT JOIN LATERAL (
  SELECT array_agg(a.audience::text ORDER BY a.audience::text) AS v
  FROM "vendor_offer_audiences" a WHERE a."vendorOfferId" = vo.id) au ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT coalesce(ov."colorCode", oc."familyCode") ORDER BY coalesce(ov."colorCode", oc."familyCode")) AS v
  FROM "offer_variants" ov LEFT JOIN "offer_colors" oc ON oc.id = ov."offerColorId"
  WHERE ov."vendorOfferId" = vo.id AND coalesce(ov."colorCode", oc."familyCode") IS NOT NULL) co ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT ov."sizeCode" ORDER BY ov."sizeCode") AS v
  FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id AND ov."sizeCode" IS NOT NULL) sz ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT regexp_replace(ov."identifierValue", '[[:space:]-]', '', 'g')) AS v
  FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id
    AND ov."identifierType" IN ('GTIN', 'EAN', 'UPC', 'ISBN') AND ov."identifierValue" IS NOT NULL) gt ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT m) AS v FROM (
    SELECT "via_match_mpn"(ov."identifierValue") AS m
    FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id AND ov."identifierType" = 'MPN'
    UNION
    SELECT "via_match_mpn"(ov.mpn) FROM "offer_variants" ov
    WHERE ov."vendorOfferId" = vo.id AND ov.mpn IS NOT NULL
    UNION
    SELECT "via_match_mpn"(vo.mpn)) x
  WHERE m IS NOT NULL) mp ON true
LEFT JOIN LATERAL (
  SELECT array_agg(url ORDER BY o) AS v FROM (
    SELECT m.url, row_number() OVER (ORDER BY ov.id, m."sortOrder", m.id) AS o
    FROM "offer_variant_media" m JOIN "offer_variants" ov ON ov.id = m."offerVariantId"
    WHERE ov."vendorOfferId" = vo.id AND m."mediaType" = 'IMAGE'
    ORDER BY o LIMIT 3) x) im ON true
WHERE vo."canonicalProductId" IS NULL AND vo.status = 'ACTIVE'
WITH DATA;

CREATE UNIQUE INDEX "match_index_entry" ON "match_index" (kind, entry_id);
-- nearest-k by text, one index per kind (10,000 offers never crowd out products)
CREATE INDEX "match_index_product_text" ON "match_index" USING gist (search_text gist_trgm_ops) WHERE kind = 'PRODUCT';
CREATE INDEX "match_index_offer_text" ON "match_index" USING gist (search_text gist_trgm_ops) WHERE kind = 'OFFER';
CREATE INDEX "match_index_gtins" ON "match_index" USING gin (gtins);
CREATE INDEX "match_index_mpns" ON "match_index" USING gin (mpns);
CREATE INDEX "match_index_brand" ON "match_index" (brand_id);
CREATE INDEX "match_index_type_group" ON "match_index" (type_group_code);
CREATE INDEX "match_index_vendor" ON "match_index" (vendor_id);

COMMIT;
