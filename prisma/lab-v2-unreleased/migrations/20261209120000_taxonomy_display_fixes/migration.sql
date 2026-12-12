-- Phase 2 display fixes (2026-11-28): categories that mixed types for
-- different audiences are split, so a department shows only what it sells.
--   * «حجابات وأوشحة»  -> HIJABS (women, girls) + SCARVES (everyone)
--   * «جوارب وكولونات» -> SOCKS_WEAR (everyone) + TIGHTS_WEAR (women, girls)
--   * «كعب وأحذية مسطحة» -> HEELS (women) + FLATS (women, men, kids)
--   * «ملابس الرضّع» is no category any more: babies are an AGE (the kids
--     age filter); the baby product types stay - bodysuits and rompers under
--     one-pieces, newborn sets under sets.
-- Flat shoes are now also sold for men (stored under the legacy SHOES) and
-- for kids of every gender.
--
-- Reference rows only (product_categories / product_groups / product_types):
-- no product, draft or legacy category is touched - products store the TYPE
-- code, which does not change. Rollback: the reverse UPDATEs/INSERTs below.

-- room in the order for the new categories (each split pair stays in place)
UPDATE "product_categories" SET "sortOrder" = "sortOrder" * 10;

INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'HIJABS', 'ACCESSORIES', 'حجابات', 'Hijabs', "sortOrder" FROM "product_categories" WHERE "code" = 'HIJABS_SCARVES';
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'SCARVES', 'ACCESSORIES', 'أوشحة وشالات', 'Scarves & shawls', "sortOrder" + 5 FROM "product_categories" WHERE "code" = 'HIJABS_SCARVES';
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'SOCKS_WEAR', 'UNDERWEAR', 'جوارب', 'Socks', "sortOrder" FROM "product_categories" WHERE "code" = 'SOCKS_TIGHTS';
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'TIGHTS_WEAR', 'UNDERWEAR', 'كولونات', 'Tights', "sortOrder" + 5 FROM "product_categories" WHERE "code" = 'SOCKS_TIGHTS';
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'HEELS', 'SHOES', 'أحذية بكعب', 'High heels', "sortOrder" FROM "product_categories" WHERE "code" = 'HEELS_FLATS';
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder")
SELECT 'FLATS', 'SHOES', 'أحذية مسطحة', 'Flats', "sortOrder" + 5 FROM "product_categories" WHERE "code" = 'HEELS_FLATS';

UPDATE "product_types" SET "categoryCode" = 'HIJABS' WHERE "code" = 'HIJAB';
UPDATE "product_types" SET "categoryCode" = 'SCARVES' WHERE "code" IN ('SCARF_SHAWL', 'KEFFIYEH');
UPDATE "product_types" SET "categoryCode" = 'SOCKS_WEAR' WHERE "code" = 'SOCKS';
UPDATE "product_types" SET "categoryCode" = 'TIGHTS_WEAR' WHERE "code" = 'TIGHTS';
UPDATE "product_types" SET "categoryCode" = 'HEELS' WHERE "code" = 'HEEL';
UPDATE "product_types" SET "categoryCode" = 'FLATS' WHERE "code" = 'FLAT_SHOE';
-- the baby types under real categories (the age filter is how babies are browsed)
UPDATE "product_types" SET "categoryCode" = 'JUMPSUITS' WHERE "code" IN ('BABY_BODYSUIT', 'BABY_ROMPER');
UPDATE "product_types" SET "categoryCode" = 'SETS' WHERE "code" = 'BABY_SET';
UPDATE "product_categories" SET "nameAr" = 'جمبسوت وقطعة واحدة', "nameEn" = 'Jumpsuits & one-pieces' WHERE "code" = 'JUMPSUITS';

-- flats: men too, and kids of every gender
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('FLAT_SHOE', 'MEN', 'SHOES');
UPDATE "product_types" SET "kidsGenders" = ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[], "aliases" = "aliases" || ARRAY['موكاسين', 'moccasins', 'espadrilles']::TEXT[] WHERE "code" = 'FLAT_SHOE';

DELETE FROM "product_categories" WHERE "code" IN ('HIJABS_SCARVES', 'SOCKS_TIGHTS', 'HEELS_FLATS', 'BABY_CLOTHING');
DELETE FROM "product_groups" WHERE "code" = 'BABY';

-- the same rules the taxonomy migration checked, again
DO $$
DECLARE n INTEGER;
BEGIN
  SELECT COUNT(*) INTO n FROM (
    SELECT "code" FROM "product_groups" UNION ALL
    SELECT "code" FROM "product_categories" UNION ALL
    SELECT "code" FROM "product_types"
  ) x GROUP BY "code" HAVING COUNT(*) > 1;
  IF n IS NOT NULL THEN RAISE EXCEPTION 'TAXONOMY_CODE_REUSED'; END IF;
  SELECT COUNT(*) INTO n FROM "product_type_audiences" a
    WHERE NOT EXISTS (SELECT 1 FROM "taxonomy_category_audiences" c
      WHERE c."categoryCode" = a."legacyCategoryCode" AND c."audience" = a."audience");
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_LEGACY_AUDIENCE_MISMATCH: %', n; END IF;
  SELECT COUNT(*) INTO n FROM "product_categories" c
    WHERE NOT EXISTS (SELECT 1 FROM "product_types" t WHERE t."categoryCode" = c."code");
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_EMPTY_CATEGORY: %', n; END IF;
  SELECT COUNT(*) INTO n FROM "product_type_audiences" a JOIN "product_types" t ON t."code" = a."typeCode"
    WHERE a."audience" = 'KIDS' AND cardinality(t."kidsGenders") = 0;
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_KIDS_TYPE_WITHOUT_GENDER: %', n; END IF;
END $$;
