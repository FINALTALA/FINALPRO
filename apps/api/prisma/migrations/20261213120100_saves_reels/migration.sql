-- «الحفظ وأحببته» (2026-11-30): a saved reel = a `favorites` row with
-- targetType REEL and reelId set (additive; every existing row untouched).
-- One save per shopper per reel. A reel is never hard-deleted (deletedAt),
-- so ON DELETE CASCADE only covers a cleanup that removes the row itself.

ALTER TABLE "favorites" ADD COLUMN "reelId" TEXT;

ALTER TABLE "favorites"
  ADD CONSTRAINT "favorites_reelId_fkey" FOREIGN KEY ("reelId")
  REFERENCES "reels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "favorites_userId_reelId_key" ON "favorites"("userId", "reelId");
CREATE INDEX "favorites_reelId_idx" ON "favorites"("reelId");

-- Exactly one target, now three kinds (the Sprint 24 CHECK, extended).
ALTER TABLE "favorites" DROP CONSTRAINT "favorites_exactly_one_target";
ALTER TABLE "favorites" ADD CONSTRAINT "favorites_exactly_one_target" CHECK (
  ("targetType" = 'PRODUCT' AND "canonicalProductId" IS NOT NULL AND "offerVariantId" IS NULL AND "reelId" IS NULL)
  OR
  ("targetType" = 'OFFER' AND "offerVariantId" IS NOT NULL AND "canonicalProductId" IS NULL AND "reelId" IS NULL)
  OR
  ("targetType" = 'REEL' AND "reelId" IS NOT NULL AND "canonicalProductId" IS NULL AND "offerVariantId" IS NULL)
);
