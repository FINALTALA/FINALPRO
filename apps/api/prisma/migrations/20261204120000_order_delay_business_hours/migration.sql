-- «وعد التجهيز وسلامة التشغيل» (2026-11-25). Additive only, NO backfill:
--  * branch_orders."delayDueAt": the business-hours deadline of the order's
--    current stage (not started: 2 opening hours from creation; preparing:
--    2 opening hours from the recorded start). Written by start-preparation
--    and refreshed by the fulfilment exception sweep; null until computed.
--  * branch_orders."pickupCodeFailedAttempts" / "pickupCodeLockedUntil": the
--    pickup-code guessing guard (wrong codes in a row; a temporary lock).

-- AlterTable
ALTER TABLE "branch_orders" ADD COLUMN     "delayDueAt" TIMESTAMP(3),
ADD COLUMN     "pickupCodeFailedAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pickupCodeLockedUntil" TIMESTAMP(3);

ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_pickupCodeFailedAttempts_check"
  CHECK ("pickupCodeFailedAttempts" >= 0);
