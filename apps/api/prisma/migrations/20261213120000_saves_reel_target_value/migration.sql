-- «الحفظ وأحببته» (2026-11-30): a shopper may SAVE a reel (to come back to
-- it later) - a third kind of saved item in the existing `favorites` table
-- (shown to her as «المحفوظات»; products keep their PRODUCT / OFFER rows).
-- Split into its own migration, BEFORE the one that uses the value:
-- Postgres refuses a newly added enum value inside the same transaction
-- (the Sprint 19 outbox-enum precedent).
ALTER TYPE "FavoriteTargetType" ADD VALUE 'REEL';
