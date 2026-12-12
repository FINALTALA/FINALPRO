-- Colour prices (2026-11-28): a product's DEFAULT price plus an optional
-- price per colour, inherited by every size of that colour.
--
-- Additive only: two nullable columns, and the one-price rule of classified
-- offers (assert_offer_unified_price, sprint27_product_taxonomy) widened.
-- No existing row is rewritten. A product priced before this migration has
-- defaultPrice NULL and keeps the old rule exactly (one price, one discount).
--
-- Rollback (only once no product uses a colour price):
--   restore the function body from 20261021120000_sprint27_product_taxonomy,
--   DROP TRIGGER "offer_colors_color_price" ON "offer_colors";
--   DROP TRIGGER "vendor_offers_default_price" ON "vendor_offers";
--   ALTER TABLE "offer_colors" DROP COLUMN "priceOverride";
--   ALTER TABLE "vendor_offers" DROP COLUMN "defaultPrice";

ALTER TABLE "vendor_offers" ADD COLUMN "defaultPrice" DECIMAL(10,2);
ALTER TABLE "vendor_offers"
  ADD CONSTRAINT "vendor_offers_defaultPrice_positive" CHECK ("defaultPrice" IS NULL OR "defaultPrice" > 0);

ALTER TABLE "offer_colors" ADD COLUMN "priceOverride" DECIMAL(10,2);
ALTER TABLE "offer_colors"
  ADD CONSTRAINT "offer_colors_priceOverride_positive" CHECK ("priceOverride" IS NULL OR "priceOverride" > 0);

-- The rule, checked at commit for a classified offer:
--   * ONE discount for the whole product (sale price / percent window), as before;
--   * no default recorded (products priced before colour prices): ONE base
--     price, as before;
--   * a default recorded: every variant's base price is its colour's own
--     price, else the default - so all sizes of a colour share one price and
--     no variant can drift from what the seller set.
CREATE OR REPLACE FUNCTION "assert_offer_unified_price"() RETURNS trigger AS $$
DECLARE
  offer_id TEXT;
  default_price NUMERIC;
  n INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'vendor_offers' THEN
    offer_id := NEW."id";
  ELSE
    offer_id := NEW."vendorOfferId";
  END IF;
  SELECT "defaultPrice" INTO default_price
    FROM "vendor_offers" WHERE "id" = offer_id AND "taxonomyVersion" IS NOT NULL;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(DISTINCT ("salePrice", "discountPercent", "discountStartAt", "discountEndAt"))
    INTO n FROM "offer_variants" WHERE "vendorOfferId" = offer_id;
  IF n > 1 THEN
    RAISE EXCEPTION 'OFFER_PRICE_NOT_UNIFIED: every variant of classified offer % must share one discount', offer_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF default_price IS NULL THEN
    SELECT COUNT(DISTINCT "basePrice") INTO n FROM "offer_variants" WHERE "vendorOfferId" = offer_id;
    IF n > 1 THEN
      RAISE EXCEPTION 'OFFER_PRICE_NOT_UNIFIED: every variant of classified offer % must share one price', offer_id
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT COUNT(*) INTO n
      FROM "offer_variants" v
      LEFT JOIN "offer_colors" c ON c."id" = v."offerColorId"
      WHERE v."vendorOfferId" = offer_id
        AND v."basePrice" <> COALESCE(c."priceOverride", default_price);
    IF n > 0 THEN
      RAISE EXCEPTION 'OFFER_COLOR_PRICE_MISMATCH: every variant of classified offer % must carry its colour''s price or the default price', offer_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- The same check when a colour's own price or the default changes.
CREATE CONSTRAINT TRIGGER "offer_colors_color_price"
  AFTER INSERT OR UPDATE OF "priceOverride" ON "offer_colors" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assert_offer_unified_price"();

CREATE CONSTRAINT TRIGGER "vendor_offers_default_price"
  AFTER UPDATE OF "defaultPrice" ON "vendor_offers" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assert_offer_unified_price"();
