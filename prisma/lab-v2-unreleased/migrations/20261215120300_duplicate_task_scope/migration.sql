-- VIA Phase 6 (fix package) - cross-store duplicates.
--
-- A duplicate_review_tasks row is now one of two scopes:
--   * SAME_STORE (every existing row): two of a store's own offers - the
--     store answers it (unchanged);
--   * CROSS_STORE: a store's standalone offer and ANOTHER store's
--     standalone published offer that look like the same product - the
--     shared-identity case. Only the platform admin sees and answers it (a
--     store never learns about another store's offers from it); the
--     follow-up is the existing human shared-identity proposal flow.
-- relation: SAME_PRODUCT, or SAME_MODEL_OTHER_VARIANT (an identifier names
-- the same model while the colours / sizes differ).
--
-- Additive only: a new enum, two columns with defaults (every existing row
-- is SAME_STORE with no relation), one index for the admin's list.

CREATE TYPE "DuplicateTaskScope" AS ENUM ('SAME_STORE', 'CROSS_STORE');

ALTER TABLE "duplicate_review_tasks"
  ADD COLUMN "scope" "DuplicateTaskScope" NOT NULL DEFAULT 'SAME_STORE',
  ADD COLUMN "relation" TEXT,
  ADD CONSTRAINT "duplicate_review_tasks_relation_check"
    CHECK ("relation" IS NULL OR "relation" IN ('SAME_PRODUCT', 'SAME_MODEL_OTHER_VARIANT'));

CREATE INDEX "duplicate_review_tasks_scope_status_idx"
  ON "duplicate_review_tasks" ("scope", "status", "createdAt");
