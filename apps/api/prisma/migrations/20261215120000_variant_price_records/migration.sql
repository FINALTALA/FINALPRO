-- «تاريخ الأسعار الداخلي وقواعد الخصم الصادق»: the internal record of every
-- sellable price a product version (offer_variants) really had, from the
-- moment its product was public. ADDITIVE ONLY: two enums, one table, its
-- constraints and two trigger functions. NO data is written: no row is
-- created for any existing version (no backfill, no assumed history) - an
-- existing product's documented history starts at its next real price event.
--
-- One row = "from effectiveFrom on, this version sold at effectivePrice"
-- (+ the regular price it was reduced from, when it was a reduction). A row
-- is in effect until the version's next row. Rows are never updated or
-- deleted (trigger below). price_history (Sprint 17) is NOT touched: it stays
-- the owner's configuration log (every edit of base / sale / discount
-- fields, incl. its MIGRATED_BASELINE rows dated with createdAt) - those
-- rows are never read as documented selling history.

CREATE TYPE "PriceRecordReason" AS ENUM (
  'CREATED',           -- the version's first public price (first publish, or a new version of a public product)
  'PRICE_CHANGE',      -- a regular price change
  'DISCOUNT',          -- a reduction starts, or the reduced price changes
  'DISCOUNT_REMOVED',  -- back to the regular price
  'IMPORT',            -- a version created by the CSV import on a public product
  'SYSTEM_ADJUSTMENT'  -- a change made by the platform itself (reserved; no such path today)
);

CREATE TYPE "PriceRecordSource" AS ENUM (
  'OWNER_EDIT',  -- the owner's price / version screens
  'EDIT_DRAFT',  -- applying an edit draft of a published product
  'PUBLISH',     -- publishing a product (wizard, bulk publish, status ACTIVE)
  'CSV_IMPORT',  -- the CSV import
  'SCHEDULE',    -- a scheduled discount window starting / ending (no person acts)
  'SYSTEM'       -- reserved for platform adjustments
);

CREATE TABLE "variant_price_records" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "offerVariantId" TEXT NOT NULL,
    "effectivePrice" DECIMAL(10,2) NOT NULL,
    "referencePrice" DECIMAL(10,2),
    "discountVerified" BOOLEAN NOT NULL DEFAULT false,
    "currency" TEXT NOT NULL DEFAULT 'ILS',
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "reason" "PriceRecordReason" NOT NULL,
    "source" "PriceRecordSource" NOT NULL,
    "actorId" TEXT,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "variant_price_records_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_effective_positive_check"
  CHECK ("effectivePrice" > 0);
-- A reference price exists only for a real reduction: strictly above the price.
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_reference_check"
  CHECK ("referencePrice" IS NULL OR "referencePrice" > "effectivePrice");
-- «verified» = at the moment this reduced price took effect, the reference
-- price had been this version's recorded regular price for 30 continuous days.
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_verified_check"
  CHECK (NOT "discountVerified" OR "referencePrice" IS NOT NULL);
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_currency_ils_check"
  CHECK ("currency" = 'ILS');
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_reason_shape_check"
  CHECK (
    ("reason" <> 'DISCOUNT' OR "referencePrice" IS NOT NULL)
    AND ("reason" <> 'DISCOUNT_REMOVED' OR "referencePrice" IS NULL)
    AND (("reason" = 'IMPORT') = ("source" = 'CSV_IMPORT'))
    AND (("reason" = 'SYSTEM_ADJUSTMENT') = ("source" = 'SYSTEM'))
  );
-- Who: a person for every manual source; nobody for a schedule / the platform.
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_actor_check"
  CHECK (
    CASE
      WHEN "source" IN ('SCHEDULE', 'SYSTEM') THEN "actorId" IS NULL
      ELSE "actorId" IS NOT NULL
    END
  );
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_schedule_check"
  CHECK ("source" <> 'SCHEDULE' OR "reason" IN ('DISCOUNT', 'DISCOUNT_REMOVED'));

-- One row per version per instant: the order of a version's rows is total,
-- and a scheduled boundary is recorded at most once (the sweep relies on it).
CREATE UNIQUE INDEX "variant_price_records_offerVariantId_effectiveFrom_key"
  ON "variant_price_records"("offerVariantId", "effectiveFrom");
CREATE INDEX "variant_price_records_vendorOfferId_idx" ON "variant_price_records"("vendorOfferId");

ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_vendorId_offerVariantId_fkey"
  FOREIGN KEY ("vendorId", "offerVariantId") REFERENCES "offer_variants"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_vendorOfferId_fkey"
  FOREIGN KEY ("vendorOfferId") REFERENCES "vendor_offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "variant_price_records" ADD CONSTRAINT "variant_price_records_actorId_fkey"
  FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A new row must name the version's own product, and that product must be
-- public (published at least once, or a pre-Sprint-19 product that is
-- ACTIVE / INACTIVE without firstPublishedAt): a draft never gets a row.
CREATE FUNCTION "variant_price_records_check_insert"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "offer_variants" v
    JOIN "vendor_offers" o ON o."id" = v."vendorOfferId"
    WHERE v."id" = NEW."offerVariantId"
      AND v."vendorOfferId" = NEW."vendorOfferId"
      AND o."vendorId" = NEW."vendorId"
      AND (o."firstPublishedAt" IS NOT NULL OR o."status" IN ('ACTIVE', 'INACTIVE'))
  ) THEN
    RAISE EXCEPTION 'PRICE_RECORD_NOT_PUBLIC: version % of product % is not part of a public product', NEW."offerVariantId", NEW."vendorOfferId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "variant_price_records_insert_check"
  BEFORE INSERT ON "variant_price_records"
  FOR EACH ROW EXECUTE FUNCTION "variant_price_records_check_insert"();

-- Immutable: a recorded price is never changed or removed.
CREATE FUNCTION "variant_price_records_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'PRICE_RECORD_IMMUTABLE: price records are never updated or deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "variant_price_records_no_update_delete"
  BEFORE UPDATE OR DELETE ON "variant_price_records"
  FOR EACH ROW EXECUTE FUNCTION "variant_price_records_immutable"();
CREATE TRIGGER "variant_price_records_no_truncate"
  BEFORE TRUNCATE ON "variant_price_records"
  FOR EACH STATEMENT EXECUTE FUNCTION "variant_price_records_immutable"();
