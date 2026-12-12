-- VIA lab v2 Phase 3 (P3-2, Codex R2 CX-1-10): the ownership chain
-- offer_variant_supplier_codes.vendorId = offer_variants.vendorId (Phase 1
-- composite FK) = vendor_offers.vendorId (THIS migration). Before it, a
-- variant could name another store as its own while its parent offer
-- belonged to a different store, so a supplier code whose store matched the
-- variant's store could still sit on another store's product.
--
-- Additive only: one composite FK (the project's same-store pattern, target
-- = the existing unique "vendor_offers_vendorId_id_key"). Legacy rows are
-- checked first: any variant whose vendorId differs from its offer's stops
-- the migration with LEGACY_OFFER_VARIANT_STORE_MISMATCH and nothing is
-- applied (one explicit transaction - CX-1-7).
BEGIN;

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM offer_variants v
    JOIN vendor_offers o ON o.id = v."vendorOfferId"
   WHERE v."vendorId" <> o."vendorId";
  IF n > 0 THEN
    RAISE EXCEPTION 'LEGACY_OFFER_VARIANT_STORE_MISMATCH: % offer variant(s) name another store than their offer', n;
  END IF;
END $$;

ALTER TABLE "offer_variants"
  ADD CONSTRAINT "offer_variants_vendorId_vendorOfferId_fkey"
  FOREIGN KEY ("vendorId", "vendorOfferId")
  REFERENCES "vendor_offers"("vendorId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
