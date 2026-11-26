-- «التوصيل v2 - دورة التوصيل بعد الإرسال للناقل» (package B). Additive only,
-- NO backfill: older orders keep NULL in every new column and their old path
-- (e.g. an ONLINE order already waiting at DELIVERY_FAILED for the shopper's
-- refund request). No courier company, no tracking, no delivery code.

-- AlterEnum (the new values are not used by this migration itself)
ALTER TYPE "NotificationType" ADD VALUE 'ORDER_HANDOVER_MISSED';
ALTER TYPE "NotificationType" ADD VALUE 'PARCEL_RETURN_PENDING';
ALTER TYPE "NotificationType" ADD VALUE 'DELIVERY_RESCHEDULED_BY_STORE';
ALTER TYPE "NotificationType" ADD VALUE 'DELIVERY_DISPUTE_RESOLVED';

-- AlterTable
ALTER TABLE "branch_orders" ADD COLUMN     "deliveryConfirmationSource" TEXT,
ADD COLUMN     "deliveryConfirmationNote" TEXT,
ADD COLUMN     "deliveredByRole" TEXT,
ADD COLUMN     "deliveryFailureReasonCode" TEXT,
ADD COLUMN     "deliveryFailureNote" TEXT,
ADD COLUMN     "returnPendingAt" TIMESTAMP(3),
ADD COLUMN     "returnPendingReason" TEXT,
ADD COLUMN     "parcelReturnedAt" TIMESTAMP(3),
ADD COLUMN     "parcelReturnedByRole" TEXT,
ADD COLUMN     "parcelReturnedNote" TEXT,
ADD COLUMN     "handoverMissedAt" TIMESTAMP(3),
ADD COLUMN     "disputeResolution" TEXT,
ADD COLUMN     "disputeResolvedAt" TIMESTAMP(3);

-- closed lists (the same lists live in apps/api/src/orders/delivery-cycle.ts)
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_deliveryConfirmationSource_check"
  CHECK ("deliveryConfirmationSource" IS NULL OR "deliveryConfirmationSource" IN
    ('COURIER_CONFIRMED', 'CUSTOMER_CONFIRMED_BY_PHONE', 'HANDED_BY_STAFF', 'COURIER_PROOF'));
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_deliveredByRole_check"
  CHECK ("deliveredByRole" IS NULL OR "deliveredByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_deliveryFailureReasonCode_check"
  CHECK ("deliveryFailureReasonCode" IS NULL OR "deliveryFailureReasonCode" IN
    ('CUSTOMER_ABSENT', 'NO_ANSWER', 'WRONG_ADDRESS', 'REFUSED', 'OTHER'));
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_returnPendingReason_check"
  CHECK ("returnPendingReason" IS NULL OR "returnPendingReason" IN
    ('SECOND_FAILURE', 'RESCHEDULE_TIMEOUT', 'NOT_DELIVERED'));
-- the pending reason travels with the pending time; a returned parcel was pending first
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_return_pending_pair_check"
  CHECK (("returnPendingAt" IS NULL) = ("returnPendingReason" IS NULL));
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_parcel_returned_check"
  CHECK ("parcelReturnedAt" IS NULL OR ("returnPendingAt" IS NOT NULL AND "parcelReturnedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE')));
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_disputeResolution_check"
  CHECK ("disputeResolution" IS NULL OR "disputeResolution" IN
    ('CONFIRMED_DELIVERED', 'REREQUESTED', 'NOT_DELIVERED'));

-- a store cancellation after a returned parcel carries its own reason code
ALTER TABLE "branch_orders" DROP CONSTRAINT "branch_orders_cancellationReasonCode_check";
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_cancellationReasonCode_check"
  CHECK ("cancellationReasonCode" IS NULL OR "cancellationReasonCode" IN
    ('CUSTOMER_REQUEST', 'OUT_OF_STOCK', 'ITEM_DAMAGED', 'CUSTOMER_UNREACHABLE', 'DUPLICATE_ORDER', 'OTHER', 'NOT_COLLECTED', 'DELIVERY_FAILED'));

-- CreateTable
CREATE TABLE "branch_order_reschedules" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "branchOrderId" TEXT NOT NULL,
    "fromWindowId" TEXT,
    "fromDate" DATE,
    "toWindowId" TEXT NOT NULL,
    "toDate" DATE NOT NULL,
    "trigger" TEXT NOT NULL,
    "byRole" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "branch_order_reschedules_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "branch_order_reschedules" ADD CONSTRAINT "branch_order_reschedules_trigger_check"
  CHECK ("trigger" IN ('DELIVERY_FAILED', 'SLOT_MISSED', 'HANDOVER_MISSED'));
ALTER TABLE "branch_order_reschedules" ADD CONSTRAINT "branch_order_reschedules_byRole_check"
  CHECK ("byRole" IN ('CUSTOMER', 'OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "branch_order_reschedules" ADD CONSTRAINT "branch_order_reschedules_note_check"
  CHECK ("note" IS NULL OR char_length("note") <= 500);

-- CreateIndex
CREATE INDEX "branch_order_reschedules_branchOrderId_createdAt_idx" ON "branch_order_reschedules"("branchOrderId", "createdAt");

-- AddForeignKey
ALTER TABLE "branch_order_reschedules" ADD CONSTRAINT "branch_order_reschedules_vendorId_branchOrderId_fkey" FOREIGN KEY ("vendorId", "branchOrderId") REFERENCES "branch_orders"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branch_order_reschedules" ADD CONSTRAINT "branch_order_reschedules_byUserId_fkey" FOREIGN KEY ("byUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
