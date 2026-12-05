-- VIA Phase 5.2 (fix): durable identity work.
-- A re-check after a data change, and the escalation of a shopper's match
-- report, are written in the SAME transaction as the change / the report
-- and run right after commit; a failure is retried with backoff and stays
-- visible (FAILED, then DEAD) - never a silent success.
-- Additive only: a new table and two enums. No data is changed.

CREATE TYPE "IdentityRecheckKind" AS ENUM ('RECHECK', 'REPORT');

CREATE TYPE "IdentityRecheckStatus" AS ENUM ('PENDING', 'PROCESSING', 'DONE', 'FAILED', 'DEAD');

CREATE TABLE "identity_recheck_jobs" (
    "id" TEXT NOT NULL,
    "kind" "IdentityRecheckKind" NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "offerVariantId" TEXT,
    "reportId" TEXT,
    "reporterUserId" TEXT,
    "cause" TEXT NOT NULL,
    "correlationId" TEXT NOT NULL,
    "status" "IdentityRecheckStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lockToken" TEXT,
    "lastError" TEXT,
    "outcome" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "identity_recheck_jobs_pkey" PRIMARY KEY ("id"),
    -- a REPORT job names its report, variant and reporter; a RECHECK none of them
    CONSTRAINT "identity_recheck_jobs_kind_shape" CHECK (
      ("kind" = 'REPORT' AND "reportId" IS NOT NULL AND "offerVariantId" IS NOT NULL AND "reporterUserId" IS NOT NULL)
      OR ("kind" = 'RECHECK' AND "reportId" IS NULL AND "reporterUserId" IS NULL)
    ),
    CONSTRAINT "identity_recheck_jobs_done_shape" CHECK (("status" = 'DONE') = ("completedAt" IS NOT NULL)),
    CONSTRAINT "identity_recheck_jobs_attempts" CHECK ("attemptCount" >= 0)
);

CREATE INDEX "identity_recheck_jobs_status_availableAt_idx" ON "identity_recheck_jobs"("status", "availableAt");

CREATE INDEX "identity_recheck_jobs_vendorOfferId_idx" ON "identity_recheck_jobs"("vendorOfferId");

-- one waiting re-check per offer (a newer change joins it - the re-check
-- reads the committed state when it runs; a FAILED one retries on its own,
-- harmlessly: re-checks are idempotent); one escalation per report, ever
CREATE UNIQUE INDEX "identity_recheck_jobs_one_pending_recheck"
  ON "identity_recheck_jobs" ("vendorOfferId")
  WHERE "kind" = 'RECHECK' AND "status" = 'PENDING';

CREATE UNIQUE INDEX "identity_recheck_jobs_one_per_report"
  ON "identity_recheck_jobs" ("reportId")
  WHERE "kind" = 'REPORT';
