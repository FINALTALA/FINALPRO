-- VIA Phase 5.2 (fix): a shopper report is about ONE link as it was when
-- reported. The REPORT job keeps that link (model, exact variant link and
-- the offer's identityRevision), written atomically with the report; the
-- escalation records evidence / an admin request only while the link is
-- still exactly that one - a later link is never blamed for an old report.
-- Additive only (the table is new in this batch; no data is changed).

ALTER TABLE "identity_recheck_jobs"
  ADD COLUMN "reportedCanonicalProductId" TEXT,
  ADD COLUMN "reportedCanonicalVariantId" TEXT,
  ADD COLUMN "reportedIdentityRevision" INTEGER;

-- a REPORT job always carries the reported link; a RECHECK never does
ALTER TABLE "identity_recheck_jobs" ADD CONSTRAINT "identity_recheck_jobs_report_link_shape" CHECK (
  ("kind" = 'REPORT') = (
    "reportedCanonicalProductId" IS NOT NULL
    AND "reportedCanonicalVariantId" IS NOT NULL
    AND "reportedIdentityRevision" IS NOT NULL
  )
  AND ("kind" = 'REPORT' OR (
    "reportedCanonicalProductId" IS NULL
    AND "reportedCanonicalVariantId" IS NULL
    AND "reportedIdentityRevision" IS NULL
  ))
);
