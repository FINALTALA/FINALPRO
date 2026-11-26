-- «دورة الإرجاعات V1» (2026-11-26) - additive. Generated part (prisma migrate diff) first,
-- then the hand-written rules Prisma's schema DSL cannot express.

-- CreateEnum
CREATE TYPE "ReturnUnitCondition" AS ENUM ('INTACT', 'MANUFACTURING_DEFECT', 'WRONG_ITEM', 'CUSTOMER_DAMAGE');

-- CreateEnum
CREATE TYPE "ReturnOwnerDecision" AS ENUM ('ACCEPT_FULL', 'ACCEPT_PARTIAL', 'REJECT');

-- AlterEnum


ALTER TYPE "NotificationType" ADD VALUE 'RETURN_DROPOFF_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE 'RETURN_PROCESSED';
ALTER TYPE "NotificationType" ADD VALUE 'RETURN_OWNER_DECISION_NEEDED';

-- AlterEnum
ALTER TYPE "ReturnStatus" ADD VALUE 'AWAITING_OWNER_DECISION';

-- AlterTable
ALTER TABLE "store_branches" ADD COLUMN     "addressText" TEXT;

-- AlterTable
ALTER TABLE "returns" ADD COLUMN     "counterRefusalNote" TEXT,
ADD COLUMN     "counterRefusalReasonCode" TEXT,
ADD COLUMN     "counterRefusedAt" TIMESTAMP(3),
ADD COLUMN     "counterRefusedByRole" TEXT,
ADD COLUMN     "counterRefusedByUserId" TEXT,
ADD COLUMN     "dropoffDeadlineAt" TIMESTAMP(3),
ADD COLUMN     "dropoffReminderSentAt" TIMESTAMP(3),
ADD COLUMN     "exchangeFallbackReason" TEXT,
ADD COLUMN     "ownerDecidedAmount" DECIMAL(10,2),
ADD COLUMN     "ownerDecidedAt" TIMESTAMP(3),
ADD COLUMN     "ownerDecidedByUserId" TEXT,
ADD COLUMN     "ownerDecision" "ReturnOwnerDecision",
ADD COLUMN     "ownerDecisionNote" TEXT,
ADD COLUMN     "ownerDecisionReasonCode" TEXT,
ADD COLUMN     "receivedByRole" TEXT,
ADD COLUMN     "refundPaidOutAt" TIMESTAMP(3),
ADD COLUMN     "refundPaidOutByRole" TEXT,
ADD COLUMN     "refundPaidOutByUserId" TEXT,
ADD COLUMN     "refundPaidOutNote" TEXT,
ADD COLUMN     "inspectedAt" TIMESTAMP(3),
ADD COLUMN     "inspectedByRole" TEXT,
ADD COLUMN     "inspectedByUserId" TEXT;

