-- VIA Phase 6.1 - bounded, indexed candidate retrieval for matching.
--
-- Until now a "find a match" scored EVERY live canonical variant in memory
-- (a full catalogue read per search). This adds a retrieval index the
-- search reads with bounded, index-backed queries instead:
--   * match_index: one row per live shared product (model level) and one
--     per published STANDALONE offer - its normalised text (trigram, GiST:
--     nearest-k), its real brand, product type / group, audiences, colour
--     families, size codes, global barcodes and brand-scoped MPNs (GIN).
--     A row is a way to FIND a candidate only: every candidate is re-read
--     live (status, holds, restrictions, merges) before it is shown.
--   * via_match_norm(): the engine's text normalisation (features.py norm):
--     NFKC, lower case, Arabic diacritics / tatweel removed, alef, ta
--     marbuta, ya, waw and hamza forms folded, non-word runs -> one space.
--     The API's matchNorm() is the same function (checked by a test).
--   * match_index_changes: statement-level triggers record that something
--     the index is built from changed; the search refreshes the view
--     (REFRESH ... CONCURRENTLY: readers are never blocked) before reading
--     when a change is waiting, consuming exactly the changes it saw.
--
-- Additive only: a function, a table, a materialized view, triggers that
-- only append to the new table. No existing data or column is changed.
-- Store codes (SKU, store / in-store barcodes) are NOT in the index: they
-- are store-scoped and never a cross-store identifier (phase 6.4).

