-- «التأخر وسبب التأخير في الطلبات» (2026-11-25). Additive only - no existing
-- row is rewritten, NO backfill:
--
--  * branch_orders."delayNotifiedAt": when the delay sweep first found the
--    order late now and notified its branch. It is the once-only guard: the
--    sweep sets it in the same transaction as the notification, only while
--    it is still null, so a later tick (or a second API process) never
--    notifies the same order again. Older orders stay null.
--  * branch_order_delay_notes: the delay reasons the owner / a branch employee
--    recorded - append-only, internal to the store; at least 10 characters
--    after trimming; the writer's store role at that moment. Same-vendor
--    composite FK to branch_orders (the convention of every order child).
--  * NotificationType ORDER_DELAYED: to the store only, never the customer.

-- AlterEnum (the new value is not used by this migration itself)
ALTER TYPE "NotificationType" ADD VALUE 'ORDER_DELAYED';

-- AlterTable
ALTER TABLE "branch_orders" ADD COLUMN     "delayNotifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "branch_order_delay_notes" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "branchOrderId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT NOT NULL,
    "createdByRole" TEXT NOT NULL,

    CONSTRAINT "branch_order_delay_notes_pkey" PRIMARY KEY ("id")
);

-- a clear reason (10+ characters, not padding) and a store role
ALTER TABLE "branch_order_delay_notes" ADD CONSTRAINT "branch_order_delay_notes_reason_check"
  CHECK (char_length(btrim("reason")) >= 10 AND char_length("reason") <= 500);
ALTER TABLE "branch_order_delay_notes" ADD CONSTRAINT "branch_order_delay_notes_createdByRole_check"
  CHECK ("createdByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));

-- CreateIndex
CREATE INDEX "branch_order_delay_notes_branchOrderId_createdAt_idx" ON "branch_order_delay_notes"("branchOrderId", "createdAt");

-- AddForeignKey
ALTER TABLE "branch_order_delay_notes" ADD CONSTRAINT "branch_order_delay_notes_vendorId_branchOrderId_fkey" FOREIGN KEY ("vendorId", "branchOrderId") REFERENCES "branch_orders"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branch_order_delay_notes" ADD CONSTRAINT "branch_order_delay_notes_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
