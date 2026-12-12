-- Lab v2 Phase 4 (A.10): «تم ربط منتجك تلقائيًا» is about the store's OFFER,
-- not one branch - a store-wide notice (sent to the store's OWNERS only, like
-- VENDOR_SUSPENDED / VENDOR_REACTIVATED). The relay's STORE_WIDE_TYPES list
-- and this CHECK name the same types.
BEGIN;
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_store_branch_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_store_branch_check"
  CHECK ("audience" <> 'STORE' OR "branchId" IS NOT NULL
         OR "type" IN ('VENDOR_SUSPENDED', 'VENDOR_REACTIVATED', 'IDENTITY_AUTO_LINKED'));
COMMIT;
