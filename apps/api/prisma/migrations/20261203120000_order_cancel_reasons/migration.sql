-- «نافذة إلغاء أوضح» (2026-11-25). Additive only, NO backfill: the structured
-- reason the owner / a branch employee chose when cancelling a whole order.
-- The shopper is shown a fixed message for it (never the team's own text,
-- which stays in "cancellationReason" + the audit). Older cancellations and
-- the other cancellation paths (the shopper's own, the timeouts) keep it null.

-- AlterTable
ALTER TABLE "branch_orders" ADD COLUMN     "cancellationReasonCode" TEXT;

-- the closed list
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_cancellationReasonCode_check"
  CHECK ("cancellationReasonCode" IS NULL OR "cancellationReasonCode" IN
    ('CUSTOMER_REQUEST', 'OUT_OF_STOCK', 'ITEM_DAMAGED', 'CUSTOMER_UNREACHABLE', 'DUPLICATE_ORDER', 'OTHER'));
