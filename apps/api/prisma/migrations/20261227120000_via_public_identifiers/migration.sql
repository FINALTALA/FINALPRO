-- VIA Public Identifiers V1 (2026-12-12).
--   vendor_offers."viaCode"          VIA-XXXX-XXXX    the product in its store
--   offer_variants."viaVariantCode"  VIA-V-XXXX-XXXX  one colour x size version
-- The eight characters: seven random ones and a check character. Alphabet
-- (31): digits and capital letters without I, L, O, U and V. A code says
-- nothing about the UUID, the store, the price or the category.
--
-- Additive only: two columns. The SKU, storeInventoryBarcode,
-- offer_barcodes, the canonical links and the content revision are not
-- touched (the content-revision and price triggers watch other columns).
--
-- The DATABASE generates every code (BEFORE INSERT), so a draft's publish,
-- an import, a seed and any later path get one without knowing about it. A
-- code is never typed in and never changes.

-- ---------------------------------------------------------------- functions

-- Seven random characters + the check character. Randomness: the bytes of
-- gen_random_uuid() (cryptographic), without its two fixed-bits bytes;
-- bytes of 248 and over are dropped so that all 31 characters are equally
-- likely.
CREATE FUNCTION "via_code_new_body"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  alphabet CONSTANT text := '0123456789ABCDEFGHJKMNPQRSTWXYZ';
  raw bytea;
  body text := '';
  total int := 0;
  value int;
BEGIN
  WHILE length(body) < 7 LOOP
    raw := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    FOR i IN 0..15 LOOP
      CONTINUE WHEN i IN (6, 8);
      value := get_byte(raw, i);
      CONTINUE WHEN value >= 248;
      value := value % 31;
      body := body || substr(alphabet, value + 1, 1);
      total := total + length(body) * value;
      EXIT WHEN length(body) = 7;
    END LOOP;
  END LOOP;
  RETURN body || substr(alphabet, total % 31 + 1, 1);
END $$;

