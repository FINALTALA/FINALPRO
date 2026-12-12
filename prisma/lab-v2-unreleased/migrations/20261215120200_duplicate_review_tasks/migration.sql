-- VIA Phase 6.6 - possible duplicates of a store's own product, found
-- before confirming (a warning only) and after publishing (this table).
--
-- A duplicate task never blocks, merges, unpublishes or links anything: it
-- tells the store that two of ITS OWN offers look like the same product,
-- with the signals that suggest it, until the store resolves it. ONE task
-- per pair of offers, ever: a repeated or concurrent scan finds the same
-- pair and changes nothing, and a pair the store resolved is not reopened
-- by a later scan (the store already decided about it).
--
-- The scan itself is a DUPLICATE_SCAN job of identity_recheck_jobs (one
-- waiting scan per offer), written atomically with the publication.
-- Additive only: a new table and enum; the job table's shape check is
-- widened to the new kind (existing rows all keep satisfying it).

ALTER TABLE "identity_recheck_jobs" DROP CONSTRAINT "identity_recheck_jobs_kind_shape";
ALTER TABLE "identity_recheck_jobs" ADD CONSTRAINT "identity_recheck_jobs_kind_shape" CHECK (
  ("kind" = 'REPORT' AND "reportId" IS NOT NULL AND "offerVariantId" IS NOT NULL AND "reporterUserId" IS NOT NULL)
  OR ("kind" = 'RECHECK' AND "reportId" IS NULL AND "reporterUserId" IS NULL)
  OR ("kind" = 'DUPLICATE_SCAN' AND "reportId" IS NULL AND "reporterUserId" IS NULL AND "offerVariantId" IS NULL)
);

-- one waiting scan per offer (a later publication joins it)
CREATE UNIQUE INDEX "identity_recheck_jobs_one_pending_duplicate_scan"
  ON "identity_recheck_jobs" ("vendorOfferId")
  WHERE "kind" = 'DUPLICATE_SCAN' AND "status" = 'PENDING';

CREATE TYPE "DuplicateTaskStatus" AS ENUM ('OPEN', 'NOT_DUPLICATE', 'DUPLICATE_CONFIRMED');

CREATE TABLE "duplicate_review_tasks" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    -- the pair, ordered (offerAId < offerBId): both offers of this store
    "offerAId" TEXT NOT NULL,
    "offerBId" TEXT NOT NULL,
    "pairKey" TEXT NOT NULL,
    "signals" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "score" DOUBLE PRECISION NOT NULL,
    "status" "DuplicateTaskStatus" NOT NULL DEFAULT 'OPEN',
    "foundByJobId" TEXT,
    "resolvedByUserId" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "duplicate_review_tasks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "duplicate_review_tasks_ordered_pair" CHECK ("offerAId" < "offerBId"),
    CONSTRAINT "duplicate_review_tasks_pair_key" CHECK ("pairKey" = "offerAId" || ':' || "offerBId"),
    CONSTRAINT "duplicate_review_tasks_resolved_shape" CHECK (
      ("status" = 'OPEN') = ("resolvedAt" IS NULL AND "resolvedByUserId" IS NULL)
    )
);

CREATE UNIQUE INDEX "duplicate_review_tasks_one_per_pair" ON "duplicate_review_tasks" ("pairKey");
CREATE INDEX "duplicate_review_tasks_vendor_status_idx" ON "duplicate_review_tasks" ("vendorId", "status", "createdAt");

ALTER TABLE "duplicate_review_tasks" ADD CONSTRAINT "duplicate_review_tasks_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "duplicate_review_tasks" ADD CONSTRAINT "duplicate_review_tasks_offerAId_fkey" FOREIGN KEY ("offerAId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "duplicate_review_tasks" ADD CONSTRAINT "duplicate_review_tasks_offerBId_fkey" FOREIGN KEY ("offerBId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "duplicate_review_tasks" ADD CONSTRAINT "duplicate_review_tasks_resolvedByUserId_fkey" FOREIGN KEY ("resolvedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
