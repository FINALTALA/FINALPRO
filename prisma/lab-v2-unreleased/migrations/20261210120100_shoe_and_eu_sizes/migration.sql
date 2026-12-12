-- Phase 3 (size systems), step 2 of 2 (2026-11-29).
--
-- * SHOE_EU: EU shoe sizes 16-48 with every half size (65 sizes), group
--   SHOE - never the same thing as EU clothing (EU_38 is a dress size,
--   SHOE_EU_38 a shoe size; nothing converts one into the other).
-- * EU clothing: 32, 34 and 50-60 (even only) added to the existing 36-48.
-- * product_types."sizeKind": FOOTWEAR for the seven shoe types (they take
--   SHOE_EU), APPAREL for every other type (unchanged behaviour);
--   "allowsOneSize": slippers may also be one size.
--
-- Additive only: existing sizes keep their codes and labels (only their
-- sort order is spaced out to make room); no product, variant, stock,
-- order or draft is touched. Rollback: DELETE the 73 new sizes (none used),
-- DROP COLUMN product_types."sizeKind" / "allowsOneSize", DROP TYPE
-- "ProductSizeKind" (the SHOE enum value stays harmlessly).

-- room in the order: x10, so EU 32/34 come before 36 and 50-60 after 48
UPDATE "taxonomy_sizes" SET "sortOrder" = "sortOrder" * 10;

INSERT INTO "taxonomy_sizes" ("code", "label", "group", "sortOrder") VALUES
  ('EU_32', '32', 'ADULT', 96),
  ('EU_34', '34', 'ADULT', 98),
  ('EU_50', '50', 'ADULT', 161),
  ('EU_52', '52', 'ADULT', 162),
  ('EU_54', '54', 'ADULT', 163),
  ('EU_56', '56', 'ADULT', 164),
  ('EU_58', '58', 'ADULT', 165),
  ('EU_60', '60', 'ADULT', 166);