-- CreateTable
CREATE TABLE "return_unit_inspections" (
    "id" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "condition" "ReturnUnitCondition" NOT NULL,
    "note" TEXT,
    "restocked" BOOLEAN NOT NULL,
    "inspectedById" TEXT NOT NULL,
    "inspectedByRole" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_unit_inspections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "return_unit_inspections_returnId_unitIndex_key" ON "return_unit_inspections"("returnId", "unitIndex");

-- AddForeignKey
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written rules
-- ---------------------------------------------------------------------------

-- Who acted: the store roles only.
ALTER TABLE "returns" ADD CONSTRAINT "returns_received_by_role_check"
  CHECK ("receivedByRole" IS NULL OR "receivedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "returns" ADD CONSTRAINT "returns_inspected_by_role_check"
  CHECK ("inspectedByRole" IS NULL OR "inspectedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "returns" ADD CONSTRAINT "returns_inspection_complete_check"
  CHECK (("inspectedAt" IS NULL) = ("inspectedByUserId" IS NULL));
ALTER TABLE "returns" ADD CONSTRAINT "returns_counter_refused_by_role_check"
  CHECK ("counterRefusedByRole" IS NULL OR "counterRefusedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "returns" ADD CONSTRAINT "returns_refund_paid_out_by_role_check"
  CHECK ("refundPaidOutByRole" IS NULL OR "refundPaidOutByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));

-- Closed reason lists (same codes as apps/api/src/returns/return-cycle.rules.ts).
ALTER TABLE "returns" ADD CONSTRAINT "returns_owner_decision_reason_check"
  CHECK ("ownerDecisionReasonCode" IS NULL OR "ownerDecisionReasonCode" IN
    ('DEFECT_CONFIRMED', 'GOODWILL', 'USAGE_SIGNS', 'CUSTOMER_DAMAGE', 'MISSING_PARTS', 'OTHER'));
ALTER TABLE "returns" ADD CONSTRAINT "returns_counter_refusal_reason_check"
  CHECK ("counterRefusalReasonCode" IS NULL OR "counterRefusalReasonCode" IN
    ('NOT_ORDER_ITEM', 'PIECES_MISSING', 'OTHER'));
ALTER TABLE "returns" ADD CONSTRAINT "returns_exchange_fallback_reason_check"
  CHECK ("exchangeFallbackReason" IS NULL OR "exchangeFallbackReason" IN
    ('REPLACEMENT_UNAVAILABLE', 'CUSTOMER_DAMAGE'));

-- The owner's decision is all-or-nothing, a partial one carries its amount,
-- a rejection grants nothing, and amounts are never negative.
ALTER TABLE "returns" ADD CONSTRAINT "returns_owner_decision_complete_check"
  CHECK (
    ("ownerDecision" IS NULL AND "ownerDecidedAt" IS NULL AND "ownerDecidedByUserId" IS NULL
       AND "ownerDecisionReasonCode" IS NULL AND "ownerDecidedAmount" IS NULL)
    OR ("ownerDecision" IS NOT NULL AND "ownerDecidedAt" IS NOT NULL AND "ownerDecidedByUserId" IS NOT NULL
       AND "ownerDecisionReasonCode" IS NOT NULL AND "ownerDecidedAmount" IS NOT NULL
       AND "ownerDecidedAmount" >= 0
       AND ("ownerDecision" <> 'REJECT' OR "ownerDecidedAmount" = 0))
  );
ALTER TABLE "returns" ADD CONSTRAINT "returns_counter_refusal_complete_check"
  CHECK (
    ("counterRefusedAt" IS NULL AND "counterRefusedByUserId" IS NULL AND "counterRefusalReasonCode" IS NULL)
    OR ("counterRefusedAt" IS NOT NULL AND "counterRefusedByUserId" IS NOT NULL AND "counterRefusalReasonCode" IS NOT NULL)
  );
ALTER TABLE "returns" ADD CONSTRAINT "returns_refund_paid_out_complete_check"
  CHECK (("refundPaidOutAt" IS NULL) = ("refundPaidOutByUserId" IS NULL));

-- The piece inspections.
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_index_check"
  CHECK ("unitIndex" >= 1);
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_role_check"
  CHECK ("inspectedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'));
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_note_check"
  CHECK ("note" IS NULL OR char_length("note") <= 500);
-- a damaged / used piece is documented (the owner decides on it)
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_damage_note_check"
  CHECK ("condition" <> 'CUSTOMER_DAMAGE' OR char_length(btrim(coalesce("note", ''))) >= 10);
-- only an intact piece goes back to sellable stock
ALTER TABLE "return_unit_inspections" ADD CONSTRAINT "return_unit_inspections_restock_check"
  CHECK ("restocked" = ("condition" = 'INTACT'));

-- Final once written: no edit, no delete.
CREATE FUNCTION return_unit_inspections_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'return_unit_inspections rows are final (no % allowed)', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER return_unit_inspections_no_change
  BEFORE UPDATE OR DELETE ON "return_unit_inspections"
  FOR EACH ROW EXECUTE FUNCTION return_unit_inspections_immutable();

-- The branch address shown to the customer.
ALTER TABLE "store_branches" ADD CONSTRAINT "store_branches_address_text_check"
  CHECK ("addressText" IS NULL OR char_length("addressText") <= 200);

-- The drop-off reminder sweep.
CREATE INDEX "returns_awaiting_dropoff_expiry_idx"
  ON "returns" ("codeExpiresAt") WHERE "status" = 'APPROVED_AWAITING_DROPOFF';

-- The store's LIVE policy follows the V1 rule: 14 days, returning in the
-- branch is free. Orders keep their own snapshot; the effective terms of an
-- older order are computed in code (never shorter than its snapshot, never
-- a fee) - no order row is rewritten.
UPDATE "vendors"
   SET "returnWindowDays" = 14,
       "returnFeeIls" = CASE WHEN "returnFeeIls" IS NULL THEN NULL ELSE 0 END
 WHERE "returnsEnabled" = true;
