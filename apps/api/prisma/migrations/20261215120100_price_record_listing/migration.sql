-- «تاريخ الأسعار الداخلي وقواعد الخصم الصادق» - follow-up: a pause breaks the
-- 30 days. A version's regular price counts toward the 30 continuous days only
-- while it was really on public sale: its product ACTIVE and its store
-- published, ACTIVE and with an ACTIVE subscription (the same four conditions
-- checkout's purchase-eligibility uses). Every change of that state writes an
-- immutable boundary row (reason UNLISTED / RELISTED, source LISTING) - even
-- when the price itself did not change. A stock change never writes one.
--
-- The boundary is written by TRIGGERS on vendor_offers / vendors, inside the
-- same transaction as the status change, whichever code path makes it (owner
-- pause / archive / publish, storefront publish, admin suspension, verification,
-- subscription expiry or renewal). Only versions that already have a price
-- history get one (no history is started or invented for an old product).
--
-- ADDITIVE: three enum values, one column (existing rows: true - every one of
-- them belongs to a product that is on sale), constraints, two functions, two
-- triggers. The new enum values are only compared as text below (a value
-- added by ALTER TYPE cannot be used as a constant in the same transaction);
-- the functions use them at run time, after this migration has committed.

ALTER TYPE "PriceRecordReason" ADD VALUE 'UNLISTED';
ALTER TYPE "PriceRecordReason" ADD VALUE 'RELISTED';
ALTER TYPE "PriceRecordSource" ADD VALUE 'LISTING';

-- true = the version was on public sale from effectiveFrom on.
ALTER TABLE "variant_price_records" ADD COLUMN "listed" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_listing_check"
  CHECK (
    (("reason"::text IN ('UNLISTED', 'RELISTED')) = ("source"::text = 'LISTING'))
    AND ("reason"::text <> 'UNLISTED' OR NOT "listed")
    AND ("reason"::text <> 'RELISTED' OR "listed")
    -- a reduction is honest only while on sale
    AND ("listed" OR NOT "discountVerified")
  );
-- LISTING has no person (the audit log keeps who paused / suspended).
ALTER TABLE "variant_price_records" DROP CONSTRAINT "variant_price_records_actor_check";
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_actor_check"
  CHECK (
    CASE
      WHEN "source"::text IN ('SCHEDULE', 'SYSTEM', 'LISTING') THEN "actorId" IS NULL
      ELSE "actorId" IS NOT NULL
    END
  );

-- One boundary row per version of these products whose "on sale" state
-- differs from its latest record. The price is the live one (the rule of
-- offers/pricing/effective-price.util.ts: an active scheduled discount, else a
-- sale price, else the base price; rounded to 2 dp); the reference is the base
-- price while reduced; never verified (a reduction after a pause starts over).
-- Strictly after the version's latest record (unique instant).
CREATE FUNCTION "price_record_listing_boundary"(p_offer_ids TEXT[]) RETURNS void AS $$
DECLARE
  now_utc TIMESTAMP(3) := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
BEGIN
  INSERT INTO "variant_price_records"
    ("id", "vendorId", "vendorOfferId", "offerVariantId", "effectivePrice", "referencePrice",
     "discountVerified", "effectiveFrom", "reason", "source", "actorId", "listed")
  SELECT gen_random_uuid()::text, s."vendorId", s."vendorOfferId", s."id", s.eff,
         CASE WHEN s.eff < s."basePrice" THEN s."basePrice" END,
         false,
         GREATEST(now_utc, s.last_from + interval '1 millisecond'),
         (CASE WHEN s.on_sale THEN 'RELISTED' ELSE 'UNLISTED' END)::"PriceRecordReason",
         'LISTING'::"PriceRecordSource", NULL, s.on_sale
  FROM (
    SELECT ov."id", ov."vendorId", ov."vendorOfferId", ov."basePrice",
           (CASE
              WHEN ov."discountPercent" IS NOT NULL AND ov."discountStartAt" <= now_utc
               AND ov."discountEndAt" > now_utc
                THEN round(ov."basePrice" * (1 - ov."discountPercent" / 100), 2)
              WHEN ov."salePrice" IS NOT NULL THEN round(ov."salePrice", 2)
              ELSE round(ov."basePrice", 2)
            END) AS eff,
           (o."status" = 'ACTIVE' AND v."storefrontPublished" AND v."status" = 'ACTIVE'
             AND v."subscriptionStatus" = 'ACTIVE') AS on_sale,
           last."listed" AS last_listed,
           last."effectiveFrom" AS last_from
    FROM "offer_variants" ov
    JOIN "vendor_offers" o ON o."id" = ov."vendorOfferId"
    JOIN "vendors" v ON v."id" = ov."vendorId"
    JOIN LATERAL (
      SELECT r."listed", r."effectiveFrom" FROM "variant_price_records" r
      WHERE r."offerVariantId" = ov."id"
      ORDER BY r."effectiveFrom" DESC LIMIT 1
    ) last ON true
    WHERE ov."vendorOfferId" = ANY(p_offer_ids)
  ) s
  WHERE s.on_sale IS DISTINCT FROM s.last_listed;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "vendor_offers_price_record_listing"() RETURNS trigger AS $$
BEGIN
  PERFORM "price_record_listing_boundary"(ARRAY[NEW."id"]);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "vendor_offers_price_record_listing"
  AFTER UPDATE OF "status" ON "vendor_offers"
  FOR EACH ROW
  WHEN (OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "vendor_offers_price_record_listing"();

CREATE FUNCTION "vendors_price_record_listing"() RETURNS trigger AS $$
BEGIN
  PERFORM "price_record_listing_boundary"(
    ARRAY(SELECT o."id" FROM "vendor_offers" o WHERE o."vendorId" = NEW."id"));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "vendors_price_record_listing"
  AFTER UPDATE OF "status", "storefrontPublished", "subscriptionStatus" ON "vendors"
  FOR EACH ROW
  WHEN (OLD."status" IS DISTINCT FROM NEW."status"
     OR OLD."storefrontPublished" IS DISTINCT FROM NEW."storefrontPublished"
     OR OLD."subscriptionStatus" IS DISTINCT FROM NEW."subscriptionStatus")
  EXECUTE FUNCTION "vendors_price_record_listing"();
