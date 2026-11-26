-- «ريلز المتجر» (2026-11-26): a store's own short vertical videos, each linked to
-- 1-10 of its products. Additive only (two new tables + one enum); no backfill.
-- CreateEnum
CREATE TYPE "ReelStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'HIDDEN');

-- CreateTable
CREATE TABLE "reels" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "ReelStatus" NOT NULL DEFAULT 'DRAFT',
    "videoFile" TEXT NOT NULL,
    "posterFile" TEXT,
    "widthPx" INTEGER NOT NULL,
    "heightPx" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "viewCount" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "hiddenAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "fileDeletedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reel_products" (
    "reelId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reel_products_pkey" PRIMARY KEY ("reelId","vendorOfferId")
);

-- CreateIndex
CREATE INDEX "reels_vendorId_status_publishedAt_idx" ON "reels"("vendorId", "status", "publishedAt" DESC);

-- CreateIndex
CREATE INDEX "reels_deletedAt_idx" ON "reels"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "reels_vendorId_id_key" ON "reels"("vendorId", "id");

-- CreateIndex
CREATE INDEX "reel_products_vendorOfferId_idx" ON "reel_products"("vendorOfferId");

-- CreateIndex
CREATE UNIQUE INDEX "reel_products_reelId_sortOrder_key" ON "reel_products"("reelId", "sortOrder");

-- AddForeignKey
ALTER TABLE "reels" ADD CONSTRAINT "reels_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reels" ADD CONSTRAINT "reels_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reel_products" ADD CONSTRAINT "reel_products_vendorId_reelId_fkey" FOREIGN KEY ("vendorId", "reelId") REFERENCES "reels"("vendorId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reel_products" ADD CONSTRAINT "reel_products_vendorId_vendorOfferId_fkey" FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The file facts the server read (mp4box): MP4 / H.264, portrait, <= 30 s, <= 25 MB.
ALTER TABLE "reels" ADD CONSTRAINT "reels_video_limits_check"
  CHECK ("widthPx" > 0 AND "heightPx" > "widthPx"
     AND "durationMs" BETWEEN 1 AND 30000
     AND "sizeBytes" BETWEEN 1 AND 26214400);

-- Published (or hidden after publishing) always has its first publish time;
-- a draft never has one; hiddenAt only on a hidden reel.
ALTER TABLE "reels" ADD CONSTRAINT "reels_state_check"
  CHECK (("status" = 'DRAFT' AND "publishedAt" IS NULL AND "hiddenAt" IS NULL)
      OR ("status" = 'PUBLISHED' AND "publishedAt" IS NOT NULL AND "hiddenAt" IS NULL)
      OR ("status" = 'HIDDEN' AND "publishedAt" IS NOT NULL AND "hiddenAt" IS NOT NULL));

ALTER TABLE "reels" ADD CONSTRAINT "reels_view_count_check" CHECK ("viewCount" >= 0);

-- The file is only ever removed after the reel was deleted.
ALTER TABLE "reels" ADD CONSTRAINT "reels_file_deleted_check"
  CHECK ("fileDeletedAt" IS NULL OR "deletedAt" IS NOT NULL);

ALTER TABLE "reel_products" ADD CONSTRAINT "reel_products_sort_order_check"
  CHECK ("sortOrder" BETWEEN 0 AND 9);
