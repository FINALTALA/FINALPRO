-- VIA Phase 5 batch 4: two STANDALONE offers of two stores that look like the
-- same product - a store proposes a shared identity, the platform admin
-- decides. A proposal never links anything by itself; accepting it creates
-- the shared product (DRAFT, the normal review cycle) and links both offers
-- through the evidence gate, in one transaction, only if both offers are
-- still exactly as proposed (identityRevision and the matching evidence
-- fingerprint are pinned here).
-- Additive only: a new table and an enum; no data is changed.

CREATE TYPE "SharedIdentityProposalStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED');

CREATE TABLE "shared_identity_proposals" (
    "id" TEXT NOT NULL,
    "offerAId" TEXT NOT NULL,
    "vendorAId" TEXT NOT NULL,
    "offerARevision" INTEGER NOT NULL,
    "offerBId" TEXT NOT NULL,
    "vendorBId" TEXT NOT NULL,
    "offerBRevision" INTEGER NOT NULL,
    -- the unordered pair (least:greatest) - one proposal per pair at a time
    "pairKey" TEXT NOT NULL,
    "reasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- the matching evidence the proposal was made on (both offers' real brand
    -- and valid global barcodes, SHA-256 of canonical JSON) - re-checked under
    -- the locks on acceptance: a changed barcode / brand refuses it
    "evidenceFingerprint" TEXT NOT NULL,
    "status" "SharedIdentityProposalStatus" NOT NULL DEFAULT 'PENDING',
    "proposedByUserId" TEXT NOT NULL,
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "canonicalProductId" TEXT,
    "manifestId" TEXT,
    "manifestSha256" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_identity_proposals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_identity_proposals_two_offers" CHECK ("offerAId" <> "offerBId"),
    CONSTRAINT "shared_identity_proposals_two_stores" CHECK ("vendorAId" <> "vendorBId"),
    CONSTRAINT "shared_identity_proposals_pair_key" CHECK (
      "pairKey" = LEAST("offerAId", "offerBId") || ':' || GREATEST("offerAId", "offerBId")
    ),
    CONSTRAINT "shared_identity_proposals_decided_shape" CHECK (
      ("status" = 'PENDING') = ("decidedAt" IS NULL AND "decidedByUserId" IS NULL)
    ),
    CONSTRAINT "shared_identity_proposals_accepted_shape" CHECK (
      ("status" = 'ACCEPTED') = ("canonicalProductId" IS NOT NULL)
    )
);

CREATE INDEX "shared_identity_proposals_status_createdAt_idx" ON "shared_identity_proposals"("status", "createdAt");
CREATE INDEX "shared_identity_proposals_vendorAId_idx" ON "shared_identity_proposals"("vendorAId");

-- one waiting proposal per pair, and a pair accepted once (no second shared identity)
CREATE UNIQUE INDEX "shared_identity_proposals_one_pending_pair"
  ON "shared_identity_proposals" ("pairKey") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "shared_identity_proposals_one_accepted_pair"
  ON "shared_identity_proposals" ("pairKey") WHERE "status" = 'ACCEPTED';

ALTER TABLE "shared_identity_proposals" ADD CONSTRAINT "shared_identity_proposals_offerAId_fkey" FOREIGN KEY ("offerAId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "shared_identity_proposals" ADD CONSTRAINT "shared_identity_proposals_offerBId_fkey" FOREIGN KEY ("offerBId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "shared_identity_proposals" ADD CONSTRAINT "shared_identity_proposals_canonicalProductId_fkey" FOREIGN KEY ("canonicalProductId") REFERENCES "canonical_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "shared_identity_proposals" ADD CONSTRAINT "shared_identity_proposals_proposedByUserId_fkey" FOREIGN KEY ("proposedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "shared_identity_proposals" ADD CONSTRAINT "shared_identity_proposals_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
