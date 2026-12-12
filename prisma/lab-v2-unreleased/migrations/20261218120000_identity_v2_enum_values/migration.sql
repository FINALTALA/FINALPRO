-- Lab v2 (track A, schema batch 1, 2026-12-10): new values of EXISTING enums.
-- A new enum value must be committed before any statement uses it (the
-- identity_recheck_jobs shape check in the next migration names
-- MATCH_SCAN), so the values get their own migration - the same pattern as
-- 20261215120100_duplicate_scan_job_kind. Additive only; nothing uses them yet.
-- prisma migrate deploy does NOT run a script atomically (proved on a
-- disposable DB, phase1-fix/tx-experiment) and ALTER TYPE ... ADD VALUE is
-- not rolled back with a failed script: IF NOT EXISTS makes a retry safe.

-- automatic link made by the SYSTEM executor (lab-only until the gate opens)
ALTER TYPE "IdentityTrust" ADD VALUE IF NOT EXISTS 'AUTO';
-- byte-identical image FILE (sha256) - supporting evidence only (class d)
ALTER TYPE "IdentityEvidenceKind" ADD VALUE IF NOT EXISTS 'IMAGE_FILE_EQUAL';
-- catalogue match of one offer through the engine queue (publish / edit / rescan)
ALTER TYPE "IdentityRecheckKind" ADD VALUE IF NOT EXISTS 'MATCH_SCAN';
-- store: "my offer IS this catalogue product" / store objected to an auto-link
ALTER TYPE "IdentityRequestOrigin" ADD VALUE IF NOT EXISTS 'SELLER_MISSED_MATCH';
ALTER TYPE "IdentityRequestOrigin" ADD VALUE IF NOT EXISTS 'AUTO_LINK_OBJECTION';
-- issue 5: a candidate closed because another one was confirmed (with reason)
ALTER TYPE "MatchReviewStatus" ADD VALUE IF NOT EXISTS 'SUPERSEDED';
-- notifications: to the store (auto-linked) / to the platform admin (objection)
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IDENTITY_AUTO_LINKED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IDENTITY_OBJECTION_OPENED';
