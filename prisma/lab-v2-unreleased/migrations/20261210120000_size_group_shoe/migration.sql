-- Phase 3 (size systems), step 1 of 2: the SHOE size group.
-- PostgreSQL cannot use an enum value in the transaction that adds it, so
-- the value comes in its own migration; the sizes using it follow in
-- 20261210120100_shoe_and_eu_sizes. Additive only.
ALTER TYPE "SizeGroup" ADD VALUE IF NOT EXISTS 'SHOE';
