-- «عدم استلام طلب الاستلام من الفرع» (2026-11-25, package C). Additive only,
-- NO backfill: a ready PICKUP order is held 7 days from "readyAt" - day-3 and
-- day-6 reminders to the shopper, then on day 7 «انتهت مهلة الاستلام - بانتظار
-- فحص الفرع» (a sub-state: still PREPARING + readyAt). Stock comes back only
-- when a member confirms «إعادة القطع للمخزون» (the existing cancellation,
-- reason NOT_COLLECTED). No fine, no ban, no points.

-- AlterEnum (the new values are not used by this migration itself)
ALTER TYPE "NotificationType" ADD VALUE 'PICKUP_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE 'PICKUP_FINAL_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE 'PICKUP_EXPIRED';

-- AlterTable
ALTER TABLE "branch_orders" ADD COLUMN     "pickupReminderSentAt" TIMESTAMP(3),
ADD COLUMN     "pickupFinalReminderSentAt" TIMESTAMP(3),
ADD COLUMN     "pickupExpiredAt" TIMESTAMP(3);

-- the cancellation reasons: + NOT_COLLECTED (the same list otherwise)
ALTER TABLE "branch_orders" DROP CONSTRAINT "branch_orders_cancellationReasonCode_check";
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_cancellationReasonCode_check"
  CHECK ("cancellationReasonCode" IS NULL OR "cancellationReasonCode" IN
    ('CUSTOMER_REQUEST', 'OUT_OF_STOCK', 'ITEM_DAMAGED', 'CUSTOMER_UNREACHABLE', 'DUPLICATE_ORDER', 'OTHER', 'NOT_COLLECTED'));
