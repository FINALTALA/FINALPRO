-- Lab v2 Phase 4 (track A, 2026-12-11): constraints carried from the Phase 1
-- reviews (CARRY-OVER P4-1, P4-2, P4-3). Additive: checks / triggers / one FK
-- that every row written by the code satisfies; no table, column or data
-- change. One transaction (prisma migrate deploy is not atomic by itself).
BEGIN;

-- P4-3 (CX-1-13): class membership must be TRUE, never merely "not false".
-- `x = ANY(NULL)` and `x = ANY('{NULL}')` are NULL, which a CHECK accepts.
ALTER TABLE "auto_link_decisions" ALTER COLUMN "classes" SET NOT NULL;
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_classes_no_null"
  CHECK (array_position("classes", NULL) IS NULL);
ALTER TABLE "auto_link_decisions" DROP CONSTRAINT "auto_link_decisions_class_shape";
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_class_shape"
  CHECK (("evidenceClass" IS NULL OR ("evidenceClass" = ANY("classes")) IS TRUE)
     AND ("evidenceClass" IS DISTINCT FROM 'E_ENGINE'
          OR ("rankingMode" IS NOT DISTINCT FROM 'ENGINE' AND "score" IS NOT NULL AND "margin" IS NOT NULL)));
-- variantLinks: an array of {offer_variant_id, canonical_variant_id} string pairs
CREATE FUNCTION "via_variant_links_shape_ok"(links jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(links) = 'array' AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(links) e
    WHERE jsonb_typeof(e) <> 'object'
       OR jsonb_typeof(e -> 'offer_variant_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(e -> 'canonical_variant_id') IS DISTINCT FROM 'string')
$$;
ALTER TABLE "auto_link_decisions" ADD CONSTRAINT "auto_link_decisions_variant_links_shape"
  CHECK ("via_variant_links_shape_ok"("variantLinks"));

-- P4-1 (CX-1-11): the offer's AUTO decision pointer names a decision of THIS
-- offer FOR ITS CURRENT model ...
ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_auto_decision_same_target_fkey"
  FOREIGN KEY ("identityAutoDecisionId", "id", "canonicalProductId")
  REFERENCES "auto_link_decisions"("id", "vendorOfferId", "canonicalProductId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
-- ... that is APPLIED, at commit (deferred: a revert / objection changes the
-- decision and clears the pointer in one transaction, in either order).
-- CX-4-10: rows that exist already are checked too (the FK above checks the
-- target; this checks the status) - a legacy pointer at a non-APPLIED
-- decision stops the migration with nothing applied.
DO $$
DECLARE bad TEXT;
BEGIN
  SELECT o."id" INTO bad FROM "vendor_offers" o
    JOIN "auto_link_decisions" d ON d."id" = o."identityAutoDecisionId"
   WHERE d."status"::text <> 'APPLIED' LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'LEGACY_AUTO_POINTER_NOT_APPLIED: offer % points at a decision that is not APPLIED', bad
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
-- CX-4-10: a deferred check runs per EVENT but must judge the row as it is
-- at COMMIT - it re-reads the current pointer / status, never NEW.
CREATE FUNCTION "vendor_offers_auto_decision_applied"() RETURNS trigger AS $$
DECLARE st TEXT; ptr TEXT;
BEGIN
  IF TG_TABLE_NAME = 'vendor_offers' THEN
    SELECT "identityAutoDecisionId" INTO ptr FROM "vendor_offers" WHERE "id" = NEW."id";
    IF ptr IS NOT NULL THEN
      SELECT "status"::text INTO st FROM "auto_link_decisions" WHERE "id" = ptr;
      IF st IS DISTINCT FROM 'APPLIED' THEN
        RAISE EXCEPTION 'AUTO_DECISION_NOT_APPLIED: offer % points at decision % (status %)',
          NEW."id", ptr, st USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  ELSE
    SELECT "status"::text INTO st FROM "auto_link_decisions" WHERE "id" = NEW."id";
    IF st IS DISTINCT FROM 'APPLIED' AND EXISTS (
         SELECT 1 FROM "vendor_offers" WHERE "identityAutoDecisionId" = NEW."id") THEN
      RAISE EXCEPTION 'AUTO_DECISION_NOT_APPLIED: decision % is % but an offer still points at it',
        NEW."id", st USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "vendor_offers_auto_decision_applied"
  AFTER INSERT OR UPDATE OF "identityAutoDecisionId" ON "vendor_offers"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "vendor_offers_auto_decision_applied"();
CREATE CONSTRAINT TRIGGER "auto_link_decisions_pointer_applied"
  AFTER UPDATE OF "status" ON "auto_link_decisions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "vendor_offers_auto_decision_applied"();

-- P4-2 (CX-1-12): an invalidation record matches its INVALIDATION row in
-- scope (NEUTRAL / NONE, same offer as the target) and in actor (same kind
-- AND same user) - checked by the DB, not only by the service.
CREATE OR REPLACE FUNCTION "identity_evidence_invalidations_guard"() RETURNS trigger AS $$
DECLARE inv RECORD; tgt RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'APPEND_ONLY: identity_evidence_invalidations rows are never changed or removed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "kind", "invalidatesEvidenceId", "actorType", "actorUserId", "vendorOfferId",
         "polarity"::text AS polarity, "scope"::text AS scope INTO inv
    FROM "identity_evidence" WHERE "id" = NEW."invalidationEvidenceId";
  IF NOT FOUND THEN RETURN NEW; END IF; -- the FK refuses it
  SELECT "kind", "vendorOfferId" INTO tgt
    FROM "identity_evidence" WHERE "id" = NEW."evidenceId";
  IF NOT FOUND THEN RETURN NEW; END IF; -- the FK refuses it
  IF inv."kind" <> 'INVALIDATION' OR inv."invalidatesEvidenceId" IS DISTINCT FROM NEW."evidenceId" THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: row % is not the INVALIDATION of evidence %',
      NEW."invalidationEvidenceId", NEW."evidenceId" USING ERRCODE = 'check_violation';
  END IF;
  IF tgt."kind" = 'INVALIDATION' THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: an INVALIDATION row is never itself invalidated'
      USING ERRCODE = 'check_violation';
  END IF;
  IF inv.polarity <> 'NEUTRAL' OR inv.scope <> 'NONE' OR inv."vendorOfferId" IS DISTINCT FROM tgt."vendorOfferId" THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: the INVALIDATION row must be NEUTRAL / NONE on the target''s offer'
      USING ERRCODE = 'check_violation';
  END IF;
  IF inv."actorType" <> NEW."actorType" OR inv."actorUserId" IS DISTINCT FROM NEW."actorUserId" THEN
    RAISE EXCEPTION 'INVALIDATION_RECORD_MISMATCH: actor %/% differs from the INVALIDATION row (%/%)',
      NEW."actorType", NEW."actorUserId", inv."actorType", inv."actorUserId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMIT;