INSERT INTO "taxonomy_sizes" ("code", "label", "group", "sortOrder") VALUES
  ('SHOE_EU_16', '16', 'SHOE', 1001),
  ('SHOE_EU_16_5', '16.5', 'SHOE', 1002),
  ('SHOE_EU_17', '17', 'SHOE', 1003),
  ('SHOE_EU_17_5', '17.5', 'SHOE', 1004),
  ('SHOE_EU_18', '18', 'SHOE', 1005),
  ('SHOE_EU_18_5', '18.5', 'SHOE', 1006),
  ('SHOE_EU_19', '19', 'SHOE', 1007),
  ('SHOE_EU_19_5', '19.5', 'SHOE', 1008),
  ('SHOE_EU_20', '20', 'SHOE', 1009),
  ('SHOE_EU_20_5', '20.5', 'SHOE', 1010),
  ('SHOE_EU_21', '21', 'SHOE', 1011),
  ('SHOE_EU_21_5', '21.5', 'SHOE', 1012),
  ('SHOE_EU_22', '22', 'SHOE', 1013),
  ('SHOE_EU_22_5', '22.5', 'SHOE', 1014),
  ('SHOE_EU_23', '23', 'SHOE', 1015),
  ('SHOE_EU_23_5', '23.5', 'SHOE', 1016),
  ('SHOE_EU_24', '24', 'SHOE', 1017),
  ('SHOE_EU_24_5', '24.5', 'SHOE', 1018),
  ('SHOE_EU_25', '25', 'SHOE', 1019),
  ('SHOE_EU_25_5', '25.5', 'SHOE', 1020),
  ('SHOE_EU_26', '26', 'SHOE', 1021),
  ('SHOE_EU_26_5', '26.5', 'SHOE', 1022),
  ('SHOE_EU_27', '27', 'SHOE', 1023),
  ('SHOE_EU_27_5', '27.5', 'SHOE', 1024),
  ('SHOE_EU_28', '28', 'SHOE', 1025),
  ('SHOE_EU_28_5', '28.5', 'SHOE', 1026),
  ('SHOE_EU_29', '29', 'SHOE', 1027),
  ('SHOE_EU_29_5', '29.5', 'SHOE', 1028),
  ('SHOE_EU_30', '30', 'SHOE', 1029),
  ('SHOE_EU_30_5', '30.5', 'SHOE', 1030),
  ('SHOE_EU_31', '31', 'SHOE', 1031),
  ('SHOE_EU_31_5', '31.5', 'SHOE', 1032),
  ('SHOE_EU_32', '32', 'SHOE', 1033),
  ('SHOE_EU_32_5', '32.5', 'SHOE', 1034),
  ('SHOE_EU_33', '33', 'SHOE', 1035),
  ('SHOE_EU_33_5', '33.5', 'SHOE', 1036),
  ('SHOE_EU_34', '34', 'SHOE', 1037),
  ('SHOE_EU_34_5', '34.5', 'SHOE', 1038),
  ('SHOE_EU_35', '35', 'SHOE', 1039),
  ('SHOE_EU_35_5', '35.5', 'SHOE', 1040),
  ('SHOE_EU_36', '36', 'SHOE', 1041),
  ('SHOE_EU_36_5', '36.5', 'SHOE', 1042),
  ('SHOE_EU_37', '37', 'SHOE', 1043),
  ('SHOE_EU_37_5', '37.5', 'SHOE', 1044),
  ('SHOE_EU_38', '38', 'SHOE', 1045),
  ('SHOE_EU_38_5', '38.5', 'SHOE', 1046),
  ('SHOE_EU_39', '39', 'SHOE', 1047),
  ('SHOE_EU_39_5', '39.5', 'SHOE', 1048),
  ('SHOE_EU_40', '40', 'SHOE', 1049),
  ('SHOE_EU_40_5', '40.5', 'SHOE', 1050),
  ('SHOE_EU_41', '41', 'SHOE', 1051),
  ('SHOE_EU_41_5', '41.5', 'SHOE', 1052),
  ('SHOE_EU_42', '42', 'SHOE', 1053),
  ('SHOE_EU_42_5', '42.5', 'SHOE', 1054),
  ('SHOE_EU_43', '43', 'SHOE', 1055),
  ('SHOE_EU_43_5', '43.5', 'SHOE', 1056),
  ('SHOE_EU_44', '44', 'SHOE', 1057),
  ('SHOE_EU_44_5', '44.5', 'SHOE', 1058),
  ('SHOE_EU_45', '45', 'SHOE', 1059),
  ('SHOE_EU_45_5', '45.5', 'SHOE', 1060),
  ('SHOE_EU_46', '46', 'SHOE', 1061),
  ('SHOE_EU_46_5', '46.5', 'SHOE', 1062),
  ('SHOE_EU_47', '47', 'SHOE', 1063),
  ('SHOE_EU_47_5', '47.5', 'SHOE', 1064),
  ('SHOE_EU_48', '48', 'SHOE', 1065);

CREATE TYPE "ProductSizeKind" AS ENUM ('APPAREL', 'FOOTWEAR');
ALTER TABLE "product_types" ADD COLUMN "sizeKind" "ProductSizeKind" NOT NULL DEFAULT 'APPAREL';
ALTER TABLE "product_types" ADD COLUMN "allowsOneSize" BOOLEAN NOT NULL DEFAULT false;
UPDATE "product_types" SET "sizeKind" = 'FOOTWEAR'
  WHERE "categoryCode" IN (SELECT "code" FROM "product_categories" WHERE "groupCode" = 'SHOES');
UPDATE "product_types" SET "allowsOneSize" = true WHERE "code" = 'SLIPPER';

DO $$
DECLARE n INTEGER;
BEGIN
  SELECT COUNT(*) INTO n FROM "taxonomy_sizes" WHERE "group" = 'SHOE';
  IF n <> 65 THEN RAISE EXCEPTION 'SHOE_SIZES_COUNT: %', n; END IF;
  SELECT COUNT(*) INTO n FROM "product_types" WHERE "sizeKind" = 'FOOTWEAR';
  IF n <> 7 THEN RAISE EXCEPTION 'FOOTWEAR_TYPES_COUNT: %', n; END IF;
  SELECT COUNT(*) INTO n FROM (SELECT "sortOrder" FROM "taxonomy_sizes" GROUP BY 1 HAVING COUNT(*) > 1) d;
  IF n > 0 THEN RAISE EXCEPTION 'SIZE_SORT_ORDER_REUSED: %', n; END IF;
END $$;
