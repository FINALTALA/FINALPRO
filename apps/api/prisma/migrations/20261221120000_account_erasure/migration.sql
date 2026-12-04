-- «أمان حساب المتسوقة ودورة إغلاقه» (2026-12-04)
--
-- erasureEligibleAt: WHEN a deactivated account may be finally erased - set
-- only by a deactivation under this policy (deactivation + 30 days) and
-- cleared by a reactivation. Accounts deactivated BEFORE this release keep
-- NULL: the erasure sweep never touches them (left for review / an explicit
-- administrative decision later). Nothing is back-filled.
--
-- erasedAt: set by the erasure sweep once the personal data is gone. An
-- erased account is never reactivated and never signs in.
ALTER TABLE "users" ADD COLUMN "erasureEligibleAt" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "erasedAt" TIMESTAMP(3);

-- only a deactivated account is ever eligible, or erased
ALTER TABLE "users" ADD CONSTRAINT "users_erasure_needs_deactivation_check"
  CHECK (("erasureEligibleAt" IS NULL AND "erasedAt" IS NULL) OR "deactivatedAt" IS NOT NULL);
