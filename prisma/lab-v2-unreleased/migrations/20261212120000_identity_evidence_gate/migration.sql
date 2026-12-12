-- VIA Phase 5 batch 2 (2026-12-04): the evidence gate.
--
--  * vendor_offers."identityTrust": how the model link was established -
--    CORROBORATED (the store's current confirmation + strong evidence) or
--    VERIFIED (the platform admin, with strong evidence). NULL while linked
--    = a LEGACY link made before the gate (D-1); it is re-verified by an
--    explicit, separately-run step - never by this migration. No data is
--    changed here.
--  * identity_evidence: append-only record of the evidence for / against a
--    link. A wrong row is neutralised by a NEW INVALIDATION row.
--  * identity_verification_requests: links wanted (or disputed) but not
--    established - awaiting the platform admin. One PENDING per pair.
--
-- The link itself stays on vendor_offers."canonicalProductId" /
-- offer_variants."canonicalVariantId" (batch 1) - no second copy.

-- CreateEnum
CREATE TYPE "IdentityTrust" AS ENUM ('CORROBORATED', 'VERIFIED');

-- CreateEnum
CREATE TYPE "IdentityEvidenceKind" AS ENUM ('GTIN_VALID_MATCH', 'GTIN_CHECKSUM_INVALID', 'GTIN_CONFLICT', 'BRAND_MPN_VARIANT', 'BRAND_MPN_MODEL', 'MPN_WITHOUT_BRAND', 'VIA_CODE', 'SUPPLIER_CODE_SCOPED', 'STORE_CODE', 'IMAGE_REUSE_PHASH', 'IMAGE_EMBEDDING_SIM', 'TEXT_SIM', 'ATTRIBUTE_CONTRADICTION', 'ENGINE_RANK', 'SELLER_CONFIRM', 'SELLER_CONFIRM_LEGACY', 'SELLER_RECONFIRM', 'SELLER_REJECT', 'SELLER_WITHDRAW', 'SECOND_SELLER_CONFIRM', 'REPORT', 'REVIEWER_RECOMMENDATION', 'ADMIN_INSPECTION', 'ADMIN_DECISION', 'INVALIDATION');

-- CreateEnum
CREATE TYPE "IdentityEvidencePolarity" AS ENUM ('SUPPORTS', 'OPPOSES', 'NEUTRAL');

-- CreateEnum
CREATE TYPE "IdentityEvidenceStrength" AS ENUM ('STRONG', 'MEDIUM', 'WEAK', 'NEUTRAL');

-- CreateEnum
CREATE TYPE "IdentityEvidenceScope" AS ENUM ('VARIANT', 'PRODUCT', 'NONE');

-- CreateEnum
CREATE TYPE "IdentityRequestOrigin" AS ENUM ('SELLER_EXACT_PROPOSAL', 'SELLER_REVIEW_CANDIDATE', 'LEGACY_LINK', 'SYSTEM_DISPUTE', 'ADMIN_DISPUTE', 'REPORT');

-- CreateEnum
CREATE TYPE "IdentityRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'SUPERSEDED');

-- AlterTable
ALTER TABLE "vendor_offers" ADD COLUMN     "identityTrust" "IdentityTrust";

-- CreateTable
CREATE TABLE "identity_evidence" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "offerVariantId" TEXT,
    "canonicalProductId" TEXT,
    "canonicalVariantId" TEXT,
    "kind" "IdentityEvidenceKind" NOT NULL,
    "polarity" "IdentityEvidencePolarity" NOT NULL,
    "strength" "IdentityEvidenceStrength" NOT NULL,
    "scope" "IdentityEvidenceScope" NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorRole" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "invalidatesEvidenceId" TEXT,
    "requestId" TEXT,
    "correlationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "identity_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_verification_requests" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "canonicalProductId" TEXT NOT NULL,
    "variantLinks" JSONB NOT NULL DEFAULT '[]',
    "origin" "IdentityRequestOrigin" NOT NULL,
    "status" "IdentityRequestStatus" NOT NULL DEFAULT 'PENDING',
    "missing" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "evidenceFingerprint" TEXT,
    "sourceRef" TEXT,
    "requestedByUserId" TEXT,
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "identity_verification_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "identity_evidence_invalidatesEvidenceId_key" ON "identity_evidence"("invalidatesEvidenceId");

-- CreateIndex
CREATE INDEX "identity_evidence_vendorOfferId_canonicalProductId_idx" ON "identity_evidence"("vendorOfferId", "canonicalProductId");

-- CreateIndex
CREATE INDEX "identity_evidence_offerVariantId_idx" ON "identity_evidence"("offerVariantId");

-- CreateIndex
CREATE INDEX "identity_evidence_requestId_idx" ON "identity_evidence"("requestId");

-- CreateIndex
CREATE INDEX "identity_verification_requests_status_createdAt_idx" ON "identity_verification_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "identity_verification_requests_vendorOfferId_idx" ON "identity_verification_requests"("vendorOfferId");

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_vendorId_vendorOfferId_fkey" FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_offerVariantId_fkey" FOREIGN KEY ("offerVariantId") REFERENCES "offer_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_canonicalProductId_fkey" FOREIGN KEY ("canonicalProductId") REFERENCES "canonical_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_canonicalVariantId_fkey" FOREIGN KEY ("canonicalVariantId") REFERENCES "canonical_product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_invalidatesEvidenceId_fkey" FOREIGN KEY ("invalidatesEvidenceId") REFERENCES "identity_evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "identity_verification_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_verification_requests" ADD CONSTRAINT "identity_verification_requests_vendorId_vendorOfferId_fkey" FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_verification_requests" ADD CONSTRAINT "identity_verification_requests_canonicalProductId_fkey" FOREIGN KEY ("canonicalProductId") REFERENCES "canonical_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_verification_requests" ADD CONSTRAINT "identity_verification_requests_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_verification_requests" ADD CONSTRAINT "identity_verification_requests_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ------------------------------------------------------------ checks
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_identity_trust_needs_link"
  CHECK ("identityTrust" IS NULL OR "canonicalProductId" IS NOT NULL);

ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_invalidation_shape"
  CHECK (("kind" = 'INVALIDATION') = ("invalidatesEvidenceId" IS NOT NULL));
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_actor_type"
  CHECK ("actorType" IN ('USER', 'SYSTEM', 'ENGINE'));
ALTER TABLE "identity_evidence" ADD CONSTRAINT "identity_evidence_user_actor"
  CHECK (("actorType" = 'USER') = ("actorUserId" IS NOT NULL));

ALTER TABLE "identity_verification_requests" ADD CONSTRAINT "identity_requests_decided_shape"
  CHECK (("status" = 'PENDING') = ("decidedAt" IS NULL));

-- at most one PENDING request per (offer, product)
CREATE UNIQUE INDEX "identity_requests_one_pending"
  ON "identity_verification_requests" ("vendorOfferId", "canonicalProductId")
  WHERE "status" = 'PENDING';

-- ------------------------------------------------------------ append-only
CREATE FUNCTION "identity_evidence_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'IDENTITY_EVIDENCE_APPEND_ONLY: identity_evidence rows are never changed or removed (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "identity_evidence_no_update_delete"
  BEFORE UPDATE OR DELETE ON "identity_evidence"
  FOR EACH ROW EXECUTE FUNCTION "identity_evidence_append_only"();
CREATE TRIGGER "identity_evidence_no_truncate"
  BEFORE TRUNCATE ON "identity_evidence"
  FOR EACH STATEMENT EXECUTE FUNCTION "identity_evidence_append_only"();

-- an INVALIDATION row must point at evidence of the SAME offer
CREATE FUNCTION "identity_evidence_invalidation_same_offer"() RETURNS trigger AS $$
BEGIN
  IF NEW."invalidatesEvidenceId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "identity_evidence" e
     WHERE e."id" = NEW."invalidatesEvidenceId"
       AND e."vendorOfferId" = NEW."vendorOfferId"
       AND e."kind" <> 'INVALIDATION'
  ) THEN
    RAISE EXCEPTION 'IDENTITY_EVIDENCE_INVALIDATION_TARGET: % is not evidence of offer %', NEW."invalidatesEvidenceId", NEW."vendorOfferId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "identity_evidence_invalidation_same_offer"
  BEFORE INSERT ON "identity_evidence"
  FOR EACH ROW EXECUTE FUNCTION "identity_evidence_invalidation_same_offer"();

-- ------------------------------------------------------------ revision
-- batch 1's trigger, now also on a trust change (CAS covers trust too)
DROP TRIGGER "vendor_offers_identity_revision" ON "vendor_offers";
CREATE TRIGGER "vendor_offers_identity_revision"
  BEFORE UPDATE ON "vendor_offers"
  FOR EACH ROW
  WHEN (OLD."canonicalProductId" IS DISTINCT FROM NEW."canonicalProductId"
     OR OLD."identityTrust" IS DISTINCT FROM NEW."identityTrust")
  EXECUTE FUNCTION "vendor_offers_identity_revision"();
