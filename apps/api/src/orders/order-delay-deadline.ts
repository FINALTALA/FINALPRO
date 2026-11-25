import { Prisma } from '../../generated/prisma/client';
import {
  businessDeadline,
  OPENING_SEARCH_DAYS,
} from '../common/branch-opening.util';
import { DELAY_BUSINESS_MINUTES } from './order-delay.rule';

const DAY_MS = 86_400_000;

/**
 * «وعد التجهيز» (2026-11-25): the business-hours deadline of one branch order's
 * current stage - 2 opening hours from `anchor` (creation for a new order,
 * the recorded start for one being prepared), the branch's weekly hours and
 * temporary closures applied (the clock stops while closed).
 */
export async function delayDueAtFor(
  db: Prisma.TransactionClient,
  branchId: string,
  anchor: Date,
): Promise<Date | null> {
  const until = new Date(anchor.getTime() + (OPENING_SEARCH_DAYS + 2) * DAY_MS);
  const [hours, closures] = await Promise.all([
    db.branchOperatingHours.findMany({
      where: { branchId },
      select: { dayOfWeek: true, openMinute: true, closeMinute: true },
    }),
    db.branchClosure.findMany({
      where: {
        branchId,
        endsAt: { gt: new Date(anchor.getTime() - DAY_MS) },
        startsAt: { lt: until },
      },
      select: { startsAt: true, endsAt: true },
    }),
  ]);
  return businessDeadline(hours, closures, anchor, DELAY_BUSINESS_MINUTES);
}
