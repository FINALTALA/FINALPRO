import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AuditLogService } from '../audit/audit-log.service';
import { BlockWhenBranchArchived } from '../auth/branch-archived.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACTIVE_BRANCH_ORDER_STATUSES,
  activeOrderStatusFilter,
} from '../orders/branch-order-state-machine';
import { shortName } from '../orders/branch-order-queue.service';
import {
  BOOKING_HORIZON_DAYS,
  dateOnly,
  daysFromToday,
  localDateString,
  windowStartInstant,
} from '../checkout/delivery-calendar.util';
import {
  CopyCalendarDto,
  CreateDatedWindowDto,
  DateCapacityDto,
  DeliveryCalendarQueryDto,
  SlotOrdersQueryDto,
  StartDatedCalendarDto,
  UpdateDatedWindowDto,
} from './dto/delivery-calendar.dto';
import { ISO_DATE } from './dto/delivery-window-actions.dto';
import { lockDeliveryWindowRow } from './delivery-window-locking.util';
import { loadSlotStates, type SlotState } from './window-status';

const DAY_MS = 86_400_000;
/** How far back / ahead the owner's calendar reads and writes. */
const CALENDAR_PAST_DAYS = 120;
const CALENDAR_FUTURE_DAYS = 400;

function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60)
    .toString()
    .padStart(2, '0');
  const m = (minutes % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}
function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}
const key = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

function parseDay(raw: string, field = 'date'): Date {
  if (
    !ISO_DATE.test(raw) ||
    Number.isNaN(new Date(`${raw}T00:00:00.000Z`).getTime())
  ) {
    throw new BadRequestException({
      code: 'INVALID_DATE',
      message: `${field} must be YYYY-MM-DD`,
    });
  }
  return dateOnly(raw);
}

function isExclusionViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2039' &&
    err.message.includes('no_overlap')
  );
}

const OVERLAP = () =>
  new ConflictException({
    code: 'DELIVERY_WINDOW_OVERLAP',
    message: 'This window overlaps another window of the same date',
  });

interface CopyItem {
  date: Date;
  startMinute: number;
  endMinute: number;
  capacity: number;
}
interface Skipped {
  date: string;
  start_time: string;
  end_time: string;
  reason: 'PAST' | 'OVERLAP';
}

/**
 * «التوصيل v2 - تقويم التوصيل بالتواريخ» (package A). The branch's real
 * delivery calendar: windows of exact dates, read by week / month, created
 * one by one or copied (from the weekly template, a day, a week). Reads:
 * the owner and that branch's employee; every write: OWNER only, audited with
 * the actor and before / after. Every state still comes from window-status.ts
 * (the one rule of the shopper's slot list, reserve, confirm, reschedule).
 * Nothing here ever moves, changes or cancels an order, and nothing reads the
 * branch's opening hours.
 */
