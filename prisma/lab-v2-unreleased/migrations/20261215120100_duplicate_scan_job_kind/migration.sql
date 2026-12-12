-- VIA Phase 6.6 - the post-publish duplicate scan runs on the existing
-- durable identity job table (claim, lease, backoff, DEAD, admin retry)
-- as a third kind. A new enum value must be committed before it is used,
-- so it is its own migration (the table changes follow in the next one).
-- Additive only.

ALTER TYPE "IdentityRecheckKind" ADD VALUE 'DUPLICATE_SCAN';
