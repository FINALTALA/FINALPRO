import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { BranchOrderStatus, Prisma } from '../../generated/prisma/client';
import { PeriodicTask } from '../common/periodic-task.util';
import {
  logSweepTick,
  runSweepStep,
  SweepBackoff,
  sweepTransaction,
  type SweepStepResult,
} from '../common/sweep-runner.util';
import { AuditLogService } from '../audit/audit-log.service';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import { BranchOrderCancellationService } from './branch-order-cancellation.service';
import { delayOf, SQL_IS_LATE_NOW, SQL_WINDOW_START } from './order-delay.rule';
import { delayDueAtFor } from './order-delay-deadline';
import {
  PICKUP_FINAL_REMINDER_DAY,
  PICKUP_HOLD_DAYS,
  PICKUP_REMINDER_DAY,
} from './cancel-reasons';

const SWEEP_INTERVAL_MS = 60_000;
const BATCH_LIMIT = 200;
const PREP_REMINDER_LEAD_HOURS = 6;
const SLOT_MISSED_TIMEOUT_HOURS = 48;
const DELIVERY_FAILURE_TIMEOUT_HOURS = 48;

// Matches BranchOrderCancellationService's own (unexported) LockedOrder
// shape exactly - `status` typed as the real enum (not a bare string)
// so the row returned by this file's own raw queries below can be
// passed straight into finalizeTimeout() without a cast.
interface LockedOrderRow {
  id: string;
  vendorId: string;
  branchId: string;
  customerOrderId: string;
  status: BranchOrderStatus;
  fulfilmentMethod: string;
  paymentMethod: string;
  deliveryAttemptCount: number;
  deliveryFee: unknown;
  total: unknown;
  paymentTransactionId: string | null;
}

/**
 * Sprint 20a (PDR-025/027, review-round requirement): the three
 * genuinely time-based sweeps this sprint's plan calls for, following
 * the exact same lazy-but-periodic pattern FulfilmentSweepService
 * (Sprint 19) already established - a real `PeriodicTask`, not request-
 * triggered reconciliation, since none of these three have any other
 * natural trigger point (no request from anyone necessarily touches an
 * order in the window between "the slot passed" and "the customer
 * happens to reload their order list").
 *
 * 2026-11-25: every "the slot's start" below is the window's local start
 * in Palestine (SQL_WINDOW_START - Asia/Hebron, DST-aware, the same instant
 * as checkout and the order queue); it used to be the date read as UTC.
 *
 * 1. Prep reminder - 6h before a still-unprepared DELIVERY order's own
 *    slot, notifies the BRANCH (owners + this branch's employees).
 *    Dedup key: (deliveryWindowId, scheduledDate) as of the reminder,
 *    not a bare boolean - see BranchOrder.prepReminderSentForWindowId's
 *    own schema comment for why a reschedule must re-arm this.
 * 2. Slot-missed detection (PDR-025) - the first moment a DELIVERY
 *    order is still PLACED/PREPARING past its own slot's start time;
 *    sets slotMissedAt and starts the 48h clock. Notifies the
 *    CUSTOMER (their own action-needed moment: reschedule).
 * 3. Two 48h timeouts, same shape, different trigger field: a
 *    slot-missed order (PDR-025) or a first-failed-delivery order
 *    (PDR-027, deliveryAttemptCount===1) that is STILL not rescheduled
 *    48h later resolves automatically - COD cancels, ONLINE refunds -
 *    via the SAME finalizeTimeout() every other closing action
 *    funnels through (full item/stock/refund-ledger safety, never a
 *    bare status write). Notifies the CUSTOMER only - same convention
 *    as FulfilmentReconciliationService's own 72h auto-confirm, which
 *    nobody but the customer needs to hear about.
 *
 * Every candidate is locked and re-validated under its own transaction
 * (never a batch transaction) - one order's outcome never blocks or
 * depends on another's, matching FulfilmentSweepService's own
 * established convention exactly.
 */
