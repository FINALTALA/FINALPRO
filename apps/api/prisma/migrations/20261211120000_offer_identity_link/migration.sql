-- VIA Phase 5 (simplified identity, 2026-12-03): the offer's model link is
-- the source of truth.
--
--  * vendor_offers."canonicalProductId" is the confirmed MODEL link of the
--    whole offer (null = an independent offer, shown on its own).
--  * offer_variants."canonicalVariantId" is optional: the EXACT variant
--    (colour/size) link, set only with enough evidence. When set it must be
--    a variant of the offer's own model - so one offer can never be spread
--    over two models.
--  * vendor_offers."identityRevision" goes up on every change of the
--    offer's model link or of any of its variant links. A rollback is
--    applied only while the revision is still the one it recorded (CAS).
--
-- No new link table: proposals stay in offer_variants.matchProposalStatus /
-- match_review_candidates, decisions and history in audit_logs.

ALTER TABLE "vendor_offers" ADD COLUMN "identityRevision" INTEGER NOT NULL DEFAULT 0;

-- ------------------------------------------------------------ revision
CREATE FUNCTION "vendor_offers_identity_revision"() RETURNS trigger AS $$
BEGIN
  NEW."identityRevision" := OLD."identityRevision" + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "vendor_offers_identity_revision"
  BEFORE UPDATE ON "vendor_offers"
  FOR EACH ROW
  WHEN (OLD."canonicalProductId" IS DISTINCT FROM NEW."canonicalProductId")
  EXECUTE FUNCTION "vendor_offers_identity_revision"();

CREATE FUNCTION "offer_variants_identity_revision"() RETURNS trigger AS $$
BEGIN
  UPDATE "vendor_offers" SET "identityRevision" = "identityRevision" + 1
   WHERE "id" = NEW."vendorOfferId";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "offer_variants_identity_revision_ins"
  AFTER INSERT ON "offer_variants"
  FOR EACH ROW
  WHEN (NEW."canonicalVariantId" IS NOT NULL)
  EXECUTE FUNCTION "offer_variants_identity_revision"();
CREATE TRIGGER "offer_variants_identity_revision_upd"
  AFTER UPDATE OF "canonicalVariantId" ON "offer_variants"
  FOR EACH ROW
  WHEN (OLD."canonicalVariantId" IS DISTINCT FROM NEW."canonicalVariantId")
  EXECUTE FUNCTION "offer_variants_identity_revision"();

-- ---------------------------------------------------- consistency (I1)
-- Checked at COMMIT (deferred), so one transaction may move an offer and
-- its variant links together (link, unlink, merge, split).
CREATE FUNCTION "assert_offer_identity_consistent"(offer_id TEXT) RETURNS void AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "offer_variants" ov
      JOIN "vendor_offers" vo ON vo."id" = ov."vendorOfferId"
      JOIN "canonical_product_variants" cpv ON cpv."id" = ov."canonicalVariantId"
     WHERE ov."vendorOfferId" = offer_id
       AND cpv."canonicalProductId" IS DISTINCT FROM vo."canonicalProductId"
  ) THEN
    RAISE EXCEPTION 'OFFER_IDENTITY_INCONSISTENT: a variant link of offer % is outside the offer''s model', offer_id
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "offer_variants_identity_check"() RETURNS trigger AS $$
BEGIN
  IF NEW."canonicalVariantId" IS NOT NULL THEN
    PERFORM "assert_offer_identity_consistent"(NEW."vendorOfferId");
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "offer_variants_identity_check"
  AFTER INSERT OR UPDATE OF "canonicalVariantId", "vendorOfferId" ON "offer_variants"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "offer_variants_identity_check"();

CREATE FUNCTION "vendor_offers_identity_check"() RETURNS trigger AS $$
BEGIN
  PERFORM "assert_offer_identity_consistent"(NEW."id");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "vendor_offers_identity_check"
  AFTER UPDATE OF "canonicalProductId" ON "vendor_offers"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "vendor_offers_identity_check"();

-- a canonical variant moved to another product (split) takes its offer
-- links with it only if those offers moved too
CREATE FUNCTION "canonical_variants_identity_check"() RETURNS trigger AS $$
DECLARE
  offer_id TEXT;
BEGIN
  FOR offer_id IN
    SELECT DISTINCT ov."vendorOfferId" FROM "offer_variants" ov
     WHERE ov."canonicalVariantId" = NEW."id"
  LOOP
    PERFORM "assert_offer_identity_consistent"(offer_id);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "canonical_variants_identity_check"
  AFTER UPDATE OF "canonicalProductId" ON "canonical_product_variants"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "canonical_variants_identity_check"();
