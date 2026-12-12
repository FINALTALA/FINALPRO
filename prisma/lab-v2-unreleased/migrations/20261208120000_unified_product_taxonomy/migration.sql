-- Phase 2 (2026-11-28): the unified product taxonomy.
--
-- Product group -> category -> product type: ONE tree for every audience
-- (a dress is one type, for WOMEN and for KIDS), the audiences a type is
-- sold for kept separately (product_type_audiences). Each (type, audience)
-- names the LEGACY category (taxonomy_categories) the product is still
-- stored under, so templates, size guides, sales rank, storefront
-- catalogues, the Excel import and every existing filter keep working
-- unchanged. Kids: a gender (girls / boys / unisex) on the product, and age
-- groups over the existing KIDS_AGE sizes (no new size).
--
-- Additive only: new enums, new tables with their bilingual reference rows,
-- two nullable columns on vendor_offers and one on taxonomy_sizes (filled for
-- the 18 age sizes). No existing product, draft or category is changed: a
-- product without a type is read through legacy_category_types.
--
-- Rollback: DROP the columns vendor_offers."productTypeCode",
-- vendor_offers."kidsGender", taxonomy_sizes."ageGroup"; DROP the tables
-- legacy_category_types, product_type_audiences, product_types,
-- product_categories, product_groups, kids_genders, kids_age_groups; DROP
-- TYPE "KidsGender", "KidsAgeGroup".

CREATE TYPE "KidsGender" AS ENUM ('GIRLS', 'BOYS', 'UNISEX');
CREATE TYPE "KidsAgeGroup" AS ENUM ('NEWBORN', 'BABY', 'TODDLER', 'CHILDREN', 'TEENS');

CREATE TABLE "product_groups" (
  "code" TEXT PRIMARY KEY CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  "nameAr" TEXT NOT NULL CHECK (btrim("nameAr") <> ''),
  "nameEn" TEXT NOT NULL CHECK (btrim("nameEn") <> ''),
  "sortOrder" INTEGER NOT NULL
);
CREATE TABLE "product_categories" (
  "code" TEXT PRIMARY KEY CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  "groupCode" TEXT NOT NULL REFERENCES "product_groups"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  "nameAr" TEXT NOT NULL CHECK (btrim("nameAr") <> ''),
  "nameEn" TEXT NOT NULL CHECK (btrim("nameEn") <> ''),
  "sortOrder" INTEGER NOT NULL
);
CREATE INDEX "product_categories_groupCode_idx" ON "product_categories"("groupCode");
CREATE TABLE "product_types" (
  "code" TEXT PRIMARY KEY CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  "categoryCode" TEXT NOT NULL REFERENCES "product_categories"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  "nameAr" TEXT NOT NULL CHECK (btrim("nameAr") <> ''),
  "nameEn" TEXT NOT NULL CHECK (btrim("nameEn") <> ''),
  "sortOrder" INTEGER NOT NULL,
  -- search words (Arabic and English spellings, common styles): never shown, only matched
  "aliases" TEXT[] NOT NULL DEFAULT '{}',
  -- the genders a KIDS product of this type can be (empty: not sold for kids)
  "kidsGenders" "KidsGender"[] NOT NULL DEFAULT '{}'
);
CREATE INDEX "product_types_categoryCode_idx" ON "product_types"("categoryCode");
CREATE TABLE "product_type_audiences" (
  "typeCode" TEXT NOT NULL REFERENCES "product_types"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  "audience" "ProductAudience" NOT NULL,
  "legacyCategoryCode" TEXT NOT NULL REFERENCES "taxonomy_categories"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY ("typeCode", "audience")
);
CREATE TABLE "legacy_category_types" (
  "legacyCategoryCode" TEXT PRIMARY KEY REFERENCES "taxonomy_categories"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  "typeCode" TEXT NOT NULL REFERENCES "product_types"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  -- the kids gender the legacy category implies (GIRLS_DRESSES: girls), when it does
  "kidsGender" "KidsGender"
);
CREATE TABLE "kids_genders" (
  "code" "KidsGender" PRIMARY KEY,
  "nameAr" TEXT NOT NULL,
  "nameEn" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL
);
CREATE TABLE "kids_age_groups" (
  "code" "KidsAgeGroup" PRIMARY KEY,
  "nameAr" TEXT NOT NULL,
  "nameEn" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL
);

INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('TOPS', 'ملابس علوية', 'Tops', 1);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('BOTTOMS', 'ملابس سفلية', 'Bottoms', 2);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('OUTERWEAR', 'ملابس خارجية', 'Outerwear', 3);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('DRESSES_ONEPIECE', 'فساتين وقطعة واحدة', 'Dresses & one-pieces', 4);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('SETS_SUITS', 'أطقم وبدلات', 'Sets & suits', 5);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('TRADITIONAL', 'ملابس تقليدية ومحتشمة', 'Traditional & modest wear', 6);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('BABY', 'ملابس المواليد والرضّع', 'Newborn & baby', 7);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('SWIMWEAR', 'ملابس سباحة', 'Swimwear', 8);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('SLEEP_LOUNGE', 'ملابس نوم ومنزلية', 'Sleep & lounge', 9);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('UNDERWEAR', 'ملابس داخلية وجوارب', 'Underwear & socks', 10);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('SHOES', 'أحذية', 'Shoes', 11);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('BAGS_WALLETS', 'حقائب ومحافظ', 'Bags & wallets', 12);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('JEWELLERY_WATCHES', 'مجوهرات وساعات', 'Jewellery & watches', 13);
INSERT INTO "product_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('ACCESSORIES', 'إكسسوارات', 'Accessories', 14);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('TOPS_TEES', 'TOPS', 'بلايز وتيشيرتات', 'Tops & T-shirts', 1);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SHIRTWEAR', 'TOPS', 'قمصان', 'Shirts', 2);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('KNITWEAR', 'TOPS', 'كنزات وتريكو', 'Knitwear', 3);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('HOODIES_SWEATS', 'TOPS', 'هوديز وسويت شيرت', 'Hoodies & sweatshirts', 4);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('PANTS', 'BOTTOMS', 'بناطيل وليغينغز', 'Trousers & leggings', 5);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('DENIM', 'BOTTOMS', 'جينز', 'Jeans', 6);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SKIRTS', 'BOTTOMS', 'تنانير', 'Skirts', 7);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SHORTS_WEAR', 'BOTTOMS', 'شورتات', 'Shorts', 8);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('JACKETS', 'OUTERWEAR', 'جاكيتات', 'Jackets', 9);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('COATS', 'OUTERWEAR', 'معاطف', 'Coats', 10);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('BLAZERS', 'OUTERWEAR', 'بليزرات', 'Blazers', 11);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('DRESSES', 'DRESSES_ONEPIECE', 'فساتين', 'Dresses', 12);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('JUMPSUITS', 'DRESSES_ONEPIECE', 'جمبسوت وأوفرول', 'Jumpsuits & overalls', 13);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SETS', 'SETS_SUITS', 'أطقم', 'Sets', 14);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SUITS', 'SETS_SUITS', 'بدلات رسمية', 'Suits', 15);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('ABAYAS', 'TRADITIONAL', 'عبايات', 'Abayas', 16);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('JALABIYAS', 'TRADITIONAL', 'جلابيات وقفاطين', 'Jalabiyas & kaftans', 17);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('THOBES', 'TRADITIONAL', 'أثواب', 'Thobes', 18);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('PRAYER_WEAR', 'TRADITIONAL', 'ملابس صلاة', 'Prayer wear', 19);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('BABY_CLOTHING', 'BABY', 'ملابس الرضّع', 'Baby clothing', 20);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SWIM_BEACH', 'SWIMWEAR', 'ملابس سباحة وشاطئ', 'Swim & beach', 21);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SLEEPWEAR', 'SLEEP_LOUNGE', 'ملابس نوم', 'Sleepwear', 22);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('LOUNGEWEAR', 'SLEEP_LOUNGE', 'ملابس منزلية', 'Loungewear', 23);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('INNERWEAR', 'UNDERWEAR', 'ملابس داخلية', 'Underwear', 24);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('LINGERIE', 'UNDERWEAR', 'لانجري', 'Lingerie', 25);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SOCKS_TIGHTS', 'UNDERWEAR', 'جوارب وكولونات', 'Socks & tights', 26);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SNEAKERS', 'SHOES', 'أحذية رياضية', 'Sneakers', 27);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('BOOTS', 'SHOES', 'بوت وجزمات', 'Boots', 28);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('HEELS_FLATS', 'SHOES', 'كعب وأحذية مسطحة', 'Heels & flats', 29);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('FORMAL_SHOES', 'SHOES', 'أحذية رسمية', 'Formal shoes', 30);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('SANDALS_SLIPPERS', 'SHOES', 'صنادل وشباشب', 'Sandals & slippers', 31);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('BAGS', 'BAGS_WALLETS', 'حقائب', 'Bags', 32);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('WALLETS', 'BAGS_WALLETS', 'محافظ', 'Wallets', 33);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('JEWELLERY', 'JEWELLERY_WATCHES', 'مجوهرات', 'Jewellery', 34);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('WATCHES', 'JEWELLERY_WATCHES', 'ساعات', 'Watches', 35);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('HIJABS_SCARVES', 'ACCESSORIES', 'حجابات وأوشحة', 'Hijabs & scarves', 36);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('HATS_CAPS', 'ACCESSORIES', 'قبعات وطواقي', 'Hats & caps', 37);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('EYEWEAR', 'ACCESSORIES', 'نظارات', 'Eyewear', 38);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('BELTS', 'ACCESSORIES', 'أحزمة', 'Belts', 39);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('HAIR_ACCESSORIES', 'ACCESSORIES', 'إكسسوارات الشعر', 'Hair accessories', 40);
INSERT INTO "product_categories" ("code", "groupCode", "nameAr", "nameEn", "sortOrder") VALUES ('OTHER_ACCESSORIES', 'ACCESSORIES', 'إكسسوارات أخرى', 'Other accessories', 41);
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TOP', 'TOPS_TEES', 'بلوزة / توب', 'Top / blouse', 1, ARRAY['بلوزة', 'بلوزه', 'بلايز', 'توب', 'blouse', 'top', 'tunic', 'تونيك', 'crop top', 'كروب']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TOP', 'WOMEN', 'TOPS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TOP', 'MEN', 'BLOUSES_MEN');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TOP', 'KIDS', 'TOPS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TANK_TOP', 'TOPS_TEES', 'توب بحمالات / كت', 'Tank top / cami', 2, ARRAY['كت', 'حمالات', 'تانك', 'tank', 'cami', 'camisole', 'sleeveless top']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TANK_TOP', 'WOMEN', 'TOPS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TANK_TOP', 'KIDS', 'TOPS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TSHIRT', 'TOPS_TEES', 'تيشيرت', 'T-shirt', 3, ARRAY['تيشيرت', 'تي شيرت', 'تشيرت', 't-shirt', 'tshirt', 'tee', 'oversized', 'اوفر سايز']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TSHIRT', 'WOMEN', 'TSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TSHIRT', 'MEN', 'TSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TSHIRT', 'KIDS', 'TSHIRTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('POLO', 'TOPS_TEES', 'قميص بولو', 'Polo shirt', 4, ARRAY['بولو', 'polo']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('POLO', 'WOMEN', 'TSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('POLO', 'MEN', 'TSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('POLO', 'KIDS', 'TSHIRTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SHIRT', 'SHIRTWEAR', 'قميص', 'Shirt', 5, ARRAY['قميص', 'قمصان', 'shirt', 'button-down', 'overshirt']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHIRT', 'WOMEN', 'SHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHIRT', 'MEN', 'SHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHIRT', 'KIDS', 'SHIRTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SWEATER', 'KNITWEAR', 'كنزة', 'Sweater', 6, ARRAY['كنزة', 'كنزه', 'بلوفر', 'تريكو', 'صوف', 'sweater', 'jumper', 'pullover', 'knit']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATER', 'WOMEN', 'KNITWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATER', 'MEN', 'KNITWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATER', 'KIDS', 'KNITWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('CARDIGAN', 'KNITWEAR', 'كارديغان', 'Cardigan', 7, ARRAY['كارديغان', 'كارديجان', 'جاكيت تريكو', 'cardigan']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CARDIGAN', 'WOMEN', 'CARDIGANS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CARDIGAN', 'MEN', 'KNITWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CARDIGAN', 'KIDS', 'KNITWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HOODIE', 'HOODIES_SWEATS', 'هودي', 'Hoodie', 8, ARRAY['هودي', 'هوديز', 'كابيشون', 'hoodie', 'hooded']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HOODIE', 'WOMEN', 'HOODIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HOODIE', 'MEN', 'HOODIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HOODIE', 'KIDS', 'HOODIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SWEATSHIRT', 'HOODIES_SWEATS', 'سويت شيرت', 'Sweatshirt', 9, ARRAY['سويت شيرت', 'سويتشيرت', 'sweatshirt', 'crewneck']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATSHIRT', 'WOMEN', 'SWEATSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATSHIRT', 'MEN', 'SWEATSHIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATSHIRT', 'KIDS', 'SWEATSHIRTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TROUSERS', 'PANTS', 'بنطال', 'Trousers', 10, ARRAY['بنطال', 'بنطلون', 'بنطلونات', 'بناطيل', 'trousers', 'pants', 'chino', 'cargo', 'كارجو', 'wide leg']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TROUSERS', 'WOMEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TROUSERS', 'MEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TROUSERS', 'KIDS', 'TROUSERS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('LEGGINGS', 'PANTS', 'ليغينغز', 'Leggings', 11, ARRAY['ليغينغز', 'ليجنز', 'ليقنز', 'leggings', 'tights pants']::TEXT[], ARRAY['GIRLS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LEGGINGS', 'WOMEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LEGGINGS', 'KIDS', 'LEGGINGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SWEATPANTS', 'PANTS', 'بنطال رياضي', 'Sweatpants / joggers', 12, ARRAY['ترينج', 'بنطلون رياضي', 'جوغر', 'sweatpants', 'joggers', 'jogger', 'track pants']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATPANTS', 'WOMEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATPANTS', 'MEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWEATPANTS', 'KIDS', 'TROUSERS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('JEANS', 'DENIM', 'بنطال جينز', 'Jeans', 13, ARRAY['جينز', 'جنز', 'دنيم', 'jeans', 'denim', 'skinny', 'mom jeans']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JEANS', 'WOMEN', 'JEANS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JEANS', 'MEN', 'JEANS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JEANS', 'KIDS', 'JEANS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SKIRT', 'SKIRTS', 'تنورة', 'Skirt', 14, ARRAY['تنورة', 'تنوره', 'تنانير', 'جيبة', 'skirt', 'mini skirt', 'maxi skirt']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SKIRT', 'WOMEN', 'SKIRTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SKIRT', 'KIDS', 'SKIRTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SHORTS', 'SHORTS_WEAR', 'شورت', 'Shorts', 15, ARRAY['شورت', 'شورتات', 'برمودا', 'shorts', 'bermuda']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHORTS', 'WOMEN', 'SHORTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHORTS', 'MEN', 'SHORTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SHORTS', 'KIDS', 'SHORTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('JACKET', 'JACKETS', 'جاكيت', 'Jacket', 16, ARRAY['جاكيت', 'جاكيتات', 'جكيت', 'جكيتات', 'jacket', 'bomber', 'بومبر', 'puffer', 'بافر', 'windbreaker', 'denim jacket', 'leather jacket', 'جاكيت جلد']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JACKET', 'WOMEN', 'JACKETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JACKET', 'MEN', 'JACKETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JACKET', 'KIDS', 'JACKETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('GILET', 'JACKETS', 'صدرية / جيليه', 'Gilet / vest', 17, ARRAY['صدرية', 'جيليه', 'سديري', 'gilet', 'vest', 'puffer vest']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GILET', 'WOMEN', 'JACKETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GILET', 'MEN', 'JACKETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GILET', 'KIDS', 'JACKETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('COAT', 'COATS', 'معطف', 'Coat', 18, ARRAY['معطف', 'معاطف', 'بالطو', 'كوت', 'coat', 'trench', 'ترنش', 'overcoat', 'parka']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('COAT', 'WOMEN', 'COATS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('COAT', 'MEN', 'COATS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('COAT', 'KIDS', 'COATS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BLAZER', 'BLAZERS', 'بليزر', 'Blazer', 19, ARRAY['بليزر', 'بليزرات', 'جاكيت رسمي', 'blazer', 'sport coat']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BLAZER', 'WOMEN', 'BLAZERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BLAZER', 'MEN', 'BLAZERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BLAZER', 'KIDS', 'JACKETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('DRESS', 'DRESSES', 'فستان', 'Dress', 20, ARRAY['فستان', 'فساتين', 'فستان سهرة', 'dress', 'maxi', 'midi', 'mini dress', 'evening dress', 'سهرة']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('DRESS', 'WOMEN', 'DRESSES_WOMEN');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('DRESS', 'KIDS', 'GIRLS_DRESSES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('JUMPSUIT', 'JUMPSUITS', 'جمبسوت', 'Jumpsuit', 21, ARRAY['جمبسوت', 'جمب سوت', 'jumpsuit', 'boilersuit']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JUMPSUIT', 'WOMEN', 'JUMPSUITS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JUMPSUIT', 'KIDS', 'JUMPSUITS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('PLAYSUIT', 'JUMPSUITS', 'جمبسوت قصير', 'Playsuit', 22, ARRAY['جمبسوت قصير', 'playsuit', 'romper']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PLAYSUIT', 'WOMEN', 'JUMPSUITS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PLAYSUIT', 'KIDS', 'JUMPSUITS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('DUNGAREES', 'JUMPSUITS', 'سالوبيت / أوفرول', 'Dungarees / overalls', 23, ARRAY['سالوبيت', 'اوفرول', 'أوفرول', 'dungarees', 'overalls']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('DUNGAREES', 'WOMEN', 'JUMPSUITS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('DUNGAREES', 'MEN', 'TROUSERS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('DUNGAREES', 'KIDS', 'DUNGAREES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('MATCHING_SET', 'SETS', 'طقم', 'Matching set', 24, ARRAY['طقم', 'أطقم', 'اطقم', 'طقم قطعتين', 'set', 'co-ord', 'two piece', 'outfit']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('MATCHING_SET', 'WOMEN', 'TWO_PIECE_SETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('MATCHING_SET', 'MEN', 'TWO_PIECE_SETS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('MATCHING_SET', 'KIDS', 'MULTI_PIECE_SETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TRACKSUIT', 'SETS', 'بدلة رياضية', 'Tracksuit', 25, ARRAY['بدلة رياضية', 'ترينج', 'طقم رياضي', 'tracksuit', 'sports set', 'activewear']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TRACKSUIT', 'WOMEN', 'SPORTSWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TRACKSUIT', 'MEN', 'SPORTSWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TRACKSUIT', 'KIDS', 'SPORTSWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SUIT', 'SUITS', 'بدلة رسمية', 'Suit', 26, ARRAY['بدلة', 'بدلات', 'طقم رسمي', 'suit', 'tuxedo']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUIT', 'WOMEN', 'FORMAL_SUITS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUIT', 'MEN', 'FORMAL_SUITS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUIT', 'KIDS', 'FORMAL_SUITS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('ABAYA', 'ABAYAS', 'عباية', 'Abaya', 27, ARRAY['عباية', 'عبايه', 'عبايات', 'abaya']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('ABAYA', 'WOMEN', 'ABAYAS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('JALABIYA_KAFTAN', 'JALABIYAS', 'جلابية / قفطان', 'Jalabiya / kaftan', 28, ARRAY['جلابية', 'جلابيه', 'قفطان', 'كفتان', 'jalabiya', 'kaftan', 'caftan']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JALABIYA_KAFTAN', 'WOMEN', 'JALABIYAS_KAFTANS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JALABIYA_KAFTAN', 'KIDS', 'OCCASION_WEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('THOBE', 'THOBES', 'ثوب', 'Thobe', 29, ARRAY['ثوب', 'ثوب مطرز', 'ثوب فلاحي', 'تطريز', 'دشداشة', 'thobe', 'thawb', 'embroidered dress']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('THOBE', 'WOMEN', 'JALABIYAS_KAFTANS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('THOBE', 'KIDS', 'OCCASION_WEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('PRAYER_DRESS', 'PRAYER_WEAR', 'إسدال صلاة', 'Prayer dress', 30, ARRAY['اسدال', 'إسدال', 'ملابس صلاة', 'prayer dress', 'prayer outfit']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PRAYER_DRESS', 'WOMEN', 'MODEST_WEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PRAYER_DRESS', 'KIDS', 'GIRLS_DRESSES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BABY_BODYSUIT', 'BABY_CLOTHING', 'بودي أطفال', 'Baby bodysuit', 31, ARRAY['بودي', 'بادي', 'onesie', 'bodysuit', 'baby body']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BABY_BODYSUIT', 'KIDS', 'BABY_BODYSUITS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BABY_ROMPER', 'BABY_CLOTHING', 'أفرول رضّع', 'Baby romper / sleepsuit', 32, ARRAY['افرول', 'أفرول', 'سليب سوت', 'romper', 'sleepsuit', 'babygrow']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BABY_ROMPER', 'KIDS', 'NEWBORN');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BABY_SET', 'BABY_CLOTHING', 'طقم مواليد', 'Newborn set', 33, ARRAY['طقم مواليد', 'طقم ولادة', 'newborn set', 'baby set', 'layette']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BABY_SET', 'KIDS', 'NEWBORN');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SWIMSUIT', 'SWIM_BEACH', 'مايوه قطعة واحدة', 'Swimsuit', 34, ARRAY['مايوه', 'مايو', 'ملابس سباحة', 'swimsuit', 'one-piece swimsuit', 'bathing suit']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWIMSUIT', 'WOMEN', 'SWIMWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWIMSUIT', 'KIDS', 'SWIMWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BIKINI', 'SWIM_BEACH', 'بكيني', 'Bikini', 35, ARRAY['بكيني', 'bikini']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BIKINI', 'WOMEN', 'SWIMWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BURKINI', 'SWIM_BEACH', 'مايوه شرعي / بوركيني', 'Burkini', 36, ARRAY['بوركيني', 'مايوه شرعي', 'burkini', 'modest swimwear']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BURKINI', 'WOMEN', 'SWIMWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BURKINI', 'KIDS', 'SWIMWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SWIM_SHORTS', 'SWIM_BEACH', 'شورت سباحة', 'Swim shorts', 37, ARRAY['شورت سباحة', 'مايوه رجالي', 'swim shorts', 'swim trunks', 'board shorts']::TEXT[], ARRAY['BOYS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWIM_SHORTS', 'MEN', 'SWIMWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SWIM_SHORTS', 'KIDS', 'SWIMWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('COVER_UP', 'SWIM_BEACH', 'كاش مايوه', 'Beach cover-up', 38, ARRAY['كاش مايوه', 'ملابس شاطئ', 'cover-up', 'beach dress', 'kimono']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('COVER_UP', 'WOMEN', 'SWIMWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('PYJAMA_SET', 'SLEEPWEAR', 'بيجامة', 'Pyjama set', 39, ARRAY['بيجامة', 'بيجاما', 'بجامة', 'pyjamas', 'pajamas', 'pyjama', 'pj']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PYJAMA_SET', 'WOMEN', 'SLEEPWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PYJAMA_SET', 'MEN', 'SLEEPWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('PYJAMA_SET', 'KIDS', 'SLEEPWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('NIGHTGOWN', 'SLEEPWEAR', 'قميص نوم', 'Nightgown', 40, ARRAY['قميص نوم', 'nightgown', 'nightdress', 'nightie']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('NIGHTGOWN', 'WOMEN', 'SLEEPWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('NIGHTGOWN', 'KIDS', 'SLEEPWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('ROBE', 'SLEEPWEAR', 'روب', 'Robe', 41, ARRAY['روب', 'برنس', 'robe', 'bathrobe', 'dressing gown']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('ROBE', 'WOMEN', 'SLEEPWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('ROBE', 'MEN', 'SLEEPWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('ROBE', 'KIDS', 'SLEEPWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('LOUNGE_SET', 'LOUNGEWEAR', 'طقم منزلي', 'Lounge set', 42, ARRAY['طقم منزلي', 'ملابس بيت', 'lounge set', 'loungewear', 'homewear']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LOUNGE_SET', 'WOMEN', 'LOUNGEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LOUNGE_SET', 'MEN', 'LOUNGEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LOUNGE_SET', 'KIDS', 'LOUNGEWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BRIEFS', 'INNERWEAR', 'سروال داخلي', 'Briefs / knickers', 43, ARRAY['كلسون', 'سروال داخلي', 'اندروير', 'briefs', 'knickers', 'panties', 'underwear']::TEXT[], ARRAY['GIRLS', 'BOYS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRIEFS', 'WOMEN', 'UNDERWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRIEFS', 'MEN', 'UNDERWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRIEFS', 'KIDS', 'UNDERWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BOXERS', 'INNERWEAR', 'بوكسر', 'Boxers', 44, ARRAY['بوكسر', 'boxers', 'boxer briefs', 'trunks']::TEXT[], ARRAY['BOYS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BOXERS', 'MEN', 'UNDERWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BOXERS', 'KIDS', 'UNDERWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('UNDERSHIRT', 'INNERWEAR', 'فانيلة داخلية', 'Undershirt / vest', 45, ARRAY['فانيلة', 'فانيله', 'شيال', 'undershirt', 'vest top']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('UNDERSHIRT', 'MEN', 'UNDERWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('UNDERSHIRT', 'KIDS', 'UNDERWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BRA', 'LINGERIE', 'حمالة صدر', 'Bra', 46, ARRAY['حمالة صدر', 'ستيان', 'سوتيان', 'bra', 'bralette', 'sports bra']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRA', 'WOMEN', 'LINGERIE');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('LINGERIE_SET', 'LINGERIE', 'طقم لانجري', 'Lingerie set', 47, ARRAY['لانجري', 'طقم داخلي', 'lingerie', 'lingerie set']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('LINGERIE_SET', 'WOMEN', 'LINGERIE');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SLIP', 'LINGERIE', 'قميص داخلي', 'Slip', 48, ARRAY['قميص داخلي', 'شلحة', 'slip', 'chemise']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SLIP', 'WOMEN', 'LINGERIE');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SOCKS', 'SOCKS_TIGHTS', 'جوارب', 'Socks', 49, ARRAY['جوارب', 'جرابات', 'كلسات', 'socks']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SOCKS', 'WOMEN', 'SOCKS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SOCKS', 'MEN', 'SOCKS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SOCKS', 'KIDS', 'SOCKS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TIGHTS', 'SOCKS_TIGHTS', 'كولون', 'Tights', 50, ARRAY['كولون', 'كلون', 'tights', 'pantyhose', 'stockings']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TIGHTS', 'WOMEN', 'SOCKS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TIGHTS', 'KIDS', 'SOCKS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SNEAKER', 'SNEAKERS', 'حذاء رياضي', 'Sneakers', 51, ARRAY['حذاء رياضي', 'بوط رياضي', 'سنيكرز', 'كوتشي', 'sneakers', 'trainers', 'running shoes']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SNEAKER', 'WOMEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SNEAKER', 'MEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SNEAKER', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BOOT', 'BOOTS', 'بوت / جزمة', 'Boots', 52, ARRAY['بوت', 'جزمة', 'بوت كاحل', 'boots', 'ankle boots', 'chelsea']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BOOT', 'WOMEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BOOT', 'MEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BOOT', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HEEL', 'HEELS_FLATS', 'حذاء كعب', 'Heels', 53, ARRAY['كعب', 'كعب عالي', 'heels', 'pumps', 'stilettos']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HEEL', 'WOMEN', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('FLAT_SHOE', 'HEELS_FLATS', 'حذاء مسطح', 'Flats', 54, ARRAY['حذاء مسطح', 'باليرينا', 'لوفر', 'flats', 'ballet flats', 'loafers', 'ballerina']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('FLAT_SHOE', 'WOMEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('FLAT_SHOE', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('FORMAL_SHOE', 'FORMAL_SHOES', 'حذاء رسمي', 'Formal shoes', 55, ARRAY['حذاء رسمي', 'كلاسيك', 'oxford', 'formal shoes', 'dress shoes', 'derby']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('FORMAL_SHOE', 'MEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('FORMAL_SHOE', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SANDAL', 'SANDALS_SLIPPERS', 'صندل', 'Sandals', 56, ARRAY['صندل', 'صنادل', 'sandals', 'slides']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SANDAL', 'WOMEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SANDAL', 'MEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SANDAL', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SLIPPER', 'SANDALS_SLIPPERS', 'شبشب / مشاية', 'Slippers / flip-flops', 57, ARRAY['شبشب', 'شحاطة', 'مشاية', 'slippers', 'flip flops', 'flip-flops']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SLIPPER', 'WOMEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SLIPPER', 'MEN', 'SHOES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SLIPPER', 'KIDS', 'SHOES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HANDBAG', 'BAGS', 'حقيبة يد', 'Handbag', 58, ARRAY['شنطة', 'حقيبة يد', 'شنطة يد', 'شنطة كتف', 'handbag', 'shoulder bag', 'crossbody', 'كروس', 'tote', 'توت']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HANDBAG', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HANDBAG', 'KIDS', 'BAGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BACKPACK', 'BAGS', 'حقيبة ظهر', 'Backpack', 59, ARRAY['حقيبة ظهر', 'شنطة ظهر', 'شنطة مدرسة', 'backpack', 'rucksack', 'school bag']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BACKPACK', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BACKPACK', 'MEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BACKPACK', 'KIDS', 'BAGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('CLUTCH', 'BAGS', 'حقيبة سهرة', 'Clutch', 60, ARRAY['كلتش', 'حقيبة سهرة', 'clutch', 'evening bag']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CLUTCH', 'WOMEN', 'BAGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TRAVEL_BAG', 'BAGS', 'حقيبة سفر', 'Travel bag', 61, ARRAY['حقيبة سفر', 'شنطة سفر', 'travel bag', 'duffel', 'suitcase']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TRAVEL_BAG', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TRAVEL_BAG', 'MEN', 'BAGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('WAIST_BAG', 'BAGS', 'حقيبة خصر', 'Waist bag', 62, ARRAY['حقيبة خصر', 'شنطة خصر', 'waist bag', 'belt bag', 'fanny pack', 'bum bag']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WAIST_BAG', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WAIST_BAG', 'MEN', 'BAGS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('WALLET', 'WALLETS', 'محفظة', 'Wallet', 63, ARRAY['محفظة', 'جزدان', 'wallet', 'purse']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WALLET', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WALLET', 'MEN', 'WALLETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('CARD_HOLDER', 'WALLETS', 'حافظة بطاقات', 'Card holder', 64, ARRAY['حافظة بطاقات', 'card holder', 'cardholder']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CARD_HOLDER', 'WOMEN', 'BAGS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('CARD_HOLDER', 'MEN', 'WALLETS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('NECKLACE', 'JEWELLERY', 'قلادة', 'Necklace', 65, ARRAY['قلادة', 'سلسال', 'عقد', 'necklace', 'chain', 'pendant']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('NECKLACE', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('NECKLACE', 'MEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('NECKLACE', 'KIDS', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BRACELET', 'JEWELLERY', 'سوار', 'Bracelet', 66, ARRAY['سوار', 'اسوارة', 'إسوارة', 'bracelet', 'bangle']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRACELET', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRACELET', 'MEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BRACELET', 'KIDS', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('RING', 'JEWELLERY', 'خاتم', 'Ring', 67, ARRAY['خاتم', 'خواتم', 'محبس', 'ring']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('RING', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('RING', 'MEN', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('EARRINGS', 'JEWELLERY', 'أقراط', 'Earrings', 68, ARRAY['حلق', 'أقراط', 'اقراط', 'earrings', 'studs', 'hoops']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('EARRINGS', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('EARRINGS', 'KIDS', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('ANKLET', 'JEWELLERY', 'خلخال', 'Anklet', 69, ARRAY['خلخال', 'anklet']::TEXT[], '{}');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('ANKLET', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('JEWELLERY_SET', 'JEWELLERY', 'طقم مجوهرات', 'Jewellery set', 70, ARRAY['طقم مجوهرات', 'طقم اكسسوار', 'jewellery set', 'jewelry set']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JEWELLERY_SET', 'WOMEN', 'JEWELLERY');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('JEWELLERY_SET', 'KIDS', 'JEWELLERY');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('WATCH', 'WATCHES', 'ساعة', 'Watch', 71, ARRAY['ساعة', 'ساعه', 'ساعات', 'watch', 'smartwatch']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WATCH', 'WOMEN', 'WATCHES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WATCH', 'MEN', 'WATCHES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('WATCH', 'KIDS', 'WATCHES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HIJAB', 'HIJABS_SCARVES', 'حجاب', 'Hijab', 72, ARRAY['حجاب', 'شال حجاب', 'طرحة', 'لفة', 'hijab', 'headscarf']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HIJAB', 'WOMEN', 'HIJABS_SHAWLS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HIJAB', 'KIDS', 'ACCESSORIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SCARF_SHAWL', 'HIJABS_SCARVES', 'شال / وشاح', 'Scarf / shawl', 73, ARRAY['شال', 'وشاح', 'سكارف', 'scarf', 'shawl', 'pashmina']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SCARF_SHAWL', 'WOMEN', 'HIJABS_SHAWLS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SCARF_SHAWL', 'MEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SCARF_SHAWL', 'KIDS', 'ACCESSORIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('KEFFIYEH', 'HIJABS_SCARVES', 'كوفية', 'Keffiyeh', 74, ARRAY['كوفية', 'حطة', 'شماغ', 'keffiyeh', 'kufiya', 'shemagh']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('KEFFIYEH', 'WOMEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('KEFFIYEH', 'MEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('KEFFIYEH', 'KIDS', 'ACCESSORIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HAT_CAP', 'HATS_CAPS', 'قبعة / طاقية', 'Hat / cap', 75, ARRAY['قبعة', 'طاقية', 'كاب', 'برنيطة', 'hat', 'cap', 'beanie', 'bucket hat']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HAT_CAP', 'WOMEN', 'HATS_CAPS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HAT_CAP', 'MEN', 'HATS_CAPS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HAT_CAP', 'KIDS', 'HATS_CAPS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('SUNGLASSES', 'EYEWEAR', 'نظارة شمسية', 'Sunglasses', 76, ARRAY['نظارة شمسية', 'نظارات شمسية', 'نظارة', 'sunglasses', 'shades']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUNGLASSES', 'WOMEN', 'EYEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUNGLASSES', 'MEN', 'EYEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('SUNGLASSES', 'KIDS', 'EYEWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('OPTICAL_FRAME', 'EYEWEAR', 'إطار نظارة طبية', 'Optical frame', 77, ARRAY['نظارة طبية', 'اطار نظارة', 'optical frame', 'glasses frame', 'eyeglasses']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('OPTICAL_FRAME', 'WOMEN', 'EYEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('OPTICAL_FRAME', 'MEN', 'EYEWEAR');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('OPTICAL_FRAME', 'KIDS', 'EYEWEAR');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('BELT', 'BELTS', 'حزام', 'Belt', 78, ARRAY['حزام', 'قشاط', 'belt']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BELT', 'WOMEN', 'BELTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BELT', 'MEN', 'BELTS');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('BELT', 'KIDS', 'BELTS');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('HAIR_ACCESSORY', 'HAIR_ACCESSORIES', 'إكسسوار شعر', 'Hair accessory', 79, ARRAY['بكلة', 'طوق', 'توكة', 'ربطة شعر', 'hair clip', 'headband', 'scrunchie', 'hair tie']::TEXT[], ARRAY['GIRLS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HAIR_ACCESSORY', 'WOMEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('HAIR_ACCESSORY', 'KIDS', 'HAIR_ACCESSORIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('GLOVES', 'OTHER_ACCESSORIES', 'قفازات', 'Gloves', 80, ARRAY['قفازات', 'كفوف', 'gloves', 'mittens']::TEXT[], ARRAY['GIRLS', 'BOYS', 'UNISEX']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GLOVES', 'WOMEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GLOVES', 'MEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('GLOVES', 'KIDS', 'ACCESSORIES');
INSERT INTO "product_types" ("code", "categoryCode", "nameAr", "nameEn", "sortOrder", "aliases", "kidsGenders") VALUES ('TIE', 'OTHER_ACCESSORIES', 'ربطة عنق', 'Tie', 81, ARRAY['ربطة عنق', 'كرافتة', 'بابيون', 'tie', 'bow tie', 'necktie']::TEXT[], ARRAY['BOYS']::"KidsGender"[]);
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TIE', 'MEN', 'ACCESSORIES');
INSERT INTO "product_type_audiences" ("typeCode", "audience", "legacyCategoryCode") VALUES ('TIE', 'KIDS', 'ACCESSORIES');
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('JACKETS', 'JACKET', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('COATS', 'COAT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('BLAZERS', 'BLAZER', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('DRESSES_WOMEN', 'DRESS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('GIRLS_DRESSES', 'DRESS', 'GIRLS');
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('TSHIRTS', 'TSHIRT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('SHIRTS', 'SHIRT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('TOPS', 'TOP', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('BLOUSES_MEN', 'TOP', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('TROUSERS', 'TROUSERS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('FORMAL_TROUSERS', 'TROUSERS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('JEANS', 'JEANS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('SKIRTS', 'SKIRT', 'GIRLS');
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('SHORTS', 'SHORTS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('CARDIGANS', 'CARDIGAN', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('HOODIES', 'HOODIE', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('SWEATSHIRTS', 'SWEATSHIRT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('KNITWEAR', 'SWEATER', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('FORMAL_SUITS', 'SUIT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('ABAYAS', 'ABAYA', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('JALABIYAS_KAFTANS', 'JALABIYA_KAFTAN', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('WATCHES', 'WATCH', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('BELTS', 'BELT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('HATS_CAPS', 'HAT_CAP', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('SOCKS', 'SOCKS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('WALLETS', 'WALLET', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('LEGGINGS', 'LEGGINGS', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('DUNGAREES', 'DUNGAREES', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('BABY_BODYSUITS', 'BABY_BODYSUIT', NULL);
INSERT INTO "legacy_category_types" ("legacyCategoryCode", "typeCode", "kidsGender") VALUES ('HAIR_ACCESSORIES', 'HAIR_ACCESSORY', 'GIRLS');
INSERT INTO "kids_genders" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('GIRLS', 'بنات', 'Girls', 1);
INSERT INTO "kids_genders" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('BOYS', 'أولاد', 'Boys', 2);
INSERT INTO "kids_genders" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('UNISEX', 'مشترك (للجنسين)', 'Unisex', 3);
INSERT INTO "kids_age_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('NEWBORN', 'حديثو الولادة (0–3 أشهر)', 'Newborn (0–3 months)', 1);
INSERT INTO "kids_age_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('BABY', 'رضّع (3–24 شهرًا)', 'Baby (3–24 months)', 2);
INSERT INTO "kids_age_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('TODDLER', 'أطفال صغار (2–4 سنوات)', 'Toddler (2–4 years)', 3);
INSERT INTO "kids_age_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('CHILDREN', 'أطفال (4–12 سنة)', 'Children (4–12 years)', 4);
INSERT INTO "kids_age_groups" ("code", "nameAr", "nameEn", "sortOrder") VALUES ('TEENS', 'يافعون (12–14 سنة)', 'Teens (12–14 years)', 5);

-- Kids age groups over the existing age sizes (no new size).
ALTER TABLE "taxonomy_sizes" ADD COLUMN "ageGroup" "KidsAgeGroup";
UPDATE "taxonomy_sizes" SET "ageGroup" = 'NEWBORN' WHERE "code" IN ('AGE_0_3M');
UPDATE "taxonomy_sizes" SET "ageGroup" = 'BABY' WHERE "code" IN ('AGE_3_6M', 'AGE_6_9M', 'AGE_9_12M', 'AGE_12_18M', 'AGE_18_24M');
UPDATE "taxonomy_sizes" SET "ageGroup" = 'TODDLER' WHERE "code" IN ('AGE_2_3Y', 'AGE_3_4Y');
UPDATE "taxonomy_sizes" SET "ageGroup" = 'CHILDREN' WHERE "code" IN ('AGE_4_5Y', 'AGE_5_6Y', 'AGE_6_7Y', 'AGE_7_8Y', 'AGE_8_9Y', 'AGE_9_10Y', 'AGE_10_11Y', 'AGE_11_12Y');
UPDATE "taxonomy_sizes" SET "ageGroup" = 'TEENS' WHERE "code" IN ('AGE_12_13Y', 'AGE_13_14Y');

-- The product's type and (kids) gender. Null: a product saved before
-- Phase 2 - read through legacy_category_types.
ALTER TABLE "vendor_offers" ADD COLUMN "productTypeCode" TEXT REFERENCES "product_types"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vendor_offers" ADD COLUMN "kidsGender" "KidsGender";
CREATE INDEX "vendor_offers_productTypeCode_idx" ON "vendor_offers"("productTypeCode");

-- The data's own rules, checked once here (the migration fails otherwise):
DO $$
DECLARE n INTEGER;
BEGIN
  -- one code space for groups, categories and types (a filter takes any level)
  SELECT COUNT(*) INTO n FROM (
    SELECT "code" FROM "product_groups" UNION ALL
    SELECT "code" FROM "product_categories" UNION ALL
    SELECT "code" FROM "product_types"
  ) x GROUP BY "code" HAVING COUNT(*) > 1;
  IF n IS NOT NULL THEN RAISE EXCEPTION 'TAXONOMY_CODE_REUSED'; END IF;
  -- every (type, audience) is stored under a legacy category of that audience
  SELECT COUNT(*) INTO n FROM "product_type_audiences" a
    WHERE NOT EXISTS (SELECT 1 FROM "taxonomy_category_audiences" c
      WHERE c."categoryCode" = a."legacyCategoryCode" AND c."audience" = a."audience");
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_LEGACY_AUDIENCE_MISMATCH: %', n; END IF;
  -- every type is sold for at least one audience; a kids type names its genders
  SELECT COUNT(*) INTO n FROM "product_types" t
    WHERE NOT EXISTS (SELECT 1 FROM "product_type_audiences" a WHERE a."typeCode" = t."code");
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_TYPE_WITHOUT_AUDIENCE: %', n; END IF;
  SELECT COUNT(*) INTO n FROM "product_type_audiences" a JOIN "product_types" t ON t."code" = a."typeCode"
    WHERE a."audience" = 'KIDS' AND cardinality(t."kidsGenders") = 0;
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_KIDS_TYPE_WITHOUT_GENDER: %', n; END IF;
  -- every age size has its age group
  SELECT COUNT(*) INTO n FROM "taxonomy_sizes" WHERE "group" = 'KIDS_AGE' AND "ageGroup" IS NULL;
  IF n > 0 THEN RAISE EXCEPTION 'TAXONOMY_AGE_SIZE_WITHOUT_GROUP: %', n; END IF;
END $$;
