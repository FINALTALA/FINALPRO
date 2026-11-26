import {
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
  Body,
} from '@nestjs/common';
import { Request } from 'express';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { computeAvailableSlots } from '../checkout/slot-availability.util';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { assertNotOwnBranchOrder } from '../common/self-decision.util';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import { BranchOrderCancellationService } from './branch-order-cancellation.service';
import { BranchOrderRescheduleService } from './branch-order-reschedule.service';
import { BranchOrderService } from './branch-order.service';
import {
  ParcelReturnedDto,
  ResolveDeliveryDisputeDto,
  StoreRescheduleDto,
} from './dto/delivery-cycle.dto';
import { OrderActorContextInterceptor } from './order-actor-context.interceptor';

type StoreRole = 'OWNER' | 'BRANCH_EMPLOYEE';

/**
 * «التوصيل v2 - دورة التوصيل بعد الإرسال للناقل» (package B): what the store
 * does with a delivery order after the courier - choose a new time after
 * contacting the shopper, record «عاد الطرد إلى الفرع», close a returned
 * online order (owner), and decide a «لم يصلني» report (owner). No courier
 * company, tracking or delivery code; no order's time changes without one of
 * these explicit decisions; stock and money move only once the parcel is
 * back. Every action: the branch check (404), an employee never on her own
 * order (403 OWN_ORDER_FORBIDDEN), the order row locked, audited with the
 * actor snapshot (OrderActorContextInterceptor).
 */
