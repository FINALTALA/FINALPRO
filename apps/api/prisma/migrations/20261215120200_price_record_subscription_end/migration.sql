-- «تاريخ الأسعار الداخلي وقواعد الخصم الصادق» - follow-up: a store's
-- subscription ends at its periodEnd, not when a lazy check later marks it
-- EXPIRED (SubscriptionGateService.refreshStatus). Only the listing boundary
-- function changes (CREATE OR REPLACE - no table, data or trigger change):
--  - "on sale" also needs the subscription in force BY TIME, exactly like
--    SubscriptionGateService.peekEffectiveStatus(): subscriptionStatus ACTIVE
--    and (no period row, or the latest period's periodEnd still ahead);
--  - when the version is not on sale because that period has ended, its
--    UNLISTED boundary is dated at the real periodEnd (never before the
--    version's latest record), not at the moment of the check.
-- No job and no row is written at the end itself: the app-side rule
-- (offers/pricing/price-records.ts isOnSale) already treats the time after
-- periodEnd as not on sale for the 30 days; this keeps the record exact once
-- the status does change. Stock is never touched.

CREATE OR REPLACE FUNCTION "price_record_listing_boundary"(p_offer_ids TEXT[]) RETURNS void AS $$
DECLARE
  now_utc TIMESTAMP(3) := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
BEGIN
  INSERT INTO "variant_price_records"
    ("id", "vendorId", "vendorOfferId", "offerVariantId", "effectivePrice", "referencePrice",
     "discountVerified", "effectiveFrom", "reason", "source", "actorId", "listed")
  SELECT gen_random_uuid()::text, s."vendorId", s."vendorOfferId", s."id", s.eff,
         CASE WHEN s.eff < s."basePrice" THEN s."basePrice" END,
         false,
         GREATEST(
           CASE WHEN NOT s.on_sale AND s.period_end <= now_utc THEN s.period_end ELSE now_utc END,
           s.last_from + interval '1 millisecond'),
         (CASE WHEN s.on_sale THEN 'RELISTED' ELSE 'UNLISTED' END)::"PriceRecordReason",
         'LISTING'::"PriceRecordSource", NULL, s.on_sale
  FROM (
    SELECT ov."id", ov."vendorId", ov."vendorOfferId", ov."basePrice",
           (CASE
              WHEN ov."discountPercent" IS NOT NULL AND ov."discountStartAt" <= now_utc
               AND ov."discountEndAt" > now_utc
                THEN round(ov."basePrice" * (1 - ov."discountPercent" / 100), 2)
              WHEN ov."salePrice" IS NOT NULL THEN round(ov."salePrice", 2)
              ELSE round(ov."basePrice", 2)
            END) AS eff,
           (o."status" = 'ACTIVE' AND v."storefrontPublished" AND v."status" = 'ACTIVE'
             AND v."subscriptionStatus" = 'ACTIVE'
             AND (sub."periodEnd" IS NULL OR sub."periodEnd" > now_utc)) AS on_sale,
           sub."periodEnd" AS period_end,
           last."listed" AS last_listed,
           last."effectiveFrom" AS last_from
    FROM "offer_variants" ov
    JOIN "vendor_offers" o ON o."id" = ov."vendorOfferId"
    JOIN "vendors" v ON v."id" = ov."vendorId"
    LEFT JOIN LATERAL (
      SELECT vs."periodEnd" FROM "vendor_subscriptions" vs
      WHERE vs."vendorId" = ov."vendorId"
      ORDER BY vs."createdAt" DESC LIMIT 1
    ) sub ON true
    JOIN LATERAL (
      SELECT r."listed", r."effectiveFrom" FROM "variant_price_records" r
      WHERE r."offerVariantId" = ov."id"
      ORDER BY r."effectiveFrom" DESC LIMIT 1
    ) last ON true
    WHERE ov."vendorOfferId" = ANY(p_offer_ids)
  ) s
  WHERE s.on_sale IS DISTINCT FROM s.last_listed;
END;
$$ LANGUAGE plpgsql;
