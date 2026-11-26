-- «قصص المتجر» + reactions + reports (2026-11-26). Additive only (three new
-- tables, four enums); no backfill.
-- CreateEnum
CREATE TYPE "StoryStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'REMOVED');

-- CreateEnum
CREATE TYPE "ReactionEmoji" AS ENUM ('HEART', 'SPARKLES', 'FIRE', 'HEART_EYES');

-- CreateEnum
CREATE TYPE "ContentReportReason" AS ENUM ('INAPPROPRIATE', 'MISLEADING', 'COPYRIGHT', 'OTHER');

-- CreateEnum
CREATE TYPE "ContentReportStatus" AS ENUM ('PENDING', 'UPHELD', 'DISMISSED');

-- CreateTable
CREATE TABLE "stories" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "StoryStatus" NOT NULL DEFAULT 'DRAFT',
    "mediaType" "MediaType" NOT NULL,
    "mediaFile" TEXT NOT NULL,
    "posterFile" TEXT,
    "widthPx" INTEGER,
    "heightPx" INTEGER,
    "durationMs" INTEGER,
    "sizeBytes" INTEGER NOT NULL,
    "offerVendorId" TEXT,
    "vendorOfferId" TEXT,
    "viewCount" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "fileDeletedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "content_reactions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reelId" TEXT,
    "storyId" TEXT,
    "emoji" "ReactionEmoji" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "content_reactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "content_reports" (
    "id" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reelId" TEXT,
    "storyId" TEXT,
    "reason" "ContentReportReason" NOT NULL,
    "note" TEXT,
    "status" "ContentReportStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stories_vendorId_status_expiresAt_idx" ON "stories"("vendorId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "stories_status_expiresAt_idx" ON "stories"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "stories_vendorId_id_key" ON "stories"("vendorId", "id");

-- CreateIndex
CREATE INDEX "content_reactions_reelId_idx" ON "content_reactions"("reelId");

-- CreateIndex
CREATE INDEX "content_reactions_storyId_idx" ON "content_reactions"("storyId");

-- CreateIndex
CREATE UNIQUE INDEX "content_reactions_userId_reelId_key" ON "content_reactions"("userId", "reelId");

-- CreateIndex
CREATE UNIQUE INDEX "content_reactions_userId_storyId_key" ON "content_reactions"("userId", "storyId");

-- CreateIndex
CREATE INDEX "content_reports_status_idx" ON "content_reports"("status");

-- CreateIndex
CREATE UNIQUE INDEX "content_reports_reporterId_reelId_key" ON "content_reports"("reporterId", "reelId");

-- CreateIndex
CREATE UNIQUE INDEX "content_reports_reporterId_storyId_key" ON "content_reports"("reporterId", "storyId");

-- AddForeignKey
ALTER TABLE "stories" ADD CONSTRAINT "stories_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stories" ADD CONSTRAINT "stories_offerVendorId_vendorOfferId_fkey" FOREIGN KEY ("offerVendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stories" ADD CONSTRAINT "stories_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reactions" ADD CONSTRAINT "content_reactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reactions" ADD CONSTRAINT "content_reactions_reelId_fkey" FOREIGN KEY ("reelId") REFERENCES "reels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reactions" ADD CONSTRAINT "content_reactions_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "stories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_reelId_fkey" FOREIGN KEY ("reelId") REFERENCES "reels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "stories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The file facts the server read: an image <= 5 MB; a video MP4 / H.264,
-- portrait, <= 15 s, <= 15 MB.
ALTER TABLE "stories" ADD CONSTRAINT "stories_media_limits_check"
  CHECK (("mediaType" = 'IMAGE' AND "durationMs" IS NULL AND "posterFile" IS NULL
          AND "sizeBytes" BETWEEN 1 AND 5242880)
      OR ("mediaType" = 'VIDEO' AND "durationMs" BETWEEN 1 AND 15000
          AND "widthPx" > 0 AND "heightPx" > "widthPx"
          AND "sizeBytes" BETWEEN 1 AND 15728640));

-- A story ends exactly 24 hours after it was published.
ALTER TABLE "stories" ADD CONSTRAINT "stories_state_check"
  CHECK (("status" = 'DRAFT' AND "publishedAt" IS NULL AND "expiresAt" IS NULL AND "removedAt" IS NULL)
      OR ("status" = 'PUBLISHED' AND "publishedAt" IS NOT NULL
          AND "expiresAt" = "publishedAt" + interval '24 hours' AND "removedAt" IS NULL)
      OR ("status" = 'REMOVED' AND "publishedAt" IS NOT NULL
          AND "expiresAt" = "publishedAt" + interval '24 hours' AND "removedAt" IS NOT NULL));

-- The product (optional) belongs to the story's own store.
ALTER TABLE "stories" ADD CONSTRAINT "stories_offer_same_vendor_check"
  CHECK (("vendorOfferId" IS NULL AND "offerVendorId" IS NULL)
      OR ("vendorOfferId" IS NOT NULL AND "offerVendorId" = "vendorId"));

ALTER TABLE "stories" ADD CONSTRAINT "stories_view_count_check" CHECK ("viewCount" >= 0);

-- A file is only removed once the story is no longer public.
ALTER TABLE "stories" ADD CONSTRAINT "stories_file_deleted_check"
  CHECK ("fileDeletedAt" IS NULL OR "status" <> 'DRAFT');

-- Exactly one target per reaction / report.
ALTER TABLE "content_reactions" ADD CONSTRAINT "content_reactions_one_target_check"
  CHECK (("reelId" IS NULL) <> ("storyId" IS NULL));
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_one_target_check"
  CHECK (("reelId" IS NULL) <> ("storyId" IS NULL));

-- «سبب آخر» needs words; a note is short; a decision carries who / when.
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_note_check"
  CHECK (("note" IS NULL OR char_length("note") <= 500)
     AND ("reason" <> 'OTHER' OR char_length(btrim(coalesce("note", ''))) >= 10));
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_decision_check"
  CHECK (("status" = 'PENDING' AND "decidedById" IS NULL AND "decidedAt" IS NULL)
      OR ("status" <> 'PENDING' AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL));