@Injectable()
export class FulfilmentExceptionSweepService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(FulfilmentExceptionSweepService.name);
  private readonly task = new PeriodicTask(
    SWEEP_INTERVAL_MS,
    () => this.sweepOnce().then(() => undefined),
    (err) =>
      this.logger.error(
        'FulfilmentExceptionSweepService tick failed',
        err as Error,
      ),
    FulfilmentExceptionSweepService.name,
  );
  /** TB-11: one backoff per step. */
  private readonly backoff = {
    prepReminders: new SweepBackoff(),
    slotMissed: new SweepBackoff(),
    slotMissedTimeouts: new SweepBackoff(),
    deliveryFailureTimeouts: new SweepBackoff(),
    orderDelays: new SweepBackoff(),
    delayDeadlines: new SweepBackoff(),
    pickupReminders: new SweepBackoff(),
    pickupFinalReminders: new SweepBackoff(),
    pickupExpiry: new SweepBackoff(),
    handoverMissed: new SweepBackoff(),
  };
  /** TB-11: the last tick's per-step results (tests read it). */
  lastTick: SweepStepResult[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly cancellation: BranchOrderCancellationService,
    private readonly outbox: OutboxEventService,
    private readonly auditLog: AuditLogService,
  ) {}

  onModuleInit() {
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  async sweepOnce(): Promise<{
    prepReminders: number;
    slotMissedDetected: number;
    timeoutsResolved: number;
    orderDelaysNotified: number;
  }> {
    // TB-11: each step isolated (runSweepStep never throws).
    const startedAt = Date.now();
    const steps = [
      await this.sweepPrepReminders(),
      await this.sweepSlotMissedDetection(),
      ...(await this.sweepTimeouts()),
      // «وعد التجهيز»: the business-hours deadlines first (hours / closures
      // may have changed), then «متأخر الآن» - the branch is told once
      await this.sweepDelayDeadlines(),
      await this.sweepOrderDelays(),
      // package C: an uncollected pickup order (day 3, day 6, day 7)
      ...(await this.sweepPickupHold()),
      // «التوصيل v2»: a READY delivery order not sent when its window started
      await this.sweepHandoverMissed(),
    ];
    this.lastTick = steps;
    logSweepTick(this.logger, steps, startedAt);
    return {
      prepReminders: steps[0].done,
      slotMissedDetected: steps[1].done,
      timeoutsResolved: steps[2].done + steps[3].done,
      orderDelaysNotified: steps[5].done,
    };
  }

  /** PDR-025/027 pre-slot reminder, 6h out - DELIVERY orders not yet
   * SENT, whose (deliveryWindowId, scheduledDate) hasn't already had a
   * reminder sent for THIS exact slot. */
  private sweepPrepReminders(): Promise<SweepStepResult> {
    return runSweepStep({
      step: 'prepReminders',
      logger: this.logger,
      backoff: this.backoff.prepReminders,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      JOIN delivery_windows dw ON dw.id = bo."deliveryWindowId"
      WHERE bo.status IN ('PLACED', 'PREPARING')
        AND bo."fulfilmentMethod" = 'DELIVERY'
        AND bo."scheduledDate" IS NOT NULL
        AND (
          bo."prepReminderSentForWindowId" IS NULL
          OR bo."prepReminderSentForWindowId" != bo."deliveryWindowId"
          OR bo."prepReminderSentForDate" IS NULL
          OR bo."prepReminderSentForDate" != bo."scheduledDate"
        )
        AND ${SQL_WINDOW_START}
            <= now() + make_interval(hours => ${PREP_REMINDER_LEAD_HOURS})
        AND ${SQL_WINDOW_START} > now()
        AND bo.id <> ALL(${excluded}::text[])
      ORDER BY bo."createdAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) =>
          this.sendPrepReminderOnce(tx, id),
        ),
    });
  }

  private async sendPrepReminderOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        vendorId: string;
        branchId: string;
        status: string;
        fulfilmentMethod: string;
        deliveryWindowId: string | null;
        scheduledDate: Date | null;
        prepReminderSentForWindowId: string | null;
        prepReminderSentForDate: Date | null;
      }[]
    >`SELECT id, "vendorId", "branchId", status, "fulfilmentMethod",
        "deliveryWindowId", "scheduledDate", "prepReminderSentForWindowId",
        "prepReminderSentForDate"
      FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    const order = rows[0];
    if (
      !order ||
      order.status === 'CANCELLED' ||
      order.status === 'REFUNDED' ||
      order.status === 'COMPLETED' ||
      order.fulfilmentMethod !== 'DELIVERY' ||
      !order.deliveryWindowId ||
      !order.scheduledDate
    ) {
      return false;
    }
    const alreadySent =
      order.prepReminderSentForWindowId === order.deliveryWindowId &&
      order.prepReminderSentForDate !== null &&
      order.prepReminderSentForDate.getTime() === order.scheduledDate.getTime();
    if (alreadySent) {
      return false;
    }

    await tx.branchOrder.update({
      where: { id: branchOrderId },
      data: {
        prepReminderSentForWindowId: order.deliveryWindowId,
        prepReminderSentForDate: order.scheduledDate,
      },
    });
    await this.notifyBranch(
      tx,
      order.vendorId,
      order.branchId,
      'branch_order.prep_reminder',
      {
        branch_order_id: branchOrderId,
        vendor_id: order.vendorId,
        branch_id: order.branchId,
      },
    );
    return true;
  }

  /** «التأخر وسبب التأخير» (2026-11-25): the first tick that finds an order
   * «متأخر الآن» (order-delay.rule.ts - the same rule as the queue) records
   * it (delayNotifiedAt + a system audit row) and notifies its branch: the
   * active owner(s) and the active employees of THAT branch only - never
   * another branch, never the customer (nor, as staff, the employee whose
   * own order it is). delayNotifiedAt is set in the same transaction, only
   * while still null, under the row lock: one notification per order, ever,
   * however many ticks or API processes see it. */
  private sweepOrderDelays(): Promise<SweepStepResult> {
    return runSweepStep({
      step: 'orderDelays',
      logger: this.logger,
      backoff: this.backoff.orderDelays,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      LEFT JOIN delivery_windows dw ON dw.id = bo."deliveryWindowId"
      WHERE bo.status IN ('PLACED', 'PREPARING')
        AND bo."delayNotifiedAt" IS NULL
        AND ${SQL_IS_LATE_NOW}
        AND bo.id <> ALL(${excluded}::text[])
      ORDER BY bo."createdAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) => this.notifyDelayOnce(tx, id)),
    });
  }

  /** «عدم استلام طلب الاستلام» (2026-11-25, package C): a ready PICKUP order
   * (PREPARING + readyAt) is held PICKUP_HOLD_DAYS days. Day 3: a reminder to
   * the shopper; day 6: the last reminder; day 7: «انتهت مهلة الاستلام -
   * بانتظار فحص الفرع» (pickupExpiredAt) + the store is told. Each once per
   * order (a column set in the same transaction, under the row lock), each
   * audited (system). Nothing is cancelled or returned to stock here - a
   * member confirms «إعادة القطع للمخزون» after checking the pieces. An
   * order already past day 7 when first seen gets only the day-7 step. */
  private async sweepPickupHold(): Promise<SweepStepResult[]> {
    const due = (days: number) =>
      Prisma.sql`bo."readyAt" <= (now() AT TIME ZONE 'UTC') - make_interval(days => ${days}::int)`;
    const notYet = (days: number) =>
      Prisma.sql`bo."readyAt" > (now() AT TIME ZONE 'UTC') - make_interval(days => ${days}::int)`;
    const open = Prisma.sql`bo.status = 'PREPARING' AND bo."fulfilmentMethod" = 'PICKUP'
        AND bo."readyAt" IS NOT NULL AND bo."pickupExpiredAt" IS NULL`;
    const step = (
      name: 'pickupReminders' | 'pickupFinalReminders' | 'pickupExpiry',
      where: Prisma.Sql,
      process: (tx: Prisma.TransactionClient, id: string) => Promise<boolean>,
    ) =>
      runSweepStep({
        step: name,
        logger: this.logger,
        backoff: this.backoff[name],
        findCandidates: async (excluded) =>
          (
            await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT bo.id FROM branch_orders bo
        WHERE ${open} AND ${where} AND bo.id <> ALL(${excluded}::text[])
        ORDER BY bo."readyAt" ASC
        LIMIT ${BATCH_LIMIT}`
          ).map((r) => r.id),
        processItem: (id) =>
          sweepTransaction(this.prisma, (tx) => process(tx, id)),
      });
    return [
      await step(
        'pickupReminders',
        Prisma.sql`bo."pickupReminderSentAt" IS NULL AND ${due(PICKUP_REMINDER_DAY)} AND ${notYet(PICKUP_FINAL_REMINDER_DAY)}`,
        (tx, id) => this.pickupHoldOnce(tx, id, 'reminder'),
      ),
      await step(
        'pickupFinalReminders',
        Prisma.sql`bo."pickupFinalReminderSentAt" IS NULL AND ${due(PICKUP_FINAL_REMINDER_DAY)} AND ${notYet(PICKUP_HOLD_DAYS)}`,
        (tx, id) => this.pickupHoldOnce(tx, id, 'final'),
      ),
      await step('pickupExpiry', due(PICKUP_HOLD_DAYS), (tx, id) =>
        this.pickupHoldOnce(tx, id, 'expired'),
      ),
    ];
  }

  private async pickupHoldOnce(
    tx: Prisma.TransactionClient,
    id: string,
    stage: 'reminder' | 'final' | 'expired',
  ): Promise<boolean> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM branch_orders WHERE id = ${id} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return false;
    const o = await tx.branchOrder.findUniqueOrThrow({
      where: { id },
      select: {
        vendorId: true,
        branchId: true,
        status: true,
        fulfilmentMethod: true,
        readyAt: true,
        pickupReminderSentAt: true,
        pickupFinalReminderSentAt: true,
        pickupExpiredAt: true,
        customerOrder: { select: { customer: { select: { userId: true } } } },
      },
    });
    if (
      o.status !== 'PREPARING' ||
      o.fulfilmentMethod !== 'PICKUP' ||
      !o.readyAt ||
      o.pickupExpiredAt
    )
      return false;
    const age = Date.now() - o.readyAt.getTime();
    const day = 86_400_000;
    const holdUntil = new Date(o.readyAt.getTime() + PICKUP_HOLD_DAYS * day);
    const payload = {
      branch_order_id: id,
      vendor_id: o.vendorId,
      branch_id: o.branchId,
    };
    if (stage === 'reminder') {
      if (o.pickupReminderSentAt || age < PICKUP_REMINDER_DAY * day)
        return false;
      await tx.branchOrder.update({
        where: { id },
        data: { pickupReminderSentAt: new Date() },
      });
    } else if (stage === 'final') {
      if (o.pickupFinalReminderSentAt || age < PICKUP_FINAL_REMINDER_DAY * day)
        return false;
      await tx.branchOrder.update({
        where: { id },
        data: { pickupFinalReminderSentAt: new Date() },
      });
    } else {
      if (age < PICKUP_HOLD_DAYS * day) return false;
      await tx.branchOrder.update({
        where: { id },
        data: { pickupExpiredAt: new Date() },
      });
    }
    await this.auditLog.record(
      {
        actorId: null,
        correlationId: randomUUID(),
        action:
          stage === 'reminder'
            ? 'branch_order.pickup_reminder_sent'
            : stage === 'final'
              ? 'branch_order.pickup_final_reminder_sent'
              : 'branch_order.pickup_expired',
        entityType: 'BranchOrder',
        entityId: id,
        afterState: {
          hold_until: holdUntil.toISOString(),
          branch_id: o.branchId,
        },
      },
      tx,
    );
    if (stage === 'expired') {
      // the store checks the pieces (not the shopper, who sees it on her order)
      await this.notifyBranch(
        tx,
        o.vendorId,
        o.branchId,
        'branch_order.pickup_expired',
        payload,
        o.customerOrder.customer.userId,
      );
    } else {
      await this.notifyCustomer(
        tx,
        id,
        stage === 'reminder'
          ? 'branch_order.pickup_reminder'
          : 'branch_order.pickup_final_reminder',
        payload,
      );
    }
    return true;
  }

  /** «وعد التجهيز» (2026-11-25): keeps `delayDueAt` of every open order (not
   * started, or preparing from a recorded start, not ready) equal to the
   * business-hours deadline of its current stage - the branch's hours or
   * closures may change after it was computed. Only a changed value is
   * written; nothing is sent here. */
  private sweepDelayDeadlines(): Promise<SweepStepResult> {
    return runSweepStep({
      step: 'delayDeadlines',
      logger: this.logger,
      backoff: this.backoff.delayDeadlines,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      WHERE bo."readyAt" IS NULL
        AND (bo.status = 'PLACED'
          OR (bo.status = 'PREPARING' AND bo."preparationStartedAt" IS NOT NULL))
        AND bo.id <> ALL(${excluded}::text[])
      ORDER BY bo."createdAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: async (id) => {
        const o = await this.prisma.branchOrder.findUnique({
          where: { id },
          select: {
            branchId: true,
            status: true,
            createdAt: true,
            preparationStartedAt: true,
            readyAt: true,
            delayDueAt: true,
          },
        });
        if (!o || o.readyAt) return false;
        const anchor =
          o.status === 'PLACED' ? o.createdAt : o.preparationStartedAt;
        if (!anchor) return false;
        const due = await delayDueAtFor(this.prisma, o.branchId, anchor);
        if ((due?.getTime() ?? null) === (o.delayDueAt?.getTime() ?? null))
          return false;
        // only while the stage it was computed for still holds
        const r = await this.prisma.branchOrder.updateMany({
          where: {
            id,
            status: o.status,
            readyAt: null,
            preparationStartedAt: o.preparationStartedAt,
          },
          data: { delayDueAt: due },
        });
        return r.count > 0;
      },
    });
  }

  private async notifyDelayOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<boolean> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return false;
    const o = await tx.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
      select: {
        id: true,
        vendorId: true,
        branchId: true,
        status: true,
        readyAt: true,
        preparationStartedAt: true,
        scheduledDate: true,
        delayNotifiedAt: true,
        delayDueAt: true,
        deliveryWindow: { select: { startMinute: true } },
        customerOrder: {
          select: { customer: { select: { userId: true } } },
        },
      },
    });
    if (o.delayNotifiedAt) return false;
    const delay = delayOf({
      status: o.status,
      readyAt: o.readyAt,
      preparationStartedAt: o.preparationStartedAt,
      scheduledDate: o.scheduledDate,
      windowStartMinute: o.deliveryWindow?.startMinute ?? null,
      delayDueAt: o.delayDueAt,
    });
    if (!delay.late) return false;
    await tx.branchOrder.update({
      where: { id: o.id },
      data: { delayNotifiedAt: new Date() },
    });
    await this.auditLog.record(
      {
        actorId: null,
        correlationId: randomUUID(),
        action: 'branch_order.delay_detected',
        entityType: 'BranchOrder',
        entityId: o.id,
        afterState: {
          causes: delay.causes,
          late_since: delay.since?.toISOString() ?? null,
          branch_id: o.branchId,
        },
      },
      tx,
    );
    await this.notifyBranch(
      tx,
      o.vendorId,
      o.branchId,
      'branch_order.delayed',
      {
        branch_order_id: o.id,
        vendor_id: o.vendorId,
        branch_id: o.branchId,
        causes: delay.causes,
      },
      o.customerOrder.customer.userId,
    );
    return true;
  }

  /** PDR-025: the first moment a DELIVERY order is found still
   * PLACED/PREPARING past its own slot's start time. Sets
   * slotMissedAt (starting the 48h clock) and notifies the customer. */
  private sweepSlotMissedDetection(): Promise<SweepStepResult> {
    return runSweepStep({
      step: 'slotMissed',
      logger: this.logger,
      backoff: this.backoff.slotMissed,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      JOIN delivery_windows dw ON dw.id = bo."deliveryWindowId"
      WHERE bo.status IN ('PLACED', 'PREPARING')
        AND bo."fulfilmentMethod" = 'DELIVERY'
        AND bo."scheduledDate" IS NOT NULL
        AND bo."slotMissedAt" IS NULL
        AND bo."readyAt" IS NULL
        AND ${SQL_WINDOW_START} <= now()
        AND bo.id <> ALL(${excluded}::text[])
      ORDER BY bo."createdAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) => this.markSlotMissedOnce(tx, id)),
    });
  }

  private async markSlotMissedOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        vendorId: string;
        branchId: string;
        status: string;
        fulfilmentMethod: string;
        slotMissedAt: Date | null;
        readyAt: Date | null;
      }[]
    >`SELECT id, "vendorId", "branchId", status, "fulfilmentMethod", "slotMissedAt", "readyAt"
      FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    const order = rows[0];
    if (
      !order ||
      order.slotMissedAt !== null ||
      order.readyAt !== null ||
      order.fulfilmentMethod !== 'DELIVERY' ||
      (order.status !== 'PLACED' && order.status !== 'PREPARING')
    ) {
      return false;
    }
    await tx.branchOrder.update({
      where: { id: branchOrderId },
      data: { slotMissedAt: new Date() },
    });
    await this.notifyCustomer(tx, branchOrderId, 'branch_order.slot_missed', {
      branch_order_id: branchOrderId,
      vendor_id: order.vendorId,
      branch_id: order.branchId,
    });
    return true;
  }

  /** PDR-025/027: the 48h-no-reschedule automatic resolution, for
   * either trigger (slot-missed, or a first failed delivery attempt).
   * Both funnel through BranchOrderCancellationService.finalizeTimeout,
   * which performs the full item/stock/refund-ledger-safe close-out and
   * returns the real terminal status. */
  private async sweepTimeouts(): Promise<SweepStepResult[]> {
    const slotMissed = await runSweepStep({
      step: 'slotMissedTimeouts',
      logger: this.logger,
      backoff: this.backoff.slotMissedTimeouts,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM branch_orders
      WHERE status IN ('PLACED', 'PREPARING')
        AND "slotMissedAt" IS NOT NULL
        AND "readyAt" IS NULL
        AND "slotMissedAt" <= now() - make_interval(hours => ${SLOT_MISSED_TIMEOUT_HOURS})
        AND id <> ALL(${excluded}::text[])
      ORDER BY "slotMissedAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) =>
          this.resolveTimeoutOnce(tx, id, 'SLOT_MISSED', [
            'PLACED',
            'PREPARING',
          ]),
        ),
    });
    const deliveryFailure = await runSweepStep({
      step: 'deliveryFailureTimeouts',
      logger: this.logger,
      backoff: this.backoff.deliveryFailureTimeouts,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM branch_orders
      WHERE status = 'DELIVERY_FAILED'
        AND "deliveryAttemptCount" = 1
        AND "deliveryFailedAt" IS NOT NULL
        AND "returnPendingAt" IS NULL
        AND "deliveryFailedAt" <= now() - make_interval(hours => ${DELIVERY_FAILURE_TIMEOUT_HOURS})
        AND id <> ALL(${excluded}::text[])
      ORDER BY "deliveryFailedAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) =>
          this.markReturnPendingAfterTimeoutOnce(tx, id),
        ),
    });
    return [slotMissed, deliveryFailure];
  }

  /**
   * «التوصيل v2» (package B): 48h after the FIRST failed attempt with no new
   * time chosen, the order is NOT cancelled, refunded or restocked: it waits
   * for its parcel to come back to the branch («بانتظار عودة الطرد للفرع»),
   * and the owner + the branch team are told. Stock and money move only when
   * the branch records the parcel back.
   */
  private async markReturnPendingAfterTimeoutOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        vendorId: string;
        branchId: string;
        status: string;
        deliveryAttemptCount: number;
        deliveryFailedAt: Date | null;
        returnPendingAt: Date | null;
      }[]
    >`SELECT id, "vendorId", "branchId", status, "deliveryAttemptCount", "deliveryFailedAt", "returnPendingAt"
      FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    const o = rows[0];
    if (
      !o ||
      o.status !== 'DELIVERY_FAILED' ||
      o.deliveryAttemptCount !== 1 ||
      o.deliveryFailedAt === null ||
      o.returnPendingAt !== null
    ) {
      return false;
    }
    await tx.branchOrder.update({
      where: { id: o.id },
      data: {
        returnPendingAt: new Date(),
        returnPendingReason: 'RESCHEDULE_TIMEOUT',
      },
    });
    await this.auditLog.record(
      {
        actorId: null,
        correlationId: randomUUID(),
        action: 'branch_order.return_pending',
        entityType: 'BranchOrder',
        entityId: o.id,
        afterState: { reason: 'RESCHEDULE_TIMEOUT', branch_id: o.branchId },
      },
      tx,
    );
    const customer = await tx.branchOrder.findUniqueOrThrow({
      where: { id: o.id },
      select: {
        customerOrder: { select: { customer: { select: { userId: true } } } },
      },
    });
    await this.notifyBranch(
      tx,
      o.vendorId,
      o.branchId,
      'branch_order.return_pending',
      { branch_order_id: o.id, vendor_id: o.vendorId, branch_id: o.branchId },
      customer.customerOrder.customer.userId,
    );
    return true;
  }

  /**
   * «التوصيل v2» (package B): «فات موعد التسليم للناقل» - a READY delivery
   * order (PREPARING + readyAt) still not sent when its window started.
   * Once per order: an internal alert to the owner + the branch team (never
   * the order's own customer, never a shopper notice), audited as system.
   * Nothing is cancelled or moved; the team may arrange a new time.
   */
  private sweepHandoverMissed(): Promise<SweepStepResult> {
    return runSweepStep({
      step: 'handoverMissed',
      logger: this.logger,
      backoff: this.backoff.handoverMissed,
      findCandidates: async (excluded) =>
        (
          await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      JOIN delivery_windows dw ON dw.id = bo."deliveryWindowId"
      WHERE bo.status = 'PREPARING'
        AND bo."fulfilmentMethod" = 'DELIVERY'
        AND bo."readyAt" IS NOT NULL
        AND bo."handoverMissedAt" IS NULL
        AND bo."scheduledDate" IS NOT NULL
        AND ${SQL_WINDOW_START} <= now()
        AND bo.id <> ALL(${excluded}::text[])
      ORDER BY bo."createdAt" ASC
      LIMIT ${BATCH_LIMIT}
    `
        ).map((r) => r.id),
      processItem: (id) =>
        sweepTransaction(this.prisma, (tx) =>
          this.markHandoverMissedOnce(tx, id),
        ),
    });
  }

  private async markHandoverMissedOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<boolean> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return false;
    const o = await tx.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
      select: {
        id: true,
        vendorId: true,
        branchId: true,
        status: true,
        fulfilmentMethod: true,
        readyAt: true,
        handoverMissedAt: true,
        deliveryWindowId: true,
        scheduledDate: true,
        customerOrder: {
          select: { customer: { select: { userId: true } } },
        },
      },
    });
    if (
      o.status !== 'PREPARING' ||
      o.fulfilmentMethod !== 'DELIVERY' ||
      !o.readyAt ||
      o.handoverMissedAt
    ) {
      return false;
    }
    await tx.branchOrder.update({
      where: { id: o.id },
      data: { handoverMissedAt: new Date() },
    });
    await this.auditLog.record(
      {
        actorId: null,
        correlationId: randomUUID(),
        action: 'branch_order.handover_missed',
        entityType: 'BranchOrder',
        entityId: o.id,
        afterState: {
          branch_id: o.branchId,
          delivery_window_id: o.deliveryWindowId,
          scheduled_date: o.scheduledDate?.toISOString().slice(0, 10) ?? null,
        },
      },
      tx,
    );
    await this.notifyBranch(
      tx,
      o.vendorId,
      o.branchId,
      'branch_order.handover_missed',
      { branch_order_id: o.id, vendor_id: o.vendorId, branch_id: o.branchId },
      o.customerOrder.customer.userId,
    );
    return true;
  }

  private async resolveTimeoutOnce(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
    reason: 'SLOT_MISSED' | 'DELIVERY_FAILURE_TIMEOUT',
    allowedStatuses: string[],
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<
      (LockedOrderRow & {
        slotMissedAt: Date | null;
        deliveryFailedAt: Date | null;
      })[]
    >`SELECT id, "vendorId", "branchId", "customerOrderId", status,
        "fulfilmentMethod", "paymentMethod", "deliveryAttemptCount",
        "deliveryFee", total, "paymentTransactionId", "slotMissedAt",
        "deliveryFailedAt"
      FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE SKIP LOCKED`;
    const order = rows[0];
    if (!order || !allowedStatuses.includes(order.status)) {
      return false;
    }
    // Re-validate the actual trigger field under lock - a concurrent
    // reschedule racing in between the unlocked discovery query and
    // this lock must never be double-resolved.
    if (reason === 'SLOT_MISSED' && order.slotMissedAt === null) {
      return false;
    }
    if (
      reason === 'DELIVERY_FAILURE_TIMEOUT' &&
      (order.deliveryFailedAt === null || order.deliveryAttemptCount !== 1)
    ) {
      return false;
    }

    const correlationId = randomUUID();
    const result = await this.cancellation.finalizeTimeout(
      tx,
      order,
      reason,
      correlationId,
    );
    const eventType =
      order.paymentMethod === 'ONLINE'
        ? 'branch_order.refund_automatic'
        : 'branch_order.cancelled';
    await this.notifyCustomer(tx, branchOrderId, eventType, {
      branch_order_id: branchOrderId,
      vendor_id: order.vendorId,
      branch_id: order.branchId,
      item_id: null,
    });
    return result.orderClosed;
  }

  /** Branch employees (ACTIVE, this branch) + every OWNER of the
   * vendor - same recipient rule as CustomerOrdersController's own
   * notifyBranch. */
  private async notifyBranch(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    eventType: string,
    payload: Record<string, unknown>,
    /** 2026-11-25: never this user (the order's own customer, as staff) */
    excludeUserId?: string,
  ): Promise<void> {
    const recipients = await tx.vendorUser.findMany({
      where: {
        vendorId,
        status: 'ACTIVE',
        OR: [{ role: 'OWNER' }, { role: 'BRANCH_EMPLOYEE', branchId }],
        ...(excludeUserId ? { userId: { not: excludeUserId } } : {}),
      },
      select: { userId: true },
    });
    for (const r of recipients) {
      await this.outbox.enqueue(
        {
          eventType,
          audience: 'STORE',
          payload: { ...payload, recipient_user_id: r.userId },
        },
        tx,
      );
    }
  }

  /** The order's own customer - same convention as
   * BranchOrdersStaffController's own notifyCustomer. */
  private async notifyCustomer(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const order = await tx.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
      include: {
        customerOrder: { include: { customer: { select: { userId: true } } } },
      },
    });
    await this.outbox.enqueue(
      {
        eventType,
        audience: 'CUSTOMER',
        payload: {
          ...payload,
          recipient_user_id: order.customerOrder.customer.userId,
        },
      },
      tx,
    );
  }
}
