-- «أدوات وتقارير المخزون والجرد الشامل بالمسح» (2026-11-26). Additive only -
-- two new tables, one enum, one nullable column; no existing row changes.
--
--  * stock_count_sessions: a full count of ONE branch (optionally one
--    taxonomy category), DRAFT -> COMMITTED | CANCELLED. At most one DRAFT
--    per branch (partial unique index). Nothing in branch_stock changes
--    while it is a draft; only the commit writes (one COUNT_CORRECTION per
--    line that differs, linked by stock_movements.countSessionId).
--  * stock_count_session_lines: one colour x size of the session - the
--    physical count when it entered the session (baselinePhysical), what was
--    counted (scans / typed), and when it was last counted (NULL = not yet:
--    reviewed as 0).

-- CreateEnum
CREATE TYPE "StockCountSessionStatus" AS ENUM ('DRAFT', 'COMMITTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "stock_count_sessions" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "status" "StockCountSessionStatus" NOT NULL DEFAULT 'DRAFT',
    "categoryCode" TEXT,
    "startedById" TEXT NOT NULL,
    "startedByRole" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committedById" TEXT,
    "committedAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,

    CONSTRAINT "stock_count_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_count_sessions_role_check" CHECK ("startedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE')),
    CONSTRAINT "stock_count_sessions_state_check" CHECK (
      ("status" = 'DRAFT' AND "committedAt" IS NULL AND "cancelledAt" IS NULL)
      OR ("status" = 'COMMITTED' AND "committedAt" IS NOT NULL AND "committedById" IS NOT NULL AND "cancelledAt" IS NULL)
      OR ("status" = 'CANCELLED' AND "cancelledAt" IS NOT NULL AND "cancelledById" IS NOT NULL AND "committedAt" IS NULL))
);

-- CreateTable
CREATE TABLE "stock_count_session_lines" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "offerVariantId" TEXT NOT NULL,
    "baselinePhysical" INTEGER NOT NULL,
    "counted" INTEGER NOT NULL DEFAULT 0,
    "scans" INTEGER NOT NULL DEFAULT 0,
    "countedAt" TIMESTAMP(3),
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_count_session_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_count_session_lines_numbers_check" CHECK ("baselinePhysical" >= 0 AND "counted" >= 0 AND "scans" >= 0)
);

-- AlterTable
ALTER TABLE "stock_movements" ADD COLUMN "countSessionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "stock_count_sessions_one_draft_per_branch" ON "stock_count_sessions"("branchId") WHERE "status" = 'DRAFT';
CREATE INDEX "stock_count_sessions_vendorId_branchId_startedAt_idx" ON "stock_count_sessions"("vendorId", "branchId", "startedAt");
CREATE UNIQUE INDEX "stock_count_session_lines_sessionId_offerVariantId_key" ON "stock_count_session_lines"("sessionId", "offerVariantId");
CREATE INDEX "stock_movements_countSessionId_idx" ON "stock_movements"("countSessionId");

-- AddForeignKey
ALTER TABLE "stock_count_sessions" ADD CONSTRAINT "stock_count_sessions_vendorId_branchId_fkey" FOREIGN KEY ("vendorId", "branchId") REFERENCES "store_branches"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_sessions" ADD CONSTRAINT "stock_count_sessions_categoryCode_fkey" FOREIGN KEY ("categoryCode") REFERENCES "taxonomy_categories"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_sessions" ADD CONSTRAINT "stock_count_sessions_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_sessions" ADD CONSTRAINT "stock_count_sessions_committedById_fkey" FOREIGN KEY ("committedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_sessions" ADD CONSTRAINT "stock_count_sessions_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_session_lines" ADD CONSTRAINT "stock_count_session_lines_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "stock_count_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_count_session_lines" ADD CONSTRAINT "stock_count_session_lines_vendorId_offerVariantId_fkey" FOREIGN KEY ("vendorId", "offerVariantId") REFERENCES "offer_variants"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_countSessionId_fkey" FOREIGN KEY ("countSessionId") REFERENCES "stock_count_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
