import { Prisma } from '../../generated/prisma/client';
import { windowStartInstant } from '../checkout/delivery-calendar.util';

/**
 * «التأخر وسبب التأخير في الطلبات» (2026-11-25): THE one definition of an
 * order that is «متأخر الآن» - the queue's badge and filter, the order's
 * details, the «تسجيل سبب التأخير» action and the once-only notification all
 * read it from here (SQL for the lists and the sweep, TypeScript for one
 * order), so they can never disagree.
 *
 * «وعد التجهيز» (2026-11-25, package A): the two timers count OPENING time
 * only (the branch's weekly hours minus temporary closures - the clock stops
 * while closed), through `delayDueAt` (order-delay-deadline.ts, refreshed by
 * the fulfilment exception sweep; written at once by start-preparation).
 *
 * An order is late now when it is not ready yet (PLACED, or PREPARING
 * without «جاهز») and either
 *   1. NOT_STARTED: still PLACED two opening hours after it was placed; or
 *   2. PREP_OVERDUE: PREPARING (from a recorded start) two opening hours after
 *      the start; or
 *   3. WINDOW_STARTED: its delivery window has started - the window's local
 *      start time on its date in Palestine (Asia/Hebron, DST-aware, the same
 *      instant checkout books against).
 *
 * Orders that were already preparing before the readiness release have no
 * preparationStartedAt: their start and their readiness are unknown, so they
 * are never late (no invented timer). Sent / delivered / picked up /
 * completed / cancelled orders are never late. Nothing here is ever shown to
 * the shopper.
 */
export const DELAY_BUSINESS_MINUTES = 120;
/** kept for older imports: the same two hours (now of opening time) */
export const PREP_OVERDUE_MINUTES = DELAY_BUSINESS_MINUTES;
export const DELAY_TIME_ZONE = 'Asia/Hebron';
export type DelayCause = 'NOT_STARTED' | 'PREP_OVERDUE' | 'WINDOW_STARTED';

/** The window's start (timestamptz) - needs `bo` (branch_orders) and `dw`
 * (delivery_windows, LEFT JOINed on bo."deliveryWindowId"). The timestamp
 * columns hold UTC without a zone; scheduledDate is a local calendar date. */
export const SQL_WINDOW_START = Prisma.sql`(CASE
    WHEN bo."scheduledDate" IS NOT NULL AND dw.id IS NOT NULL
    THEN ((bo."scheduledDate"::timestamp + make_interval(mins => dw."startMinute")) AT TIME ZONE 'Asia/Hebron')
  END)`;

/** When the order became (or will become) late - null when no rule applies
 * (ready, closed, an older order without the data, or a deadline not computed
 * yet). */
export const SQL_LATE_SINCE = Prisma.sql`(CASE
    WHEN bo.status IN ('PLACED', 'PREPARING') AND bo."readyAt" IS NULL THEN LEAST(
      CASE WHEN bo.status = 'PLACED' OR bo."preparationStartedAt" IS NOT NULL
        THEN (bo."delayDueAt" AT TIME ZONE 'UTC')
      END,
      CASE WHEN bo.status = 'PLACED' OR bo."preparationStartedAt" IS NOT NULL
        THEN ${SQL_WINDOW_START}
      END)
  END)`;

/** Late now (needs `bo` and `dw`). */
export const SQL_IS_LATE_NOW = Prisma.sql`(${SQL_LATE_SINCE} IS NOT NULL AND ${SQL_LATE_SINCE} <= now())`;

export interface DelayFacts {
  status: string;
  readyAt: Date | null;
  preparationStartedAt: Date | null;
  scheduledDate: Date | null;
  windowStartMinute: number | null;
  /** the business-hours deadline of the current stage (null = none yet) */
  delayDueAt: Date | null;
}

export interface DelayState {
  late: boolean;
  /** the moment it became late (the earliest rule that applies), or null */
  since: Date | null;
  /** the rules already reached, in a fixed order */
  causes: DelayCause[];
}

/** The window's start instant in Palestine, or null without a window. */
export function windowStart(
  scheduledDate: Date | null,
  startMinute: number | null,
): Date | null {
  if (!scheduledDate || startMinute === null) return null;
  return windowStartInstant(scheduledDate, startMinute);
}

export function delayOf(f: DelayFacts, now: Date = new Date()): DelayState {
  const none: DelayState = { late: false, since: null, causes: [] };
  if (f.status !== 'PLACED' && f.status !== 'PREPARING') return none;
  if (f.readyAt) return none;
  // an older order already preparing without a recorded start: no timer
  if (f.status === 'PREPARING' && !f.preparationStartedAt) return none;
  const thresholds: [DelayCause, Date][] = [];
  if (f.delayDueAt) {
    thresholds.push([
      f.status === 'PLACED' ? 'NOT_STARTED' : 'PREP_OVERDUE',
      f.delayDueAt,
    ]);
  }
  const start = windowStart(f.scheduledDate, f.windowStartMinute);
  if (start) thresholds.push(['WINDOW_STARTED', start]);
  const reached = thresholds.filter(([, at]) => at.getTime() <= now.getTime());
  if (reached.length === 0) return none;
  const since = new Date(Math.min(...reached.map(([, at]) => at.getTime())));
  return { late: true, since, causes: reached.map(([c]) => c) };
}
