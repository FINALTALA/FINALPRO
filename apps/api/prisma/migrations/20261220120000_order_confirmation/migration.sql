-- «تأكيد الطلب، عنوان التوصيل، الإشعارات، ورمز الاستلام الآمن» (2026-12-04)
--
-- 1. Two notification types: ORDER_PLACED (to the shopper - her order was
--    received) and NEW_ORDER_FOR_OWNER (to the store owner - a new order in
--    one of her branches).
-- 2. The delivery address of an order becomes a COPY taken at confirm (and
--    on a change while PLACED): until now the order pointed at the shopper's
--    live address-book row, so editing that row rewrote the address of her
--    past orders. Existing DELIVERY orders get a copy of what their address
--    row says NOW (the best record there is - an earlier edit cannot be
--    recovered). PICKUP orders never carry an address (CHECK).
-- 3. The pickup code is issued only when the order is marked ready. Codes
--    already issued to PICKUP orders that are not ready yet (PLACED, or
--    preparing on the new path without «جاهز») are withdrawn - one audit row
--    each, by the system, without the code - and a new one is issued at
--    «جاهز». Ready orders and older orders preparing on the old path (no
--    preparation start recorded, no «جاهز» step) keep theirs.

-- 1 -----------------------------------------------------------------------
ALTER TYPE "NotificationType" ADD VALUE 'ORDER_PLACED';
ALTER TYPE "NotificationType" ADD VALUE 'NEW_ORDER_FOR_OWNER';

-- 2 -----------------------------------------------------------------------
ALTER TABLE "branch_orders"
  ADD COLUMN "deliveryAddressLabel" TEXT,
  ADD COLUMN "deliveryAddressLat" DOUBLE PRECISION,
  ADD COLUMN "deliveryAddressLng" DOUBLE PRECISION,
  ADD COLUMN "deliveryAddressLandmarkNote" TEXT,
  ADD COLUMN "deliveryAddressPhone1" TEXT,
  ADD COLUMN "deliveryAddressPhone2" TEXT,
  ADD COLUMN "deliveryAddressZone" "DeliveryZoneRegion",
  ADD COLUMN "deliveryAddressCapturedAt" TIMESTAMP(3);

UPDATE "branch_orders" bo SET
  "deliveryAddressLabel" = a."label",
  "deliveryAddressLat" = a."lat",
  "deliveryAddressLng" = a."lng",
  "deliveryAddressLandmarkNote" = a."landmarkNote",
  "deliveryAddressPhone1" = a."phoneNumber1",
  "deliveryAddressPhone2" = a."phoneNumber2",
  "deliveryAddressZone" = a."zone",
  "deliveryAddressCapturedAt" = bo."createdAt"
FROM "addresses" a
WHERE a."id" = bo."addressId" AND bo."fulfilmentMethod" = 'DELIVERY';

-- a DELIVERY order with an address always has its copy; a PICKUP order none
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_delivery_address_copy_check" CHECK (
  ("fulfilmentMethod" = 'DELIVERY' AND ("addressId" IS NULL OR "deliveryAddressCapturedAt" IS NOT NULL))
  OR ("fulfilmentMethod" = 'PICKUP' AND "deliveryAddressCapturedAt" IS NULL AND "deliveryAddressLat" IS NULL
      AND "deliveryAddressLng" IS NULL AND "deliveryAddressPhone1" IS NULL AND "deliveryAddressLabel" IS NULL
      AND "deliveryAddressLandmarkNote" IS NULL AND "deliveryAddressPhone2" IS NULL AND "deliveryAddressZone" IS NULL)
);

-- 3 -----------------------------------------------------------------------
-- a DELIVERY order never has a pickup code
ALTER TABLE "branch_orders" ADD CONSTRAINT "branch_orders_pickup_code_pickup_only_check" CHECK (
  "pickupCode" IS NULL OR "fulfilmentMethod" = 'PICKUP'
);

WITH withdrawn AS (
  UPDATE "branch_orders" SET "pickupCode" = NULL
  WHERE "fulfilmentMethod" = 'PICKUP' AND "pickupCode" IS NOT NULL AND "readyAt" IS NULL
    AND ("status" = 'PLACED' OR ("status" = 'PREPARING' AND "preparationStartedAt" IS NOT NULL))
  RETURNING "id"
)
INSERT INTO "audit_logs" ("id", "actorId", "action", "entityType", "entityId", "beforeState", "afterState", "correlationId")
SELECT gen_random_uuid()::text, NULL, 'branch_order.pickup_code_deferred', 'BranchOrder', "id",
       '{"pickup_code_issued": true}'::jsonb,
       '{"pickup_code_issued": false, "reason": "issued_when_ready"}'::jsonb,
       'migration:20261220120000_order_confirmation'
FROM withdrawn;
