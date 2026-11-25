-- «التوصيل v2 - تقويم التوصيل بالتواريخ» (package A). Additive only, NO data
-- change: every existing window stays a weekly window (serviceDate NULL) and
-- every branch stays weekly (deliveryDatedFrom NULL) until its owner starts the
-- date-based calendar. Orders keep their (deliveryWindowId, scheduledDate).

-- 1) A window may belong to ONE calendar date. Its dayOfWeek must stay that
--    date's weekday, so every existing rule that matches a date to a window's
--    weekday keeps holding for dated windows too.
ALTER TABLE "delivery_windows" ADD COLUMN "serviceDate" DATE;

ALTER TABLE "delivery_windows"
  ADD CONSTRAINT "delivery_windows_service_date_dow_check"
  CHECK ("serviceDate" IS NULL OR "dayOfWeek" = EXTRACT(DOW FROM "serviceDate")::int);

CREATE INDEX "delivery_windows_branchId_serviceDate_idx" ON "delivery_windows"("branchId", "serviceDate");

-- 2) Non-overlap, now in two families: weekly windows of the same weekday (as
--    before, weekly rows only), and dated windows of the same date. A dated
--    window never blocks the weekly template or the other way round (the
--    application checks a dated window against a weekly slot that is still
--    live on that date because it holds a booking).
ALTER TABLE "delivery_windows" DROP CONSTRAINT "delivery_windows_no_overlap";
ALTER TABLE "delivery_windows" ADD CONSTRAINT "delivery_windows_no_overlap"
  EXCLUDE USING gist (
    "branchId" WITH =,
    "dayOfWeek" WITH =,
    int4range("startMinute", "endMinute") WITH &&
  ) WHERE ("pausedAt" IS NULL AND "serviceDate" IS NULL);

ALTER TABLE "delivery_windows" ADD CONSTRAINT "delivery_windows_dated_no_overlap"
  EXCLUDE USING gist (
    "branchId" WITH =,
    "serviceDate" WITH =,
    int4range("startMinute", "endMinute") WITH &&
  ) WHERE ("pausedAt" IS NULL AND "serviceDate" IS NOT NULL);

-- 3) The branch's switch to the date-based calendar (NULL = weekly as before).
ALTER TABLE "store_branches" ADD COLUMN "deliveryDatedFrom" DATE;
