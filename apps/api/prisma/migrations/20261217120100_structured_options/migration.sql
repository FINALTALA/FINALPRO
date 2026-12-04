-- «سلامة تصنيف المنتجات المنشورة» - follow-up: a published product's
-- DECLARED colour / size options are the taxonomy's own. A version that
-- declares a colour (or a size) as free text - a non-empty `colour` (`size`)
-- with no taxonomy `colorCode` (`sizeCode`) - is not structured: filters,
-- search and the department pages cannot show it honestly. A product that
-- declares no colour / size at all is not concerned.
--
-- 1. ONE definition (offer_has_unstructured_options), used by the database
--    rules below, this migration's data step, and the API's publish gate.
-- 2. A product with such a version never becomes ACTIVE; a version of an
--    ACTIVE product never gets such an option.
-- 3. Published products that have one are paused (ACTIVE -> INACTIVE) with
--    one audit row each (actor: the system) - «يحتاج استكمال التصنيف» for
--    the owner, hidden from every public page until she completes it and
--    publishes it again. Nothing is guessed: no text is turned into a code,
--    no option removed; prices, stock, images, links and reels untouched.

CREATE FUNCTION "offer_has_unstructured_options"(p_offer TEXT) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM "offer_variants" v
    WHERE v."vendorOfferId" = p_offer
      AND ((nullif(btrim(v."colour"), '') IS NOT NULL AND v."colorCode" IS NULL)
        OR (nullif(btrim(v."size"), '') IS NOT NULL AND v."sizeCode" IS NULL))
  )
$$;

-- 2 -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "assert_offer_classified_to_publish"() RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'ACTIVE' AND NEW."taxonomyVersion" IS NULL THEN
    RAISE EXCEPTION 'OFFER_NOT_CLASSIFIED: classify this product (audience + category) before publishing it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'ACTIVE' AND "offer_has_unstructured_options"(NEW."id") THEN
    RAISE EXCEPTION 'OFFER_OPTIONS_NOT_STRUCTURED: a colour or size of this product is free text - choose it from the list before publishing'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "offer_variants_structured_when_active"() RETURNS trigger AS $$
BEGIN
  IF ((nullif(btrim(NEW."colour"), '') IS NOT NULL AND NEW."colorCode" IS NULL)
      OR (nullif(btrim(NEW."size"), '') IS NOT NULL AND NEW."sizeCode" IS NULL))
     AND EXISTS (SELECT 1 FROM "vendor_offers" o WHERE o."id" = NEW."vendorOfferId" AND o."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'OFFER_OPTIONS_NOT_STRUCTURED: a published product''s colour or size comes from the list, never free text'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "offer_variants_structured_when_active"
  BEFORE INSERT OR UPDATE OF "colour", "size", "colorCode", "sizeCode", "vendorOfferId" ON "offer_variants"
  FOR EACH ROW EXECUTE FUNCTION "offer_variants_structured_when_active"();

-- 3 -----------------------------------------------------------------------
WITH held AS (
  UPDATE "vendor_offers" o SET "status" = 'INACTIVE'
  WHERE o."status" = 'ACTIVE' AND "offer_has_unstructured_options"(o."id")
  RETURNING o."id"
)
INSERT INTO "audit_logs" ("id", "actorId", "action", "entityType", "entityId", "beforeState", "afterState", "correlationId")
SELECT gen_random_uuid()::text, NULL, 'vendor_offer.hidden_unstructured_options', 'VendorOffer', "id",
       '{"status": "ACTIVE"}'::jsonb,
       '{"status": "INACTIVE", "reason": "structured_options_required"}'::jsonb,
       'migration:20261217120100_structured_options'
FROM held;