@Controller('vendors/:vendorId')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
@UseInterceptors(OrderActorContextInterceptor)
export class BranchOrderDeliveryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly branchOrderService: BranchOrderService,
    private readonly cancellation: BranchOrderCancellationService,
    private readonly reschedule: BranchOrderRescheduleService,
    private readonly outbox: OutboxEventService,
  ) {}

  private role(req: Request): StoreRole {
    return (req.vendorMembership?.role ?? 'BRANCH_EMPLOYEE') as StoreRole;
  }

  /** The branch check, then «not on her own order» for an employee. */
  private async requireActionable(
    vendorId: string,
    branchId: string,
    branchOrderId: string,
    req: Request,
    user: AuthenticatedUser,
  ) {
    const o = await this.prisma.branchOrder.findUnique({
      where: { id: branchOrderId },
      select: {
        id: true,
        vendorId: true,
        branchId: true,
        customerOrder: { select: { customer: { select: { userId: true } } } },
      },
    });
    if (!o || o.vendorId !== vendorId || o.branchId !== branchId) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_NOT_FOUND',
        message: 'Branch order not found for this branch',
      });
    }
    if (
      this.role(req) === 'BRANCH_EMPLOYEE' &&
      o.customerOrder.customer.userId === user.id
    ) {
      throw new ForbiddenException({
        code: 'OWN_ORDER_FORBIDDEN',
        message:
          'You placed this order - another member of the team must handle it',
      });
    }
    return o.customerOrder.customer.userId;
  }

  private async lockOrder(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${id} FOR UPDATE`;
    return tx.branchOrder.findUniqueOrThrow({ where: { id } });
  }

  private async notify(
    tx: Prisma.TransactionClient,
    audience: 'CUSTOMER' | 'STORE',
    eventType: string,
    o: { id: string; vendorId: string; branchId: string },
    recipients: string[],
  ) {
    for (const r of recipients) {
      await this.outbox.enqueue(
        {
          eventType,
          audience,
          payload: {
            branch_order_id: o.id,
            vendor_id: o.vendorId,
            branch_id: o.branchId,
            recipient_user_id: r,
          },
        },
        tx,
      );
    }
  }

  private async branchTeam(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    exceptUserId: string,
  ): Promise<string[]> {
    const rows = await tx.vendorUser.findMany({
      where: {
        vendorId,
        status: 'ACTIVE',
        OR: [{ role: 'OWNER' }, { role: 'BRANCH_EMPLOYEE', branchId }],
        userId: { not: exceptUserId },
      },
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }

  /**
   * Which store reschedule applies now (null = none):
   *   DELIVERY_FAILED - after the FIRST failed attempt, not waiting for the
   *     parcel - the OWNER, after contacting the shopper;
   *   HANDOVER_MISSED / SLOT_MISSED - a delivery order not sent when its
   *     window started - the owner or the branch team.
   */
  private storeTrigger(o: {
    status: string;
    fulfilmentMethod: string;
    deliveryAttemptCount: number;
    returnPendingAt: Date | null;
    handoverMissedAt: Date | null;
    slotMissedAt: Date | null;
  }): 'DELIVERY_FAILED' | 'HANDOVER_MISSED' | 'SLOT_MISSED' | null {
    if (o.fulfilmentMethod !== 'DELIVERY') return null;
    if (o.status === 'DELIVERY_FAILED') {
      return o.deliveryAttemptCount < 2 && !o.returnPendingAt
        ? 'DELIVERY_FAILED'
        : null;
    }
    if (o.status === 'PLACED' || o.status === 'PREPARING') {
      if (o.handoverMissedAt) return 'HANDOVER_MISSED';
      if (o.slotMissedAt) return 'SLOT_MISSED';
    }
    return null;
  }

  private assertMayReschedule(
    trigger: ReturnType<BranchOrderDeliveryController['storeTrigger']>,
    role: StoreRole,
  ) {
    if (!trigger) {
      throw new ConflictException({
        code: 'RESCHEDULE_NOT_APPLICABLE',
        message: 'This order is not waiting for a new delivery time',
      });
    }
    if (trigger === 'DELIVERY_FAILED' && role !== 'OWNER') {
      throw new ForbiddenException({
        code: 'RESCHEDULE_OWNER_ONLY',
        message:
          'After a failed delivery the owner arranges the new time with the customer',
      });
    }
  }

  /** The open times of the next seven days the store may move this order to. */
  @Get('branches/:branchId/orders/:branchOrderId/reschedule-slots')
  async rescheduleSlots(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireActionable(vendorId, branchId, branchOrderId, req, user);
    const o = await this.prisma.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
    });
    this.assertMayReschedule(this.storeTrigger(o), this.role(req));
    const slots = await computeAvailableSlots(
      this.prisma,
      vendorId,
      branchId,
      new Date(),
      undefined,
      o.id,
    );
    return {
      slots: slots.map((s) => ({
        delivery_window_id: s.deliveryWindowId,
        date: s.date,
        day_of_week: s.dayOfWeek,
        start_time: s.startTime,
        end_time: s.endTime,
      })),
    };
  }

  /**
   * A new delivery time chosen by the store after contacting the shopper.
   * Recorded (previous + new slot, why, who, note) and the shopper is told.
   * A failed order goes back to «أُرسل للناقل» for the new attempt - it is
   * never prepared again from scratch.
   */
  @Post('branches/:branchId/orders/:branchOrderId/reschedule')
  @UseInterceptors(IdempotencyInterceptor)
  async storeReschedule(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: StoreRescheduleDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const customerUserId = await this.requireActionable(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const role = this.role(req);
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lockOrder(tx, branchOrderId);
      const trigger = this.storeTrigger(o);
      this.assertMayReschedule(trigger, role);
      const before = {
        delivery_window_id: o.deliveryWindowId,
        scheduled_date: o.scheduledDate?.toISOString().slice(0, 10) ?? null,
        status: o.status,
      };
      const r = await this.reschedule.reschedule(
        tx,
        o,
        dto.delivery_window_id,
        dto.scheduled_date,
        user.id,
        req.correlationId,
        { trigger: trigger!, byRole: role, byUserId: user.id, note: dto.note },
      );
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.rescheduled_by_store',
          entityType: 'BranchOrder',
          entityId: o.id,
          beforeState: before,
          afterState: {
            delivery_window_id: r.deliveryWindowId,
            scheduled_date: r.scheduledDate.toISOString().slice(0, 10),
            trigger,
            note: dto.note,
            role,
            branch_id: branchId,
          },
        },
        tx,
      );
      await this.notify(
        tx,
        'CUSTOMER',
        'branch_order.rescheduled_by_store',
        o,
        [customerUserId],
      );
      return {
        id: o.id,
        delivery_window_id: r.deliveryWindowId,
        scheduled_date: r.scheduledDate.toISOString().slice(0, 10),
      };
    });
  }

  /**
   * «عاد الطرد إلى الفرع»: the parcel of an order waiting for it is really
   * back (owner or the branch team; who, when, a note). Once only. A COD
   * order then closes - cancelled and restocked by the existing primitive; an
   * online order waits for the OWNER's close (a money decision: refund).
   */
  @Post('branches/:branchId/orders/:branchOrderId/parcel-returned')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async parcelReturned(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: ParcelReturnedDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const customerUserId = await this.requireActionable(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const role = this.role(req);
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lockOrder(tx, branchOrderId);
      if (o.status !== 'DELIVERY_FAILED' || !o.returnPendingAt) {
        throw new ConflictException({
          code: 'PARCEL_NOT_EXPECTED',
          message: 'This order is not waiting for its parcel to come back',
        });
      }
      if (o.parcelReturnedAt) {
        throw new ConflictException({
          code: 'PARCEL_ALREADY_RETURNED',
          message: 'The parcel of this order was already recorded back',
        });
      }
      const at = new Date();
      await tx.branchOrder.update({
        where: { id: o.id },
        data: {
          parcelReturnedAt: at,
          parcelReturnedByRole: role,
          parcelReturnedNote: dto.note,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.parcel_returned',
          entityType: 'BranchOrder',
          entityId: o.id,
          afterState: {
            note: dto.note,
            role,
            branch_id: branchId,
            payment_method: o.paymentMethod,
            return_pending_reason: o.returnPendingReason,
          },
        },
        tx,
      );
      if (o.paymentMethod !== 'COD') {
        return {
          id: o.id,
          status: o.status,
          closed: false,
          owner_required: true,
        };
      }
      const result = await this.cancellation.finalizeAfterParcelReturn(
        tx,
        o,
        user.id,
        o.returnPendingReason,
        req.correlationId,
      );
      await this.notify(tx, 'CUSTOMER', 'branch_order.cancelled', o, [
        customerUserId,
      ]);
      return {
        id: o.id,
        status: 'CANCELLED',
        closed: result.orderClosed,
        owner_required: false,
      };
    });
  }

  /**
   * The OWNER closes an ONLINE order whose parcel is back: items + delivery
   * fee refunded (a ledger row - no gateway call), restocked, REFUNDED. Never
   * on her own order (TB-27: no money decision on one's own order).
   */
  @Post('branches/:branchId/orders/:branchOrderId/close-returned')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @UseInterceptors(IdempotencyInterceptor)
  async closeReturned(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const customerUserId = await this.requireActionable(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lockOrder(tx, branchOrderId);
      if (
        o.status !== 'DELIVERY_FAILED' ||
        !o.parcelReturnedAt ||
        o.paymentMethod !== 'ONLINE'
      ) {
        throw new ConflictException({
          code: 'RETURNED_ORDER_NOT_CLOSABLE',
          message:
            'Only an online order whose parcel is back can be closed and refunded here',
        });
      }
      await assertNotOwnBranchOrder(tx, o.id, user.id);
      const result = await this.cancellation.finalizeAfterParcelReturn(
        tx,
        o,
        user.id,
        o.returnPendingReason,
        req.correlationId,
      );
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.returned_order_closed',
          entityType: 'BranchOrder',
          entityId: o.id,
          afterState: {
            refunded_amount: result.refundedAmount.toNumber(),
            branch_id: branchId,
          },
        },
        tx,
      );
      await this.notify(tx, 'CUSTOMER', 'branch_order.refund_approved', o, [
        customerUserId,
      ]);
      return {
        id: o.id,
        status: 'REFUNDED',
        refunded_amount: result.refundedAmount.toNumber(),
      };
    });
  }

  /**
   * The OWNER decides an open «لم يصلني» report - it never changed the status
   * or the stock by itself:
   *   CONFIRM_DELIVERED       - it was delivered: the order completes;
   *   REREQUEST_CONFIRMATION  - ask the shopper again (the 72h clock restarts);
   *   NOT_DELIVERED           - it was not: the order waits for its parcel
   *                             (cash recorded at «تم التوصيل» is cleared).
   */
  @Post('branches/:branchId/orders/:branchOrderId/delivery-dispute')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @UseInterceptors(IdempotencyInterceptor)
  async resolveDispute(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: ResolveDeliveryDisputeDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const customerUserId = await this.requireActionable(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lockOrder(tx, branchOrderId);
      if (
        o.status !== 'DELIVERED' ||
        o.fulfilmentMethod !== 'DELIVERY' ||
        !o.notReceivedReportedAt
      ) {
        throw new ConflictException({
          code: 'NO_PENDING_NOT_RECEIVED_REPORT',
          message: 'There is no open "not received" report to resolve',
        });
      }
      const at = new Date();
      let status: string = o.status;
      if (dto.resolution === 'CONFIRM_DELIVERED') {
        const r = await this.branchOrderService.transition(
          tx,
          o.id,
          'COMPLETED',
          user.id,
          req.correlationId,
          { disputeResolution: 'CONFIRMED_DELIVERED', disputeResolvedAt: at },
        );
        status = r.status;
      } else if (dto.resolution === 'REREQUEST_CONFIRMATION') {
        await tx.branchOrder.update({
          where: { id: o.id },
          data: {
            deliveredAt: at,
            notReceivedReportedAt: null,
            notReceivedReason: null,
            confirmReminderSentAt: null,
            disputeResolution: 'REREQUESTED',
            disputeResolvedAt: at,
          },
        });
        await this.notify(
          tx,
          'CUSTOMER',
          'branch_order.confirm_rerequested',
          o,
          [customerUserId],
        );
      } else {
        const r = await this.branchOrderService.transition(
          tx,
          o.id,
          'DELIVERY_FAILED',
          user.id,
          req.correlationId,
          {
            returnPendingAt: at,
            returnPendingReason: 'NOT_DELIVERED',
            disputeResolution: 'NOT_DELIVERED',
            disputeResolvedAt: at,
            // nothing reached her: the delivery and the cash recorded at
            // «تم التوصيل» no longer stand (audited before / after below)
            deliveredAt: null,
            codCollectedAmount: null,
            codCollectedAt: null,
          },
        );
        status = r.status;
        await this.notify(
          tx,
          'STORE',
          'branch_order.return_pending',
          o,
          await this.branchTeam(tx, vendorId, branchId, customerUserId),
        );
      }
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.dispute_resolved',
          entityType: 'BranchOrder',
          entityId: o.id,
          beforeState: {
            status: o.status,
            delivered_at: o.deliveredAt?.toISOString() ?? null,
            cod_collected_amount:
              o.codCollectedAmount !== null
                ? Number(o.codCollectedAmount)
                : null,
            not_received_reason: o.notReceivedReason,
          },
          afterState: {
            resolution: dto.resolution,
            note: dto.note,
            status,
            branch_id: branchId,
          },
        },
        tx,
      );
      if (dto.resolution !== 'REREQUEST_CONFIRMATION') {
        await this.notify(tx, 'CUSTOMER', 'branch_order.dispute_resolved', o, [
          customerUserId,
        ]);
      }
      return { id: o.id, status, resolution: dto.resolution };
    });
  }
}
