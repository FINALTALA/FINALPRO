-- «دورة الإرجاعات V1» follow-up (2026-11-26, owner's corrections) - additive.
-- 1. a piece the owner rejected waits at the branch for the customer, then a
--    documented hand-back (never back to stock);
-- 2. an exchange-only request with no replacement waits (no refund, no auto-escalation).

ALTER TYPE "NotificationType" ADD VALUE 'RETURN_PIECE_AWAITING_COLLECTION';

ALTER TABLE "returns" ADD COLUMN "piecesReturnDueAt" TIMESTAMP(3),
ADD COLUMN "piecesReturnedAt" TIMESTAMP(3),
ADD COLUMN "piecesReturnedByUserId" TEXT,
ADD COLUMN "piecesReturnedByRole" TEXT,
ADD COLUMN "piecesReturnNote" TEXT,
ADD COLUMN "awaitingReplacementAt" TIMESTAMP(3);

-- handed back only after being due; who + role recorded together
ALTER TABLE "returns" ADD CONSTRAINT "returns_pieces_return_check"
  CHECK (
    ("piecesReturnedAt" IS NULL AND "piecesReturnedByUserId" IS NULL AND "piecesReturnedByRole" IS NULL)
    OR ("piecesReturnDueAt" IS NOT NULL AND "piecesReturnedAt" IS NOT NULL
        AND "piecesReturnedByUserId" IS NOT NULL
        AND "piecesReturnedByRole" IN ('OWNER', 'BRANCH_EMPLOYEE'))
  );
ALTER TABLE "returns" ADD CONSTRAINT "returns_pieces_return_note_check"
  CHECK ("piecesReturnNote" IS NULL OR char_length("piecesReturnNote") <= 500);

-- the store's list of pieces waiting for their owner
CREATE INDEX "returns_pieces_awaiting_collection_idx"
  ON "returns" ("piecesReturnDueAt") WHERE "piecesReturnedAt" IS NULL AND "piecesReturnDueAt" IS NOT NULL;