-- The whole format rule: prefix, hyphens, alphabet and check character. It
-- calls built-in functions only, so a restored dump checks its rows the
-- same way. The check character catches any one wrong character and any two
-- neighbouring characters swapped.
CREATE FUNCTION "via_code_is_valid"(code text, prefix text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  alphabet CONSTANT text := '0123456789ABCDEFGHJKMNPQRSTWXYZ';
  body text;
  total int := 0;
BEGIN
  IF code IS NULL
     OR left(code, length(prefix)) <> prefix
     OR substr(code, length(prefix) + 1) !~ '^[0-9A-HJKMNP-TW-Z]{4}-[0-9A-HJKMNP-TW-Z]{4}$'
  THEN
    RETURN false;
  END IF;
  body := replace(substr(code, length(prefix) + 1), '-', '');
  FOR i IN 1..7 LOOP
    total := total + i * (strpos(alphabet, substr(body, i, 1)) - 1);
  END LOOP;
  RETURN substr(alphabet, total % 31 + 1, 1) = right(body, 1);
END $$;

-- A code no product has yet. A collision (about one in ten thousand even
-- with millions of products) is simply drawn again; the unique index below is
-- the last word for two transactions drawing the same code at one moment.
CREATE FUNCTION "via_new_offer_code"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  body text;
  code text;
BEGIN
  FOR attempt IN 1..20 LOOP
    body := "via_code_new_body"();
    code := 'VIA-' || left(body, 4) || '-' || right(body, 4);
    IF NOT EXISTS (SELECT 1 FROM "vendor_offers" WHERE "viaCode" = code) THEN
      RETURN code;
    END IF;
  END LOOP;
  RAISE EXCEPTION 'VIA_CODE_EXHAUSTED: no free VIA ID in 20 draws';
END $$;

CREATE FUNCTION "via_new_variant_code"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  body text;
  code text;
BEGIN
  FOR attempt IN 1..20 LOOP
    body := "via_code_new_body"();
    code := 'VIA-V-' || left(body, 4) || '-' || right(body, 4);
    IF NOT EXISTS (SELECT 1 FROM "offer_variants" WHERE "viaVariantCode" = code) THEN
      RETURN code;
    END IF;
  END LOOP;
  RAISE EXCEPTION 'VIA_CODE_EXHAUSTED: no free VIA Variant ID in 20 draws';
END $$;

-- ------------------------------------------------------ columns and backfill

ALTER TABLE "vendor_offers" ADD COLUMN "viaCode" TEXT;
ALTER TABLE "offer_variants" ADD COLUMN "viaVariantCode" TEXT;

CREATE UNIQUE INDEX "vendor_offers_viaCode_key" ON "vendor_offers"("viaCode");
CREATE UNIQUE INDEX "offer_variants_viaVariantCode_key" ON "offer_variants"("viaVariantCode");

-- Every existing row, whatever its status (hidden and archived too), one by
-- one so that each draw sees the codes given before it.
DO $$
DECLARE
  row_id text;
BEGIN
  FOR row_id IN SELECT "id" FROM "vendor_offers" LOOP
    UPDATE "vendor_offers" SET "viaCode" = "via_new_offer_code"() WHERE "id" = row_id;
  END LOOP;
  FOR row_id IN SELECT "id" FROM "offer_variants" LOOP
    UPDATE "offer_variants" SET "viaVariantCode" = "via_new_variant_code"() WHERE "id" = row_id;
  END LOOP;
END $$;

ALTER TABLE "vendor_offers" ALTER COLUMN "viaCode" SET NOT NULL;
ALTER TABLE "offer_variants" ALTER COLUMN "viaVariantCode" SET NOT NULL;

ALTER TABLE "vendor_offers" ADD CONSTRAINT "vendor_offers_viaCode_format"
  CHECK ("via_code_is_valid"("viaCode", 'VIA-'));
ALTER TABLE "offer_variants" ADD CONSTRAINT "offer_variants_viaVariantCode_format"
  CHECK ("via_code_is_valid"("viaVariantCode", 'VIA-V-'));

-- ----------------------------------------------------------------- triggers

CREATE FUNCTION "vendor_offers_via_code"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'VIA_CODE_IMMUTABLE: the VIA ID of a product never changes';
  END IF;
  IF NEW."viaCode" IS NOT NULL THEN
    RAISE EXCEPTION 'VIA_CODE_GENERATED_ONLY: the VIA ID is generated by the database';
  END IF;
  NEW."viaCode" := "via_new_offer_code"();
  RETURN NEW;
END $$;

CREATE FUNCTION "offer_variants_via_code"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'VIA_CODE_IMMUTABLE: the VIA Variant ID of a version never changes';
  END IF;
  IF NEW."viaVariantCode" IS NOT NULL THEN
    RAISE EXCEPTION 'VIA_CODE_GENERATED_ONLY: the VIA Variant ID is generated by the database';
  END IF;
  NEW."viaVariantCode" := "via_new_variant_code"();
  RETURN NEW;
END $$;

CREATE TRIGGER "vendor_offers_via_code_new" BEFORE INSERT ON "vendor_offers"
  FOR EACH ROW EXECUTE FUNCTION "vendor_offers_via_code"();
CREATE TRIGGER "vendor_offers_via_code_kept" BEFORE UPDATE ON "vendor_offers"
  FOR EACH ROW WHEN (OLD."viaCode" IS DISTINCT FROM NEW."viaCode")
  EXECUTE FUNCTION "vendor_offers_via_code"();
CREATE TRIGGER "offer_variants_via_code_new" BEFORE INSERT ON "offer_variants"
  FOR EACH ROW EXECUTE FUNCTION "offer_variants_via_code"();
CREATE TRIGGER "offer_variants_via_code_kept" BEFORE UPDATE ON "offer_variants"
  FOR EACH ROW WHEN (OLD."viaVariantCode" IS DISTINCT FROM NEW."viaVariantCode")
  EXECUTE FUNCTION "offer_variants_via_code"();