@Controller('vendors/:vendorId/branches/:branchId/delivery-calendar')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class DeliveryCalendarController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  private async requireBranch(vendorId: string, branchId: string) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        vendorId: true,
        deliveryLeadMinutes: true,
        deliveryDatedFrom: true,
      },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    return branch;
  }

  private async requireWindow(
    vendorId: string,
    branchId: string,
    windowId: string,
  ) {
    const w = await this.prisma.deliveryWindow.findUnique({
      where: { id: windowId },
    });
    if (!w || w.vendorId !== vendorId || w.branchId !== branchId) {
      throw new NotFoundException({
        code: 'DELIVERY_WINDOW_NOT_FOUND',
        message: 'Delivery window not found for this branch',
      });
    }
    return w;
  }

  /** A write date: today (Palestine) or later, within the calendar's reach. */
  private requireWritableDate(date: Date): void {
    const diff = daysFromToday(date, new Date());
    if (diff < 0) {
      throw new ConflictException({
        code: 'DATE_IN_PAST',
        message: 'This date has already passed',
      });
    }
    if (diff > CALENDAR_FUTURE_DAYS) {
      throw new BadRequestException({
        code: 'DATE_TOO_FAR',
        message: `The calendar reaches ${CALENDAR_FUTURE_DAYS} days ahead`,
      });
    }
  }

  private validateTimes(start: number, end: number): void {
    if (end <= start) {
      throw new ConflictException({
        code: 'INVALID_WINDOW_TIME_RANGE',
        message: 'end_time must be after start_time',
      });
    }
  }

  private lockBranch(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
  ) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('finalpro:delivery_windows:' || ${vendorId} || ':' || ${branchId}))`;
  }

  /**
   * A date-based write on a weekly branch: a branch with no active weekly
   * window simply starts its date-based calendar today (audited); one that
   * still books on weekly windows must start it explicitly (POST start), so
   * the owner sees what changes.
   */
  private async ensureDated(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    user: AuthenticatedUser,
    req: Request,
  ): Promise<void> {
    const b = await tx.storeBranch.findUniqueOrThrow({
      where: { id: branchId },
      select: { deliveryDatedFrom: true },
    });
    if (b.deliveryDatedFrom) return;
    const weekly = await tx.deliveryWindow.count({
      where: { vendorId, branchId, serviceDate: null, pausedAt: null },
    });
    if (weekly > 0) {
      throw new ConflictException({
        code: 'DELIVERY_CALENDAR_NOT_DATED',
        message:
          'This branch still books on its weekly windows - start the date-based calendar first',
      });
    }
    const today = dateOnly(localDateString(new Date()));
    await tx.storeBranch.update({
      where: { id: branchId },
      data: { deliveryDatedFrom: today },
    });
    await this.auditLog.record(
      {
        actorId: user.id,
        correlationId: req.correlationId,
        action: 'delivery_calendar.dated_started',
        entityType: 'StoreBranch',
        entityId: branchId,
        beforeState: { dated_from: null },
        afterState: { dated_from: key(today), automatic: true },
      },
      tx,
    );
  }

  /** Active orders + live holds of one window on one date. */
  private async bookedOn(
    tx: Prisma.TransactionClient,
    windowId: string,
    date: Date,
  ) {
    const [orders, holds] = await Promise.all([
      tx.branchOrder.findMany({
        where: {
          deliveryWindowId: windowId,
          scheduledDate: date,
          status: activeOrderStatusFilter(),
        },
        select: { id: true },
      }),
      tx.checkoutReservationSlot.count({
        where: {
          deliveryWindowId: windowId,
          scheduledDate: date,
          reservation: { expiresAt: { gt: new Date() } },
        },
      }),
    ]);
    return { orders: orders.map((o) => o.id), holds };
  }

  private capacityBelow(
    requested: number,
    booked: { orders: string[]; holds: number },
    date: Date,
  ) {
    const n = booked.orders.length + booked.holds;
    return new ConflictException({
      code: 'CAPACITY_BELOW_BOOKINGS',
      message: `The capacity can't go below ${n}: ${n} active order(s) and checkout hold(s) are booked on ${key(date)}.`,
      details: [
        {
          requested,
          booked: n,
          date: key(date),
          order_ids: booked.orders,
          holds: booked.holds,
        },
      ],
    });
  }

  /**
   * Creates dated windows for the items, skipping a window that is over or
   * overlaps a window already live on its date (dated, or weekly but kept by
   * a booking) - never touching an existing window or order.
   */
  private async copyInto(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    items: CopyItem[],
  ): Promise<{ created: number; skipped: Skipped[] }> {
    const now = new Date();
    const today = key(dateOnly(localDateString(now)));
    const dates = [...new Set(items.map((i) => key(i.date)))].map(dateOnly);
    const states = await loadSlotStates(tx, {
      vendorId,
      branchId,
      dates,
      now,
    });
    const taken = new Map<string, { s: number; e: number }[]>();
    for (const s of states) {
      if (s.paused) continue;
      const list = taken.get(s.date) ?? [];
      list.push({ s: s.startMinute, e: s.endMinute });
      taken.set(s.date, list);
    }
    let created = 0;
    const skipped: Skipped[] = [];
    for (const it of items) {
      const d = key(it.date);
      const span = {
        date: d,
        start_time: minutesToTime(it.startMinute),
        end_time: minutesToTime(it.endMinute),
      };
      if (
        d < today ||
        windowStartInstant(it.date, it.endMinute).getTime() <= now.getTime()
      ) {
        skipped.push({ ...span, reason: 'PAST' });
        continue;
      }
      const list = taken.get(d) ?? [];
      if (list.some((x) => x.s < it.endMinute && x.e > it.startMinute)) {
        skipped.push({ ...span, reason: 'OVERLAP' });
        continue;
      }
      await tx.deliveryWindow.create({
        data: {
          vendorId,
          branchId,
          serviceDate: it.date,
          dayOfWeek: it.date.getUTCDay(),
          startMinute: it.startMinute,
          endMinute: it.endMinute,
          capacity: it.capacity,
        },
      });
      list.push({ s: it.startMinute, e: it.endMinute });
      taken.set(d, list);
      created += 1;
    }
    return { created, skipped };
  }

  // ------------------------------------------------------------------ reads

  /**
   * The calendar of a range of dates (week = 7, month = up to 42). Owner and
   * that branch's employee (VendorMembershipGuard keeps an employee on her own
   * branch). Dates beyond the shopper's 7 days are shown, never bookable yet.
   */
  @Get()
  async calendar(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query() q: DeliveryCalendarQueryDto,
  ) {
    const branch = await this.requireBranch(vendorId, branchId);
    const now = new Date();
    const todayDate = dateOnly(localDateString(now));
    const from = q.from ? parseDay(q.from, 'from') : todayDate;
    const offset = daysFromToday(from, now);
    if (offset < -CALENDAR_PAST_DAYS || offset > CALENDAR_FUTURE_DAYS) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'This date is outside the calendar',
      });
    }
    const count = q.days ?? 7;
    const dates = Array.from({ length: count }, (_, i) => addDays(from, i));
    const [states, byStatusRows, template] = await Promise.all([
      loadSlotStates(this.prisma, { vendorId, branchId, dates, now }),
      this.prisma.branchOrder.findMany({
        where: {
          vendorId,
          branchId,
          scheduledDate: { in: dates },
          deliveryWindowId: { not: null },
          status: activeOrderStatusFilter(),
        },
        select: { deliveryWindowId: true, scheduledDate: true, status: true },
      }),
      this.prisma.deliveryWindow.findMany({
        where: { vendorId, branchId, serviceDate: null },
        orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }],
      }),
    ]);
    const windowIds = [
      ...new Set([
        ...states.map((s) => s.windowId),
        ...template.map((w) => w.id),
      ]),
    ];
    const [history, overrides] = await Promise.all([
      this.prisma.branchOrder.findMany({
        where: { deliveryWindowId: { in: windowIds } },
        select: { deliveryWindowId: true },
        distinct: ['deliveryWindowId'],
      }),
      this.prisma.deliveryWindowException.findMany({
        where: {
          windowId: { in: windowIds },
          exceptionDate: { in: dates },
          capacityOverride: { not: null },
        },
        select: { windowId: true, exceptionDate: true },
      }),
    ]);
    const used = new Set(history.map((h) => h.deliveryWindowId));
    const overridden = new Set(
      overrides.map((o) => `${o.windowId}|${key(o.exceptionDate)}`),
    );
    const byStatus = new Map<string, Record<string, number>>();
    for (const o of byStatusRows) {
      const k = `${o.deliveryWindowId}|${key(o.scheduledDate!)}`;
      const m = byStatus.get(k) ?? {};
      m[o.status] = (m[o.status] ?? 0) + 1;
      byStatus.set(k, m);
    }
    const todayKey = key(todayDate);
    const windowView = (s: SlotState) => ({
      window_id: s.windowId,
      dated: s.dated,
      kept_weekly: s.keptWeekly,
      start_time: minutesToTime(s.startMinute),
      end_time: minutesToTime(s.endMinute),
      status: s.status,
      reason: s.reason,
      closed_source: s.closedSource,
      capacity: s.capacity,
      window_capacity: s.windowCapacity,
      capacity_override: overridden.has(`${s.windowId}|${s.date}`),
      booked: s.activeOrders,
      active_holds: s.activeHolds,
      remaining: s.remaining,
      booking_deadline: s.bookingDeadline.toISOString(),
      paused: s.paused,
      has_order_history: used.has(s.windowId),
      orders_by_status: Object.fromEntries(
        ACTIVE_BRANCH_ORDER_STATUSES.map((st) => [
          st,
          byStatus.get(`${s.windowId}|${s.date}`)?.[st] ?? 0,
        ]).filter(([, n]) => (n as number) > 0),
      ),
    });
    const days = dates.map((d) => {
      const k = key(d);
      const ws = states.filter((s) => s.date === k);
      const closed = ws.filter((s) => s.status === 'CLOSED');
      const diff = daysFromToday(d, now);
      const status =
        ws.length === 0
          ? 'NO_WINDOWS'
          : ws.every((s) => s.status === 'PAST')
            ? 'PAST'
            : closed.length === ws.length
              ? 'CLOSED'
              : ws.some((s) => s.status === 'OPEN')
                ? 'OPEN'
                : ws.some((s) => s.status === 'FULL')
                  ? 'FULL'
                  : 'NOT_BOOKABLE';
      return {
        date: k,
        day_of_week: d.getUTCDay(),
        is_today: k === todayKey,
        in_booking_horizon: diff >= 0 && diff < BOOKING_HORIZON_DAYS,
        status,
        closed_reason: status === 'CLOSED' ? (closed[0]?.reason ?? null) : null,
        closed_source:
          status === 'CLOSED' ? (closed[0]?.closedSource ?? null) : null,
        booking_stopped: ws.some((s) => s.status === 'BOOKING_STOPPED'),
        windows_count: ws.length,
        capacity: ws.reduce((n, s) => n + s.capacity, 0),
        booked: ws.reduce((n, s) => n + s.activeOrders, 0),
        windows: ws.map(windowView),
      };
    });
    return {
      branch_id: branchId,
      today: todayKey,
      from: key(from),
      days_count: count,
      horizon_days: BOOKING_HORIZON_DAYS,
      lead_minutes: branch.deliveryLeadMinutes,
      mode: branch.deliveryDatedFrom ? 'DATED' : 'WEEKLY',
      dated_from: branch.deliveryDatedFrom
        ? key(branch.deliveryDatedFrom)
        : null,
      template: template.map((w) => ({
        id: w.id,
        day_of_week: w.dayOfWeek,
        start_time: minutesToTime(w.startMinute),
        end_time: minutesToTime(w.endMinute),
        capacity: w.capacity,
        paused: Boolean(w.pausedAt),
        paused_reason: w.pausedReason ?? null,
        has_order_history: used.has(w.id),
      })),
      days,
    };
  }

  /**
   * The active delivery orders of a window and/or a date - what the owner
   * sees BEFORE pausing a window, stopping bookings, closing a day or
   * lowering a capacity. A window without a date = its upcoming dates.
   * Read only: no order is ever changed by these actions.
   */
  @Get('slot-orders')
  async slotOrders(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query() q: SlotOrdersQueryDto,
  ) {
    await this.requireBranch(vendorId, branchId);
    if (!q.date && !q.window_id) {
      throw new BadRequestException({
        code: 'SLOT_REQUIRED',
        message: 'date or window_id is required',
      });
    }
    const today = dateOnly(localDateString(new Date()));
    const rows = await this.prisma.branchOrder.findMany({
      where: {
        vendorId,
        branchId,
        fulfilmentMethod: 'DELIVERY',
        status: activeOrderStatusFilter(),
        ...(q.window_id ? { deliveryWindowId: q.window_id } : {}),
        scheduledDate: q.date ? parseDay(q.date) : { gte: today },
      },
      orderBy: [{ scheduledDate: 'asc' }, { createdAt: 'asc' }],
      take: 200,
      select: {
        id: true,
        status: true,
        readyAt: true,
        paymentMethod: true,
        scheduledDate: true,
        deliveryWindowId: true,
        deliveryWindow: { select: { startMinute: true, endMinute: true } },
        customerOrder: {
          select: { customer: { select: { displayName: true } } },
        },
      },
    });
    return {
      orders: rows.map((o) => ({
        id: o.id,
        number: o.id.slice(0, 8),
        status: o.status,
        is_ready: o.readyAt !== null,
        payment_method: o.paymentMethod,
        customer_short: shortName(o.customerOrder.customer.displayName),
        scheduled_date: o.scheduledDate ? key(o.scheduledDate) : null,
        window_id: o.deliveryWindowId,
        start_time: o.deliveryWindow
          ? minutesToTime(o.deliveryWindow.startMinute)
          : null,
        end_time: o.deliveryWindow
          ? minutesToTime(o.deliveryWindow.endMinute)
          : null,
      })),
    };
  }

  // ----------------------------------------------------------------- writes

  /**
   * Start the date-based calendar today (Palestine), optionally copying the
   * weekly template into the next 1-8 weeks. Existing bookings on weekly
   * windows keep their slot (window-status.windowMakesSlot); no order moves.
   */
  @Post('start')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  async start(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: StartDatedCalendarDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockBranch(tx, vendorId, branchId);
        await tx.$queryRaw`SELECT id FROM store_branches WHERE id = ${branchId} FOR UPDATE`;
        const b = await tx.storeBranch.findUniqueOrThrow({
          where: { id: branchId },
          select: { deliveryDatedFrom: true },
        });
        if (b.deliveryDatedFrom) {
          throw new ConflictException({
            code: 'DELIVERY_CALENDAR_ALREADY_DATED',
            message: 'This branch already uses the date-based calendar',
          });
        }
        const today = dateOnly(localDateString(new Date()));
        await tx.storeBranch.update({
          where: { id: branchId },
          data: { deliveryDatedFrom: today },
        });
        let result = { created: 0, skipped: [] as Skipped[] };
        if (dto.copy_weeks > 0) {
          const template = await tx.deliveryWindow.findMany({
            where: { vendorId, branchId, serviceDate: null, pausedAt: null },
          });
          const items: CopyItem[] = [];
          for (let i = 0; i < dto.copy_weeks * 7; i += 1) {
            const d = addDays(today, i);
            for (const w of template.filter(
              (t) => t.dayOfWeek === d.getUTCDay(),
            )) {
              items.push({
                date: d,
                startMinute: w.startMinute,
                endMinute: w.endMinute,
                capacity: w.capacity,
              });
            }
          }
          result = await this.copyInto(tx, vendorId, branchId, items);
        }
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'delivery_calendar.dated_started',
            entityType: 'StoreBranch',
            entityId: branchId,
            beforeState: { dated_from: null },
            afterState: {
              dated_from: key(today),
              copy_weeks: dto.copy_weeks,
              created: result.created,
              skipped: result.skipped.length,
              reason: dto.reason,
            },
          },
          tx,
        );
        return { dated_from: key(today), ...result };
      });
    } catch (err) {
      if (isExclusionViolation(err)) throw OVERLAP();
      throw err;
    }
  }

  /** A new window on ONE date. */
  @Post('windows')
  @HttpCode(201)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  async createDated(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDatedWindowDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    const date = parseDay(dto.date);
    this.requireWritableDate(date);
    const startMinute = timeToMinutes(dto.start_time);
    const endMinute = timeToMinutes(dto.end_time);
    this.validateTimes(startMinute, endMinute);
    if (windowStartInstant(date, endMinute).getTime() <= Date.now()) {
      throw new ConflictException({
        code: 'WINDOW_ALREADY_OVER',
        message: 'This time has already passed today',
      });
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockBranch(tx, vendorId, branchId);
        await this.ensureDated(tx, vendorId, branchId, user, req);
        const { created, skipped } = await this.copyInto(
          tx,
          vendorId,
          branchId,
          [{ date, startMinute, endMinute, capacity: dto.capacity }],
        );
        if (created === 0) {
          if (skipped[0]?.reason === 'PAST') {
            throw new ConflictException({
              code: 'WINDOW_ALREADY_OVER',
              message: 'This time has already passed today',
            });
          }
          throw OVERLAP();
        }
        const row = await tx.deliveryWindow.findFirstOrThrow({
          where: { branchId, serviceDate: date, startMinute, endMinute },
          orderBy: { createdAt: 'desc' },
        });
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'delivery_window.dated_created',
            entityType: 'DeliveryWindow',
            entityId: row.id,
            afterState: {
              date: key(date),
              start_time: dto.start_time,
              end_time: dto.end_time,
              capacity: dto.capacity,
            },
          },
          tx,
        );
        return {
          id: row.id,
          date: key(date),
          start_time: dto.start_time,
          end_time: dto.end_time,
          capacity: dto.capacity,
        };
      });
    } catch (err) {
      if (isExclusionViolation(err)) throw OVERLAP();
      throw err;
    }
  }

  /**
   * Edit a dated window. Its time never changes once it has any order
   * (DELIVERY_WINDOW_TIME_LOCKED - pause it and add a new one), and its
   * capacity never goes under what is booked (the 409 lists the orders).
   */
  @Put('windows/:windowId')
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  async updateDated(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('windowId') windowId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateDatedWindowDto,
    @Req() req: Request,
  ) {
    const existing = await this.requireWindow(vendorId, branchId, windowId);
    if (!existing.serviceDate) {
      throw new ConflictException({
        code: 'NOT_A_DATED_WINDOW',
        message: 'This is a weekly window - edit it in the weekly template',
      });
    }
    const date = existing.serviceDate;
    this.requireWritableDate(date);
    const startMinute = timeToMinutes(dto.start_time);
    const endMinute = timeToMinutes(dto.end_time);
    this.validateTimes(startMinute, endMinute);
    const timeChanged =
      startMinute !== existing.startMinute || endMinute !== existing.endMinute;
    const capacityChanged = dto.capacity !== existing.capacity;
    if (capacityChanged && !dto.reason) {
      throw new BadRequestException({
        code: 'REASON_REQUIRED',
        message: 'A reason is required to change the capacity',
      });
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockBranch(tx, vendorId, branchId);
        await lockDeliveryWindowRow(tx, windowId);
        if (timeChanged) {
          const anyOrder = await tx.branchOrder.findFirst({
            where: { deliveryWindowId: windowId },
            select: { id: true },
          });
          if (anyOrder) {
            throw new ConflictException({
              code: 'DELIVERY_WINDOW_TIME_LOCKED',
              message:
                "This window has orders - its time can't change. Pause it and add a new window instead.",
            });
          }
          const hold = await tx.checkoutReservationSlot.findFirst({
            where: {
              deliveryWindowId: windowId,
              reservation: { expiresAt: { gt: new Date() } },
            },
          });
          if (hold) {
            throw new ConflictException({
              code: 'DELIVERY_WINDOW_HAS_ACTIVE_RESERVATION',
              message:
                'A customer is checking out on this window right now - try again in a few minutes',
            });
          }
          if (!existing.pausedAt) {
            const states = await loadSlotStates(tx, {
              vendorId,
              branchId,
              dates: [date],
              now: new Date(),
            });
            if (
              states.some(
                (s) =>
                  s.windowId !== windowId &&
                  !s.paused &&
                  s.startMinute < endMinute &&
                  s.endMinute > startMinute,
              )
            ) {
              throw OVERLAP();
            }
          }
        }
        if (capacityChanged && dto.capacity < existing.capacity) {
          const booked = await this.bookedOn(tx, windowId, date);
          if (dto.capacity < booked.orders.length + booked.holds) {
            throw this.capacityBelow(dto.capacity, booked, date);
          }
        }
        const updated = await tx.deliveryWindow.update({
          where: { id: windowId },
          data: { startMinute, endMinute, capacity: dto.capacity },
        });
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action:
              capacityChanged && !timeChanged
                ? 'delivery_window.capacity_changed'
                : 'delivery_window.dated_updated',
            entityType: 'DeliveryWindow',
            entityId: windowId,
            beforeState: {
              date: key(date),
              start_time: minutesToTime(existing.startMinute),
              end_time: minutesToTime(existing.endMinute),
              capacity: existing.capacity,
            },
            afterState: {
              date: key(date),
              start_time: dto.start_time,
              end_time: dto.end_time,
              capacity: updated.capacity,
              reason: dto.reason ?? null,
            },
          },
          tx,
        );
        return {
          id: windowId,
          date: key(date),
          start_time: dto.start_time,
          end_time: dto.end_time,
          capacity: updated.capacity,
        };
      });
    } catch (err) {
      if (isExclusionViolation(err)) throw OVERLAP();
      throw err;
    }
  }

  /**
   * The capacity of one window on ONE date - a dated window's own capacity,
   * or a weekly window's capacity for that date only (its date override;
   * equal to the weekly value = the override is removed). Never under what is
   * booked on that date.
   */
  @Post('windows/:windowId/date-capacity')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  async dateCapacity(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('windowId') windowId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DateCapacityDto,
    @Req() req: Request,
  ) {
    const w = await this.requireWindow(vendorId, branchId, windowId);
    const date = parseDay(dto.date);
    this.requireWritableDate(date);
    if (
      date.getUTCDay() !== w.dayOfWeek ||
      (w.serviceDate && key(w.serviceDate) !== key(date))
    ) {
      throw new ConflictException({
        code: 'INVALID_SLOT_DATE',
        message: 'This window has no slot on this date',
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await lockDeliveryWindowRow(tx, windowId);
      const booked = await this.bookedOn(tx, windowId, date);
      if (dto.capacity < booked.orders.length + booked.holds) {
        throw this.capacityBelow(dto.capacity, booked, date);
      }
      let before: number;
      if (w.serviceDate) {
        before = w.capacity;
        await tx.deliveryWindow.update({
          where: { id: windowId },
          data: { capacity: dto.capacity },
        });
      } else {
        const ex = await tx.deliveryWindowException.findUnique({
          where: { windowId_exceptionDate: { windowId, exceptionDate: date } },
        });
        if (ex && (ex.isClosed || ex.bookingStopped)) {
          throw new ConflictException({
            code: 'DATE_NOT_OPEN',
            message:
              'This window is closed or stopped on this date - reopen it first',
          });
        }
        before = ex?.capacityOverride ?? w.capacity;
        if (dto.capacity === w.capacity) {
          if (ex)
            await tx.deliveryWindowException.delete({ where: { id: ex.id } });
        } else if (ex) {
          await tx.deliveryWindowException.update({
            where: { id: ex.id },
            data: { capacityOverride: dto.capacity, reason: dto.reason },
          });
        } else {
          await tx.deliveryWindowException.create({
            data: {
              vendorId,
              windowId,
              exceptionDate: date,
              capacityOverride: dto.capacity,
              reason: dto.reason,
            },
          });
        }
      }
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'delivery_window.date_capacity_changed',
          entityType: 'DeliveryWindow',
          entityId: windowId,
          beforeState: { date: key(date), capacity: before },
          afterState: {
            date: key(date),
            capacity: dto.capacity,
            reason: dto.reason,
          },
        },
        tx,
      );
      return { window_id: windowId, date: key(date), capacity: dto.capacity };
    });
  }

  /**
   * The copy shortcut: the weekly template into 1-8 weeks from `to`, a day
   * into the date `to`, or the week from `from` into 1-8 weeks from `to`.
   * Only NEW dated windows are made; one that is over or overlaps a window
   * already live on its date is skipped (and listed).
   */
  @Post('copy')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  async copy(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CopyCalendarDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    const to = parseDay(dto.to, 'to');
    this.requireWritableDate(to);
    const weeks = dto.source === 'day' ? 1 : (dto.weeks ?? 1);
    if (dto.source !== 'template' && !dto.from) {
      throw new BadRequestException({
        code: 'COPY_SOURCE_REQUIRED',
        message: 'from is required to copy a day or a week',
      });
    }
    const from = dto.from ? parseDay(dto.from, 'from') : null;
    if (
      from &&
      Math.abs(daysFromToday(from, new Date())) > CALENDAR_FUTURE_DAYS
    ) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'This date is outside the calendar',
      });
    }
    if (
      daysFromToday(addDays(to, weeks * 7 - 1), new Date()) >
      CALENDAR_FUTURE_DAYS
    ) {
      throw new BadRequestException({
        code: 'DATE_TOO_FAR',
        message: `The calendar reaches ${CALENDAR_FUTURE_DAYS} days ahead`,
      });
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockBranch(tx, vendorId, branchId);
        await this.ensureDated(tx, vendorId, branchId, user, req);
        const items: CopyItem[] = [];
        if (dto.source === 'template') {
          const template = await tx.deliveryWindow.findMany({
            where: { vendorId, branchId, serviceDate: null, pausedAt: null },
          });
          for (let i = 0; i < weeks * 7; i += 1) {
            const d = addDays(to, i);
            for (const w of template.filter(
              (t) => t.dayOfWeek === d.getUTCDay(),
            )) {
              items.push({
                date: d,
                startMinute: w.startMinute,
                endMinute: w.endMinute,
                capacity: w.capacity,
              });
            }
          }
        } else {
          const span = dto.source === 'day' ? 1 : 7;
          const sourceDates = Array.from({ length: span }, (_, i) =>
            addDays(from!, i),
          );
          const states = await loadSlotStates(tx, {
            vendorId,
            branchId,
            dates: sourceDates,
            now: new Date(),
          });
          for (let k = 0; k < weeks; k += 1) {
            for (let i = 0; i < span; i += 1) {
              const src = key(sourceDates[i]);
              const target = addDays(to, k * 7 + i);
              for (const s of states.filter(
                (x) => x.date === src && !x.paused,
              )) {
                items.push({
                  date: target,
                  startMinute: s.startMinute,
                  endMinute: s.endMinute,
                  capacity: s.capacity,
                });
              }
            }
          }
        }
        const result = await this.copyInto(tx, vendorId, branchId, items);
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'delivery_calendar.copied',
            entityType: 'StoreBranch',
            entityId: branchId,
            afterState: {
              source: dto.source,
              from: from ? key(from) : null,
              to: key(to),
              weeks,
              created: result.created,
              skipped: result.skipped.length,
            },
          },
          tx,
        );
        return result;
      });
    } catch (err) {
      if (isExclusionViolation(err)) throw OVERLAP();
      throw err;
    }
  }
}
