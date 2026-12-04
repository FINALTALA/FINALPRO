-- «الملف الشخصي، الموافقة، وإدارة إشعارات المتسوقة» (2026-12-04)
--
-- 1. The shopper's preference switches for the stores she follows (a new
--    product, a new discount) - checked when the followers are snapshotted,
--    so a change affects future notifications only.
-- 2. legal_acceptances: which VERSION of the terms of use / the privacy
--    policy an account accepted, and when. The text of the documents is not
--    stored. No back-fill: accounts that existed before have no row and are
--    asked to accept the current versions (they can browse; checkout waits).
ALTER TYPE "FavoriteAlertType" ADD VALUE 'FOLLOWED_NEW_PRODUCT';
ALTER TYPE "FavoriteAlertType" ADD VALUE 'FOLLOWED_DISCOUNT';

CREATE TYPE "LegalDocument" AS ENUM ('TERMS', 'PRIVACY');

CREATE TABLE "legal_acceptances" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "document" "LegalDocument" NOT NULL,
    "version" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "legal_acceptances_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "legal_acceptances_version_check" CHECK (char_length(btrim("version")) BETWEEN 1 AND 40)
);
CREATE UNIQUE INDEX "legal_acceptances_userId_document_version_key" ON "legal_acceptances"("userId", "document", "version");
ALTER TABLE "legal_acceptances" ADD CONSTRAINT "legal_acceptances_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
