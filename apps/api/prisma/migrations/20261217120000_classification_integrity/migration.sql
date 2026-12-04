-- «سلامة تصنيف المنتجات المنشورة» (2026-12-03): no published product is
-- unclassified. A classified product (Sprint 27 model) = taxonomyVersion set +
-- at least one audience (WOMEN / MEN / KIDS) + at least one category of the
-- fixed taxonomy, each category one the taxonomy allows for one of its
-- audiences; its versions are colour / size combinations of the taxonomy.
-- "Classified" has nothing to do with being linked to a canonical product.
--
-- 1. Publishing: ANY product (not only those created after Sprint 27 -
--    `requiresTaxonomy`) needs its classification to be ACTIVE.
-- 2. A classified product stays classified: taxonomyVersion never goes back
--    to NULL, and at commit it still has >= 1 audience and >= 1 category,
--    every category allowed for one of its audiences.
-- 3. Older products that are published but NOT classified are taken off the
--    public pages: status ACTIVE -> INACTIVE (the existing pause - every
--    public list, page, reel and the checkout already require ACTIVE), one
--    audit row each (actor: the system). Nothing else changes: no
--    classification is guessed, no colour / size is filled in, stock,
--    prices, images, links and reels are untouched. The owner sees it as
--    «يحتاج استكمال التصنيف», classifies it, then publishes it again.

-- 1 -----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "assert_offer_classified_to_publish"() RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'ACTIVE' AND NEW."taxonomyVersion" IS NULL THEN
    RAISE EXCEPTION 'OFFER_NOT_CLASSIFIED: classify this product (audience + category) before publishing it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 2 -----------------------------------------------------------------------
CREATE FUNCTION "vendor_offers_classification_kept"() RETURNS trigger AS $$
BEGIN
  IF OLD."taxonomyVersion" IS NOT NULL AND NEW."taxonomyVersion" IS NULL THEN
    RAISE EXCEPTION 'OFFER_CLASSIFICATION_REQUIRED: a classified product is never made unclassified'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "vendor_offers_classification_kept"
  BEFORE UPDATE OF "taxonomyVersion" ON "vendor_offers"
  FOR EACH ROW EXECUTE FUNCTION "vendor_offers_classification_kept"();

CREATE FUNCTION "assert_offer_classification"(p_offer TEXT) RETURNS void AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "vendor_offers" o WHERE o."id" = p_offer AND o."taxonomyVersion" IS NOT NULL) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "vendor_offer_audiences" a WHERE a."vendorOfferId" = p_offer) THEN
    RAISE EXCEPTION 'OFFER_CLASSIFICATION_REQUIRED: a classified product keeps at least one audience'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "vendor_offer_categories" c WHERE c."vendorOfferId" = p_offer) THEN
    RAISE EXCEPTION 'OFFER_CLASSIFICATION_REQUIRED: a classified product keeps at least one category'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "vendor_offer_categories" c
    WHERE c."vendorOfferId" = p_offer
      AND NOT EXISTS (
        SELECT 1 FROM "taxonomy_category_audiences" ca
        JOIN "vendor_offer_audiences" a ON a."audience" = ca."audience" AND a."vendorOfferId" = p_offer
        WHERE ca."categoryCode" = c."categoryCode"
      )
  ) THEN
    RAISE EXCEPTION 'OFFER_CLASSIFICATION_INVALID: a category of this product does not belong to its audience'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

-- checked at commit: the classification endpoint replaces audiences and
-- categories inside one transaction
CREATE FUNCTION "assert_offer_classification_row"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'vendor_offers' THEN
    PERFORM "assert_offer_classification"(NEW."id");
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM "assert_offer_classification"(OLD."vendorOfferId");
  ELSE
    PERFORM "assert_offer_classification"(NEW."vendorOfferId");
    IF TG_OP = 'UPDATE' AND OLD."vendorOfferId" IS DISTINCT FROM NEW."vendorOfferId" THEN
      PERFORM "assert_offer_classification"(OLD."vendorOfferId");
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "vendor_offers_classification_complete"
  AFTER INSERT OR UPDATE OF "taxonomyVersion" ON "vendor_offers"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assert_offer_classification_row"();
CREATE CONSTRAINT TRIGGER "vendor_offer_audiences_classification_complete"
  AFTER INSERT OR UPDATE OR DELETE ON "vendor_offer_audiences"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assert_offer_classification_row"();
CREATE CONSTRAINT TRIGGER "vendor_offer_categories_classification_complete"
  AFTER INSERT OR UPDATE OR DELETE ON "vendor_offer_categories"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "assert_offer_classification_row"();

-- 3 -----------------------------------------------------------------------
WITH held AS (
  UPDATE "vendor_offers" SET "status" = 'INACTIVE'
  WHERE "status" = 'ACTIVE' AND "taxonomyVersion" IS NULL
  RETURNING "id"
)
INSERT INTO "audit_logs" ("id", "actorId", "action", "entityType", "entityId", "beforeState", "afterState", "correlationId")
SELECT gen_random_uuid()::text, NULL, 'vendor_offer.hidden_unclassified', 'VendorOffer', "id",
       '{"status": "ACTIVE"}'::jsonb,
       '{"status": "INACTIVE", "reason": "classification_required"}'::jsonb,
       'migration:20261217120000_classification_integrity'
FROM held;
