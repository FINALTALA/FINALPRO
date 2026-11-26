import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { lockDeliveryWindowRow } from '../delivery-windows/delivery-window-locking.util';
import { BranchOrderService } from './branch-order.service';
import {
  BOOKING_HORIZON_DAYS,
  daysFromToday,
} from '../checkout/delivery-calendar.util';
import {
  assertSlotBookable,
  loadSlotStates,
} from '../delivery-windows/window-status';

// Same tiny date-only helper CheckoutService keeps its own copy of.
function parseDateOnly(s: string): Date {
  return new Date(`${s}T00:00:00.000Z`);
}

interface LockedOrderForReschedule {
  id: string;
  vendorId: string;
  branchId: string;
  status: string;
  fulfilmentMethod: string;
  slotMissedAt: Date | null;
  deliveryFailedAt: Date | null;
  deliveryAttemptCount: number;
  /** «التوصيل v2»: the slot being left (recorded in the reschedule history) */
  deliveryWindowId?: string | null;
  scheduledDate?: Date | null;
}

/** «التوصيل v2»: who changed the time and why (branch_order_reschedules). */
export interface RescheduleRecord {
  trigger: 'DELIVERY_FAILED' | 'SLOT_MISSED' | 'HANDOVER_MISSED';
  byRole: 'CUSTOMER' | 'OWNER' | 'BRANCH_EMPLOYEE';
  byUserId: string;
  note?: string | null;
}

/**
 * Sprint 20a (PDR-025/027, review-round requirement): reschedules an
 * EXISTING DELIVERY BranchOrder to a new (deliveryWindowId,
 * scheduledDate) - never just a bare status write. Reuses the exact
 * same lock-then-count-under-lock capacity mechanism
 * CheckoutService's own reserveDeliverySlotAlreadyLocked() uses
 * (lockDeliveryWindowRow() first, then count active
 * CheckoutReservationSlot + BranchOrder rows for that exact window/
 * date), so two customers racing for the last slot - whether one of
 * them is a fresh checkout and the other a reschedule, or both are
 * reschedules - serialize on the SAME row lock and the second always
 * sees the first's already-committed count.
 */
@Injectable()
export class BranchOrderRescheduleService {
  constructor(private readonly branchOrderService: BranchOrderService) {}

  /**
   * Assumes the caller has ALREADY locked the BranchOrder row and
   * confirmed it is eligible to reschedule (PLACED/PREPARING with
   * slotMissedAt set, or DELIVERY_FAILED with deliveryAttemptCount < 2
   * - see the two sweep-eligible entry points' own callers).
   */
  async reschedule(
    tx: Prisma.TransactionClient,
    order: LockedOrderForReschedule,
    newWindowId: string,
    newScheduledDateStr: string,
    actorId: string | null,
    correlationId: string,
    record?: RescheduleRecord,
  ): Promise<{ deliveryWindowId: string; scheduledDate: Date }> {
    if (order.fulfilmentMethod !== 'DELIVERY') {
      throw new ConflictException({
        code: 'RESCHEDULE_NOT_APPLICABLE',
        message: 'Only a DELIVERY branch order can be rescheduled',
      });
    }

    // Lock the TARGET window - same primitive checkout's own reserve()
    // uses, so a concurrent checkout reserve/confirm or another
    // reschedule on the SAME window serializes against this one.
    await lockDeliveryWindowRow(tx, newWindowId);

    // BOLA: the window must belong to the SAME vendor/branch as this
    // order - a crafted windowId from a different vendor/branch 404s
    // exactly like a nonexistent one (never confirms or denies it
    // exists to a non-eligible caller).
    const window = await tx.deliveryWindow.findUnique({
      where: { id: newWindowId },
    });
    if (
      !window ||
      window.vendorId !== order.vendorId ||
      window.branchId !== order.branchId
    ) {
      throw new NotFoundException({
        code: 'DELIVERY_WINDOW_NOT_FOUND',
        message: 'Delivery window not found for this branch',
      });
    }

    const scheduledDate = parseDateOnly(newScheduledDateStr);
    // PD-5.1: the same Palestine-time calendar as checkout.
    const now = new Date();
    const diffDays = daysFromToday(scheduledDate, now);
    if (diffDays < 0 || diffDays >= BOOKING_HORIZON_DAYS) {
      throw new ConflictException({
        code: 'INVALID_SLOT_DATE',
        message: 'The slot date must be within the next seven days',
      });
    }
    if (scheduledDate.getUTCDay() !== window.dayOfWeek) {
      throw new ConflictException({
        code: 'INVALID_SLOT_DATE',
        message: "This date does not match the window's day of week",
      });
    }

    // «نوافذ التوصيل v1»: the shared window state (window-status.ts) -
    // the same rule as the slot list, reserve and confirm, including a
    // planned branch closure, a paused window and a booking-stopped date.
    // The order being moved is excluded from the count (it does not
    // occupy the NEW slot yet).
    const [state] = await loadSlotStates(tx, {
      vendorId: order.vendorId,
      branchId: order.branchId,
      dates: [scheduledDate],
      now,
      windowIds: [newWindowId],
      excludeOrderId: order.id,
    });
    assertSlotBookable(state);

    // If rescheduling out of DELIVERY_FAILED, the status transition
    // itself (DELIVERY_FAILED->SENT) goes through BranchOrderService
    // so it re-validates under the SAME already-held lock and writes
    // the standard audit row - the window/date/clock fields below are
    // extraData merged into that SAME atomic update() call. For a
    // PLACED/PREPARING slot-missed reschedule, status does not change
    // at all - just the window/date/clock fields, via a plain update.
    const fieldData = {
      deliveryWindowId: newWindowId,
      scheduledDate,
      // The slot/failure clocks both reset - the new slot is a clean
      // start, whichever trigger brought the order here.
      slotMissedAt: null,
      deliveryFailedAt: null,
      // «التوصيل v2»: a missed hand-over is over once a new time is set
      handoverMissedAt: null,
    };
    if (order.status === 'DELIVERY_FAILED') {
      await this.branchOrderService.transition(
        tx,
        order.id,
        'SENT',
        actorId,
        correlationId,
        fieldData,
      );
    } else {
      await tx.branchOrder.update({ where: { id: order.id }, data: fieldData });
    }

    // «التوصيل v2»: the history of every time change (append-only)
    if (record) {
      await tx.branchOrderReschedule.create({
        data: {
          vendorId: order.vendorId,
          branchOrderId: order.id,
          fromWindowId: order.deliveryWindowId ?? null,
          fromDate: order.scheduledDate ?? null,
          toWindowId: newWindowId,
          toDate: scheduledDate,
          trigger: record.trigger,
          byRole: record.byRole,
          byUserId: record.byUserId,
          note: record.note ?? null,
        },
      });
    }

    return { deliveryWindowId: newWindowId, scheduledDate };
  }
}
