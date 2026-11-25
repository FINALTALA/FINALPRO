-- «سلامة المخزون وتصحيح الحركات» (2026-11-25). Additive only - no existing
-- row is rewritten (every new column starts NULL / 0), no existing value
-- changes meaning.
--
-- The stock words, one definition each (see apps/api/src/inventory/stock-integrity.ts):
--   quantity          the branch's units not yet taken by a placed order
--                     (live checkout holds are still inside it) - unchanged
--   reservedQuantity  live checkout / exchange holds - unchanged
--   in open orders    units of PLACED / PREPARING orders of the branch,
--                     already out of `quantity` at checkout, still on the
--                     branch's shelf (computed, not stored)
--   shortageQuantity  NEW: units promised (open orders + holds) that a real
--                     count did NOT find on the shelf
--   physical          quantity + in open orders - shortageQuantity
--   available         quantity - reservedQuantity (never negative; 0 while
--                     there is a shortage)
--
--  * branch_stock."shortageQuantity" >= 0, and a shortage only exists while
--    nothing is free (quantity = reservedQuantity) - a CHECK.
--  * A BEFORE UPDATE trigger keeps that true for EVERY writer without
--    touching them: whenever units become free on a line with a shortage
--    (goods received, a cancellation's restock, a return, a released hold),
--    they first cover the shortage - the physical count never moves, the
--    available stays 0 until the shortage is covered.
--  * branch_stock."lowStockAlertedAt": the low-stock alert latch. Set when
--    the alert is sent; cleared by the same trigger only when the line
--    really rises above its threshold (a quantity increase) or the owner
--    changes the threshold - a released checkout hold alone never re-arms
--    it (no repeated alerts for the same low line).
--  * StockMovementReason ENTRY_CORRECTION + stock_movements."correctsMovementId"
--    (the manual line it reverses; required for, and only for, a correction).
--  * stock_movements."outCategory": the closed category of a non-sale
--    taking-out (INTERNAL_USE only).
--  * stock_movements."shortageAfter": the line's shortage right after the
--    movement - written by a trigger from the stock row (NULL on older lines).

-- AlterEnum (the new value is not used as an enum literal by this migration)
ALTER TYPE "StockMovementReason" ADD VALUE 'ENTRY_CORRECTION';

-- AlterTable
ALTER TABLE "branch_stock"
  ADD COLUMN "shortageQuantity" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lowStockAlertedAt" TIMESTAMP(3);

ALTER TABLE "branch_stock" ADD CONSTRAINT "branch_stock_shortage_nonnegative"
  CHECK ("shortageQuantity" >= 0);
ALTER TABLE "branch_stock" ADD CONSTRAINT "branch_stock_shortage_only_when_nothing_free"
  CHECK ("shortageQuantity" = 0 OR quantity = "reservedQuantity");

-- AlterTable
ALTER TABLE "stock_movements"
  ADD COLUMN "correctsMovementId" TEXT,
  ADD COLUMN "outCategory" TEXT,
  ADD COLUMN "shortageAfter" INTEGER;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_correction_link_check"
  CHECK (("reason"::text = 'ENTRY_CORRECTION') = ("correctsMovementId" IS NOT NULL));
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_outCategory_check"
  CHECK ("outCategory" IS NULL OR ("reason"::text = 'INTERNAL_USE'
    AND "outCategory" IN ('SAMPLE_PHOTO', 'GIFT', 'STAFF_USE', 'TEMP_TRANSFER', 'OTHER')));
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shortageAfter_check"
  CHECK ("shortageAfter" IS NULL OR "shortageAfter" >= 0);

-- CreateIndex
CREATE INDEX "stock_movements_correctsMovementId_idx" ON "stock_movements"("correctsMovementId");

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_correctsMovementId_fkey"
  FOREIGN KEY ("correctsMovementId") REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The stock row's own rules, for every writer.
CREATE FUNCTION branch_stock_settle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  covered INTEGER;
  band INTEGER;
BEGIN
  -- freed units cover a shortage first (physical unchanged)
  IF NEW."shortageQuantity" > 0 AND NEW.quantity > NEW."reservedQuantity" THEN
    covered := LEAST(NEW."shortageQuantity", NEW.quantity - NEW."reservedQuantity");
    NEW.quantity := NEW.quantity - covered;
    NEW."shortageQuantity" := NEW."shortageQuantity" - covered;
  END IF;
  -- the low-stock latch: re-armed by a real rise above the band, or a new threshold
  IF NEW."lowStockAlertedAt" IS NOT NULL THEN
    band := CASE WHEN NEW."safetyStockThreshold" > 0 THEN NEW."safetyStockThreshold" ELSE 3 END;
    IF NEW."safetyStockThreshold" IS DISTINCT FROM OLD."safetyStockThreshold"
       OR (NEW.quantity > OLD.quantity AND NEW.quantity - NEW."reservedQuantity" > band) THEN
      NEW."lowStockAlertedAt" := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER branch_stock_settle
  BEFORE UPDATE ON "branch_stock"
  FOR EACH ROW EXECUTE FUNCTION branch_stock_settle();

-- Every new stock log line carries the line's shortage right after it.
CREATE FUNCTION stock_movement_shortage_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."shortageAfter" IS NULL THEN
    SELECT bs."shortageQuantity" INTO NEW."shortageAfter"
    FROM "branch_stock" bs
    WHERE bs."branchId" = NEW."branchId" AND bs."offerVariantId" = NEW."offerVariantId";
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER stock_movement_shortage_after
  BEFORE INSERT ON "stock_movements"
  FOR EACH ROW EXECUTE FUNCTION stock_movement_shortage_after();
