-- VIA Phase 5 batch 3: a merge is a recorded operation that can be reverted.
-- The manifest lists every row the merge moved (offers, exact links,
-- proposals, review candidates, reviews, favourites, comparison and
-- collection items, size guides, identity requests, carried evidence) with
-- the values it found and left, so a revert can restore them under
-- compare-and-set: a row changed since is a declared conflict, never
-- overwritten. Additive only: a new table and an enum; no data is changed.

CREATE TYPE "CanonicalProductMergeStatus" AS ENUM ('APPLIED', 'REVERTED');

CREATE TABLE "canonical_product_merges" (
    "id" TEXT NOT NULL,
    "loserId" TEXT NOT NULL,
    "survivorId" TEXT NOT NULL,
    "status" "CanonicalProductMergeStatus" NOT NULL DEFAULT 'APPLIED',
    "manifest" JSONB NOT NULL,
    "actorId" TEXT,
    "correlationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revertedAt" TIMESTAMP(3),
    "revertedById" TEXT,
    "revertCorrelationId" TEXT,

    CONSTRAINT "canonical_product_merges_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "canonical_product_merges_distinct" CHECK ("loserId" <> "survivorId"),
    CONSTRAINT "canonical_product_merges_reverted_shape" CHECK (
      ("status" = 'REVERTED') = ("revertedAt" IS NOT NULL AND "revertedById" IS NOT NULL)
    )
);

CREATE INDEX "canonical_product_merges_loserId_idx" ON "canonical_product_merges"("loserId");
CREATE INDEX "canonical_product_merges_survivorId_idx" ON "canonical_product_merges"("survivorId");

-- at most one APPLIED merge per loser (a reverted one can be merged again)
CREATE UNIQUE INDEX "canonical_product_merges_one_applied_per_loser"
  ON "canonical_product_merges" ("loserId") WHERE "status" = 'APPLIED';

ALTER TABLE "canonical_product_merges" ADD CONSTRAINT "canonical_product_merges_loserId_fkey" FOREIGN KEY ("loserId") REFERENCES "canonical_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "canonical_product_merges" ADD CONSTRAINT "canonical_product_merges_survivorId_fkey" FOREIGN KEY ("survivorId") REFERENCES "canonical_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