CREATE FUNCTION "via_match_norm"(t TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT btrim(regexp_replace(
    translate(
      regexp_replace(lower(normalize(coalesce(t, ''), NFKC)),
                     U&'[\064B-\0652\0670\0640]', '', 'g'),
      U&'\0623\0625\0622\0629\0649\0624\0626',
      U&'\0627\0627\0627\0647\064A\0648\064A'),
    '[^[:alnum:]_]+', ' ', 'g'))
$$;

-- MPNs compare case- and separator-insensitively (identity-gate normalizeMpn)
CREATE FUNCTION "via_match_mpn"(t TEXT) RETURNS TEXT
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT NULLIF(upper(regexp_replace(coalesce(t, ''), '[[:space:]\-_./]', '', 'g')), '')
$$;

-- ------------------------------------------------------------ changes
CREATE TABLE "match_index_changes" (
    "id" BIGSERIAL NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "match_index_changes_pkey" PRIMARY KEY ("id")
);

CREATE FUNCTION "match_index_touch"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "match_index_changes" DEFAULT VALUES;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "match_index_touch_canonical_products"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "brandId", "modelName", "canonicalNameAr",
    "canonicalNameEn", "isRestricted", "productType", "mergedIntoId", "categoryId"
  ON "canonical_products" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_canonical_variants"
  AFTER INSERT OR DELETE OR UPDATE OF "gtin", "mpn", "mergedIntoVariantId", "canonicalProductId"
  ON "canonical_product_variants" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_vendor_offers"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "canonicalProductId", "titleAr", "titleEn",
    "brandId", "productTypeCode"
  ON "vendor_offers" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_offer_variants"
  AFTER INSERT OR DELETE OR UPDATE OF "colorCode", "sizeCode", "identifierType",
    "identifierValue", "vendorOfferId", "offerColorId"
  ON "offer_variants" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_offer_audiences"
  AFTER INSERT OR DELETE OR UPDATE
  ON "vendor_offer_audiences" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_offer_colors"
  AFTER INSERT OR DELETE OR UPDATE OF "familyCode"
  ON "offer_colors" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_offer_variant_media"
  AFTER INSERT OR DELETE OR UPDATE OF "url", "sortOrder", "mediaType"
  ON "offer_variant_media" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_brands"
  AFTER INSERT OR DELETE OR UPDATE OF "name", "isNoBrandSentinel"
  ON "brands" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();
CREATE TRIGGER "match_index_touch_product_types"
  AFTER INSERT OR DELETE OR UPDATE OF "nameAr", "nameEn", "aliases", "categoryCode"
  ON "product_types" FOR EACH STATEMENT EXECUTE FUNCTION "match_index_touch"();

-- ------------------------------------------------------------ index
CREATE MATERIALIZED VIEW "match_index" AS
SELECT
  'PRODUCT'::text AS kind,
  cp.id AS entry_id,
  cp.id AS canonical_product_id,
  NULL::text AS offer_id,
  NULL::text AS vendor_id,
  CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE cp."brandId" END AS brand_id,
  CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE b.name END AS brand_name,
  cp."modelName" AS model_name,
  ty.code AS product_type_code,
  pc."groupCode" AS type_group_code,
  coalesce(au.v, '{}') AS audiences,
  coalesce(co.v, '{}') AS color_families,
  coalesce(sz.v, '{}') AS size_codes,
  coalesce(gt.v, '{}') AS gtins,
  coalesce(mp.v, '{}') AS mpns,
  coalesce(im.v, '{}') AS image_urls,
  "via_match_norm"(concat_ws(' ',
    CASE WHEN b."isNoBrandSentinel" THEN NULL ELSE b.name END,
    cp."modelName", cp."canonicalNameAr", cp."canonicalNameEn",
    ty."nameAr", ty."nameEn", array_to_string(ty.aliases, ' '))) AS search_text
FROM "canonical_products" cp
JOIN "brands" b ON b.id = cp."brandId"
LEFT JOIN LATERAL (
  SELECT vo."productTypeCode" AS code FROM "vendor_offers" vo
  WHERE vo."canonicalProductId" = cp.id AND vo."productTypeCode" IS NOT NULL
  GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) t ON true
LEFT JOIN "product_types" ty ON ty.code = t.code
LEFT JOIN "product_categories" pc ON pc.code = ty."categoryCode"
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT a.audience::text ORDER BY a.audience::text) AS v
  FROM "vendor_offer_audiences" a JOIN "vendor_offers" vo ON vo.id = a."vendorOfferId"
  WHERE vo."canonicalProductId" = cp.id) au ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT coalesce(ov."colorCode", oc."familyCode") ORDER BY coalesce(ov."colorCode", oc."familyCode")) AS v
  FROM "offer_variants" ov JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
  LEFT JOIN "offer_colors" oc ON oc.id = ov."offerColorId"
  WHERE vo."canonicalProductId" = cp.id AND coalesce(ov."colorCode", oc."familyCode") IS NOT NULL) co ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT ov."sizeCode" ORDER BY ov."sizeCode") AS v
  FROM "offer_variants" ov JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
  WHERE vo."canonicalProductId" = cp.id AND ov."sizeCode" IS NOT NULL) sz ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT g ORDER BY g) AS v FROM (
    SELECT cv.gtin AS g FROM "canonical_product_variants" cv
    WHERE cv."canonicalProductId" = cp.id AND cv.gtin IS NOT NULL AND cv."mergedIntoVariantId" IS NULL
    UNION
    SELECT regexp_replace(ov."identifierValue", '[[:space:]-]', '', 'g') FROM "offer_variants" ov
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND ov."identifierType" IN ('GTIN', 'EAN', 'UPC', 'ISBN')
      AND ov."identifierValue" IS NOT NULL) x) gt ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT m ORDER BY m) AS v FROM (
    SELECT "via_match_mpn"(cv.mpn) AS m FROM "canonical_product_variants" cv
    WHERE cv."canonicalProductId" = cp.id AND cv."mergedIntoVariantId" IS NULL
    UNION
    SELECT "via_match_mpn"(ov."identifierValue") FROM "offer_variants" ov
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND ov."identifierType" = 'MPN') x
  WHERE m IS NOT NULL) mp ON true
LEFT JOIN LATERAL (
  SELECT array_agg(url ORDER BY o) AS v FROM (
    SELECT m.url, row_number() OVER (ORDER BY (ov."canonicalVariantId" IS NOT NULL) DESC, vo.id, m."sortOrder", m.id) AS o
    FROM "offer_variant_media" m
    JOIN "offer_variants" ov ON ov.id = m."offerVariantId"
    JOIN "vendor_offers" vo ON vo.id = ov."vendorOfferId"
    WHERE vo."canonicalProductId" = cp.id AND m."mediaType" = 'IMAGE'
    ORDER BY o LIMIT 3) x) im ON true
