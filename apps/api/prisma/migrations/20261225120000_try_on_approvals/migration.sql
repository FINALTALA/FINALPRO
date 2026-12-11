-- «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1 (a university,
-- non-commercial feature). Additive only: one enum and one table; no
-- existing row or column changes, NO backfill.
--
-- A PLATFORM_ADMIN decides per offer COLOUR whether it may later be
-- offered for a virtual try-on. The table holds the decision only - no
-- person photo, no try-on result, nothing a shopper sees in V1.
--
--  * the colour belongs to the offer (composite key to offer_colors);
--  * at most ONE live (PENDING / APPROVED) row per colour (partial unique
--    index) - two administrators acting at once cannot both open one;
--  * every state has its own shape: who decided / revoked, when, and the
--    required note (REJECTED, REVOKED) come together;
--  * nothing here is ever rewritten when the product changes: an approval
--    lapses at read time (the colour's primary photo must still be
--    garmentImageUrl, the product must still be eligible).

-- CreateEnum
CREATE TYPE "TryOnApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED');

-- CreateTable
CREATE TABLE "try_on_approvals" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "offerColorId" TEXT NOT NULL,
    "garmentImageUrl" TEXT NOT NULL,
    "status" "TryOnApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "startedById" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "revokedById" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokeNote" TEXT,

    CONSTRAINT "try_on_approvals_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_garment_image_url"
  CHECK (char_length(btrim("garmentImageUrl")) > 0);
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_state_shape"
  CHECK (
    CASE "status"
      WHEN 'PENDING' THEN
        "decidedById" IS NULL AND "decidedAt" IS NULL AND "decisionNote" IS NULL
        AND "revokedById" IS NULL AND "revokedAt" IS NULL AND "revokeNote" IS NULL
      WHEN 'APPROVED' THEN
        "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL
        AND "revokedById" IS NULL AND "revokedAt" IS NULL AND "revokeNote" IS NULL
      WHEN 'REJECTED' THEN
        "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL
        AND "decisionNote" IS NOT NULL AND char_length(btrim("decisionNote")) BETWEEN 3 AND 1000
        AND "revokedById" IS NULL AND "revokedAt" IS NULL AND "revokeNote" IS NULL
      WHEN 'REVOKED' THEN
        "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL
        AND "revokedById" IS NOT NULL AND "revokedAt" IS NOT NULL
        AND "revokeNote" IS NOT NULL AND char_length(btrim("revokeNote")) BETWEEN 3 AND 1000
    END
  );

-- CreateIndex
CREATE INDEX "try_on_approvals_vendorOfferId_idx" ON "try_on_approvals"("vendorOfferId");

-- CreateIndex
CREATE INDEX "try_on_approvals_offerColorId_idx" ON "try_on_approvals"("offerColorId");

-- CreateIndex
CREATE INDEX "try_on_approvals_status_startedAt_idx" ON "try_on_approvals"("status", "startedAt");

-- One live (PENDING / APPROVED) review per colour.
CREATE UNIQUE INDEX "try_on_approvals_one_live_per_color" ON "try_on_approvals"("offerColorId") WHERE "status" IN ('PENDING', 'APPROVED');

-- AddForeignKey
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_vendorId_vendorOfferId_fkey" FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_vendorOfferId_offerColorId_fkey" FOREIGN KEY ("vendorOfferId", "offerColorId") REFERENCES "offer_colors"("vendorOfferId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "try_on_approvals" ADD CONSTRAINT "try_on_approvals_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
