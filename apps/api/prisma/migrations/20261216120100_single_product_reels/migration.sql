-- «فيديوهات المنتج والريل الإعلاني الموحّد» - follow-up: the store reels that
-- show ONE product only (allowed before 2026-12-03; a store reel now needs 2+).
--
-- 1. A reel's kind still never changes, with ONE explicit exception: a store
--    reel showing one product may become that product's video (store ->
--    product), only inside a transaction that says so
--    (set_config('finalpro.reel_to_product', 'on', true)): this migration,
--    and the owner's «تحويله إلى فيديو للمنتج» (ReelsService).
-- 2. Every such reel that can be converted SAFELY is converted here: the
--    SAME reel row and file (no copy), its saves / reactions / reports /
--    views kept, now a video shared by every colour of its product; a
--    PUBLISHED one becomes the product's «الريل الإعلاني الأساسي», so it stays
--    public exactly as before (public = published + product published +
--    store available, both before and after); a hidden / draft one stays
--    hidden / draft in the product's videos.
--    NOT safe (left as it is - published, hidden or draft, never removed;
--    the owner's reels board shows it as «ريل قديم يحتاج ربطًا بالمنتج»):
--     - two or more PUBLISHED one-product reels of the same product (only one
--       can be its main reel - the others would stop being public);
--     - a PUBLISHED one whose product already has a main reel;
--     - more than 5 shared videos for the product.

CREATE OR REPLACE FUNCTION "reels_kind_fixed"() RETURNS trigger AS $$
BEGIN
  IF OLD."kind" = 'STORE' AND NEW."kind" = 'PRODUCT'
     AND current_setting('finalpro.reel_to_product', true) = 'on' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'REEL_KIND_FIXED: a reel''s kind never changes'
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  c RECORD;
  shared_n INTEGER;
  has_primary BOOLEAN;
  converted INTEGER := 0;
  left_n INTEGER := 0;
BEGIN
  PERFORM set_config('finalpro.reel_to_product', 'on', true);
  FOR c IN
    SELECT r."id", r."vendorId", r."status", rp."vendorOfferId",
           count(*) FILTER (WHERE r."status" = 'PUBLISHED')
             OVER (PARTITION BY rp."vendorOfferId") AS published_same_product
    FROM "reels" r
    JOIN "reel_products" rp ON rp."reelId" = r."id"
    WHERE r."kind" = 'STORE' AND r."deletedAt" IS NULL
      AND (SELECT count(*) FROM "reel_products" x WHERE x."reelId" = r."id") = 1
    ORDER BY rp."vendorOfferId", (r."status" = 'PUBLISHED') DESC, r."createdAt", r."id"
  LOOP
    SELECT count(*) INTO shared_n
    FROM "product_videos" pv JOIN "reels" v ON v."id" = pv."reelId"
    WHERE pv."vendorOfferId" = c."vendorOfferId" AND pv."offerColorId" IS NULL
      AND v."deletedAt" IS NULL;
    SELECT EXISTS (
      SELECT 1 FROM "product_videos" pv
      WHERE pv."vendorOfferId" = c."vendorOfferId" AND pv."isPrimary"
    ) INTO has_primary;
    IF shared_n >= 5
       OR (c."status" = 'PUBLISHED' AND (c.published_same_product > 1 OR has_primary)) THEN
      left_n := left_n + 1;
      CONTINUE;
    END IF;
    DELETE FROM "reel_products" WHERE "reelId" = c."id";
    UPDATE "reels" SET "kind" = 'PRODUCT' WHERE "id" = c."id";
    INSERT INTO "product_videos" ("reelId", "vendorId", "vendorOfferId", "offerColorId", "sortOrder", "isPrimary")
    VALUES (c."id", c."vendorId", c."vendorOfferId", NULL, shared_n, c."status" = 'PUBLISHED');
    converted := converted + 1;
  END LOOP;
  PERFORM set_config('finalpro.reel_to_product', 'off', true);
  RAISE NOTICE 'single-product store reels: % converted to product videos, % left for the owner', converted, left_n;
END $$;
