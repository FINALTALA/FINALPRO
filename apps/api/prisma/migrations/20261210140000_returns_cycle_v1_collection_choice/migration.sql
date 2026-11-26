-- «دورة الإرجاعات V1» (owner, 2026-11-26): the customer's own explicit choice to collect a refused
-- piece and end her dispute («سأستلم القطعة وأُنهي الاعتراض») - additive.
ALTER TABLE "returns" ADD COLUMN "piecesCollectionChosenAt" TIMESTAMP(3);

-- a choice only about a piece that was refused (waiting or handed back)
ALTER TABLE "returns" ADD CONSTRAINT "returns_pieces_collection_choice_check"
  CHECK ("piecesCollectionChosenAt" IS NULL OR "piecesReturnDueAt" IS NOT NULL);
