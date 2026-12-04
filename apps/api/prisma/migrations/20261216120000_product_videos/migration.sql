-- «فيديوهات المنتج والريل الإعلاني الموحّد» (2026-12-03): ONE system for
-- product videos and reels. A product video IS a reel row (reels.kind =
-- PRODUCT): its file is uploaded once, checked by the same MP4 / H.264 /
-- portrait / <= 30 s / <= 25 MB rule as a store reel, and streamed by the same
-- code. Once the product is published / its edit applied, the video is
-- attached to ONE product of the same store (product_videos), to one of that
-- product's colours or to none (shared by every colour), at a place in that
-- gallery (0..4). At most one product video per product is its «الريل
-- الإعلاني الأساسي» (isPrimary): only that one is a public reel (discovery,
-- store page, saves, reactions); the others are gallery videos only. A store
-- reel (kind STORE = every existing reel) is unchanged; its products stay in
-- reel_products.
--
-- ADDITIVE: one enum, one column (existing rows: STORE), one table, indexes,
-- trigger functions. No existing row rewritten.

CREATE TYPE "ReelKind" AS ENUM ('STORE', 'PRODUCT');
ALTER TABLE "reels" ADD COLUMN "kind" "ReelKind" NOT NULL DEFAULT 'STORE';

-- one file = one reel row: a video file is never shared by two rows
CREATE UNIQUE INDEX "reels_vendorId_videoFile_key" ON "reels"("vendorId", "videoFile");

CREATE TABLE "product_videos" (
    "reelId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorOfferId" TEXT NOT NULL,
    "offerColorId" TEXT,
    "sortOrder" INTEGER NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_videos_pkey" PRIMARY KEY ("reelId")
);
ALTER TABLE "product_videos" ADD CONSTRAINT "product_videos_sort_check"
  CHECK ("sortOrder" BETWEEN 0 AND 4);
CREATE UNIQUE INDEX "product_videos_vendorId_reelId_key" ON "product_videos"("vendorId", "reelId");
CREATE INDEX "product_videos_vendorOfferId_idx" ON "product_videos"("vendorOfferId");
CREATE INDEX "product_videos_offerColorId_idx" ON "product_videos"("offerColorId");
-- one primary reel per product
CREATE UNIQUE INDEX "product_videos_one_primary" ON "product_videos"("vendorOfferId") WHERE "isPrimary";

-- the reel and the product of the SAME store
ALTER TABLE "product_videos" ADD CONSTRAINT "product_videos_vendorId_reelId_fkey"
  FOREIGN KEY ("vendorId", "reelId") REFERENCES "reels"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "product_videos" ADD CONSTRAINT "product_videos_vendorId_vendorOfferId_fkey"
  FOREIGN KEY ("vendorId", "vendorOfferId") REFERENCES "vendor_offers"("vendorId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "product_videos" ADD CONSTRAINT "product_videos_offerColorId_fkey"
  FOREIGN KEY ("offerColorId") REFERENCES "offer_colors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- a row: a PRODUCT reel, a colour of THAT product; never moved to another product
CREATE FUNCTION "product_videos_check_row"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "reels" r WHERE r."id" = NEW."reelId" AND r."kind" = 'PRODUCT') THEN
    RAISE EXCEPTION 'PRODUCT_VIDEO_NOT_PRODUCT_REEL: only a product video is attached to a product'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."offerColorId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "offer_colors" c WHERE c."id" = NEW."offerColorId" AND c."vendorOfferId" = NEW."vendorOfferId"
  ) THEN
    RAISE EXCEPTION 'PRODUCT_VIDEO_COLOR: the colour belongs to another product'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW."vendorOfferId" IS DISTINCT FROM OLD."vendorOfferId"
                           OR NEW."reelId" IS DISTINCT FROM OLD."reelId") THEN
    RAISE EXCEPTION 'PRODUCT_VIDEO_FIXED: a product video stays with its product'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "product_videos_check_row"
  BEFORE INSERT OR UPDATE ON "product_videos"
  FOR EACH ROW EXECUTE FUNCTION "product_videos_check_row"();

-- a store reel's products only: a product video is never linked to other products
CREATE FUNCTION "reel_products_store_reels_only"() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "reels" r WHERE r."id" = NEW."reelId" AND r."kind" = 'PRODUCT') THEN
    RAISE EXCEPTION 'REEL_PRODUCT_VIDEO_LINKS: a product video is not linked to other products'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "reel_products_store_reels_only"
  BEFORE INSERT OR UPDATE ON "reel_products"
  FOR EACH ROW EXECUTE FUNCTION "reel_products_store_reels_only"();

-- a reel's kind never changes
CREATE FUNCTION "reels_kind_fixed"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'REEL_KIND_FIXED: a reel''s kind never changes'
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "reels_kind_fixed"
  BEFORE UPDATE OF "kind" ON "reels"
  FOR EACH ROW WHEN (NEW."kind" IS DISTINCT FROM OLD."kind")
  EXECUTE FUNCTION "reels_kind_fixed"();

-- checked at commit (a reorder or a swap inside one transaction may pass
-- through other states):
--  * at most 5 live videos per colour of a product (and 5 shared);
--  * the primary reel is a visible video: PUBLISHED, not deleted - hiding or
--    deleting it must clear it in the same transaction (never a broken
--    public reel).
CREATE FUNCTION "product_videos_assert"(p_offer TEXT) RETURNS void AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "product_videos" pv JOIN "reels" r ON r."id" = pv."reelId"
    WHERE pv."vendorOfferId" = p_offer AND r."deletedAt" IS NULL
    GROUP BY pv."offerColorId" HAVING count(*) > 5
  ) THEN
    RAISE EXCEPTION 'PRODUCT_VIDEOS_LIMIT: at most 5 videos per colour of a product'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "product_videos" pv JOIN "reels" r ON r."id" = pv."reelId"
    WHERE pv."vendorOfferId" = p_offer AND pv."isPrimary"
      AND (r."status" <> 'PUBLISHED' OR r."deletedAt" IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'PRODUCT_PRIMARY_REEL_NOT_VISIBLE: the primary reel must be a visible video'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "product_videos_assert_row"() RETURNS trigger AS $$
BEGIN
  PERFORM "product_videos_assert"(NEW."vendorOfferId");
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "product_videos_assert"
  AFTER INSERT OR UPDATE ON "product_videos"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "product_videos_assert_row"();

CREATE FUNCTION "reels_product_video_assert"() RETURNS trigger AS $$
DECLARE
  offer_id TEXT;
BEGIN
  SELECT pv."vendorOfferId" INTO offer_id FROM "product_videos" pv WHERE pv."reelId" = NEW."id";
  IF offer_id IS NOT NULL THEN
    PERFORM "product_videos_assert"(offer_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER "reels_product_video_assert"
  AFTER UPDATE OF "status", "deletedAt" ON "reels"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "reels_product_video_assert"();