WHERE cp.status NOT IN ('MERGED', 'ARCHIVED') AND cp."mergedIntoId" IS NULL
  AND cp."productType" <> 'BUNDLE' AND NOT cp."isRestricted"

UNION ALL

SELECT
  'OFFER'::text,
  vo.id,
  NULL::text,
  vo.id,
  vo."vendorId",
  CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE vo."brandId" END,
  CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE b.name END,
  coalesce(NULLIF(vo."titleEn", ''), vo."titleAr"),
  ty.code,
  pc."groupCode",
  coalesce(au.v, '{}'),
  coalesce(co.v, '{}'),
  coalesce(sz.v, '{}'),
  coalesce(gt.v, '{}'),
  coalesce(mp.v, '{}'),
  coalesce(im.v, '{}'),
  "via_match_norm"(concat_ws(' ',
    CASE WHEN b.id IS NULL OR b."isNoBrandSentinel" THEN NULL ELSE b.name END,
    vo."titleAr", vo."titleEn", ty."nameAr", ty."nameEn"))
FROM "vendor_offers" vo
LEFT JOIN "brands" b ON b.id = vo."brandId"
LEFT JOIN "product_types" ty ON ty.code = vo."productTypeCode"
LEFT JOIN "product_categories" pc ON pc.code = ty."categoryCode"
LEFT JOIN LATERAL (
  SELECT array_agg(a.audience::text ORDER BY a.audience::text) AS v
  FROM "vendor_offer_audiences" a WHERE a."vendorOfferId" = vo.id) au ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT coalesce(ov."colorCode", oc."familyCode") ORDER BY coalesce(ov."colorCode", oc."familyCode")) AS v
  FROM "offer_variants" ov LEFT JOIN "offer_colors" oc ON oc.id = ov."offerColorId"
  WHERE ov."vendorOfferId" = vo.id AND coalesce(ov."colorCode", oc."familyCode") IS NOT NULL) co ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT ov."sizeCode" ORDER BY ov."sizeCode") AS v
  FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id AND ov."sizeCode" IS NOT NULL) sz ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT regexp_replace(ov."identifierValue", '[[:space:]-]', '', 'g')) AS v
  FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id
    AND ov."identifierType" IN ('GTIN', 'EAN', 'UPC', 'ISBN') AND ov."identifierValue" IS NOT NULL) gt ON true
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT "via_match_mpn"(ov."identifierValue")) AS v
  FROM "offer_variants" ov WHERE ov."vendorOfferId" = vo.id AND ov."identifierType" = 'MPN'
    AND "via_match_mpn"(ov."identifierValue") IS NOT NULL) mp ON true
LEFT JOIN LATERAL (
  SELECT array_agg(url ORDER BY o) AS v FROM (
    SELECT m.url, row_number() OVER (ORDER BY ov.id, m."sortOrder", m.id) AS o
    FROM "offer_variant_media" m JOIN "offer_variants" ov ON ov.id = m."offerVariantId"
    WHERE ov."vendorOfferId" = vo.id AND m."mediaType" = 'IMAGE'
    ORDER BY o LIMIT 3) x) im ON true
WHERE vo."canonicalProductId" IS NULL AND vo.status = 'ACTIVE'
WITH DATA;

CREATE UNIQUE INDEX "match_index_entry" ON "match_index" (kind, entry_id);
-- nearest-k by text, one index per kind (10,000 offers never crowd out products)
CREATE INDEX "match_index_product_text" ON "match_index" USING gist (search_text gist_trgm_ops) WHERE kind = 'PRODUCT';
CREATE INDEX "match_index_offer_text" ON "match_index" USING gist (search_text gist_trgm_ops) WHERE kind = 'OFFER';
CREATE INDEX "match_index_gtins" ON "match_index" USING gin (gtins);
CREATE INDEX "match_index_mpns" ON "match_index" USING gin (mpns);
CREATE INDEX "match_index_brand" ON "match_index" (brand_id);
CREATE INDEX "match_index_type_group" ON "match_index" (type_group_code);
CREATE INDEX "match_index_vendor" ON "match_index" (vendor_id);
