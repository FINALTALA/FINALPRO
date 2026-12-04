import {
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { PICKUP_HOLD_DAYS } from './cancel-reasons';
import { customerMayReschedule } from './reschedule-eligibility';
import { deliveryStateOf } from './delivery-cycle';
import { computeAvailableSlots } from '../checkout/slot-availability.util';
import { Request } from 'express';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { BranchOrderAddressChangeService } from './branch-order-address-change.service';
import { BranchOrderCancellationService } from './branch-order-cancellation.service';
import {
  computeAmountDue,
  computeAmountRefunded,
  computeRemainingRefundable,
} from './branch-order-money.util';
import { BranchOrderRescheduleService } from './branch-order-reschedule.service';
import { BranchOrderService } from './branch-order.service';
import { CancelBranchOrderDto } from './dto/cancel-branch-order.dto';
import { ChangeBranchOrderAddressDto } from './dto/change-branch-order-address.dto';
import { ReportNotReceivedDto } from './dto/report-not-received.dto';
import { RescheduleBranchOrderDto } from './dto/reschedule-branch-order.dto';
import { FulfilmentReconciliationService } from './fulfilment-reconciliation.service';
import { editableUntil } from '../reviews/review-presenter';
import {
  SIZE_GUIDE_SNAPSHOT_SELECT,
  sizeGuideSnapshotDto,
} from '../size-guides/size-guide-snapshot';

import { deliveryAddressDto } from './delivery-address-copy';

function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60)
    .toString()
    .padStart(2, '0');
  const m = (minutes % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}

const ORDER_INCLUDE = {
  vendor: { select: { displayName: true, legalName: true, slug: true } },
  branch: { select: { name: true } },
  customerOrder: { select: { customerId: true } },
  deliveryWindow: {
    select: { dayOfWeek: true, startMinute: true, endMinute: true },
  },
  items: {
    include: {
      offerVariant: {
        select: {
          sellerSku: true,
          canonicalVariantId: true,
          vendorOffer: { select: { titleAr: true, titleEn: true } },
        },
      },
      // PD-4: the size-guide version this line was bought under.
      sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
      // PD-3: the customer's own reviews of this line (one PRODUCT, one
      // STORE at most - a deleted one stays as a tombstone).
      reviews: {
        select: {
          id: true,
          targetType: true,
          createdAt: true,
          deletedAt: true,
          moderationStatus: true,
        },
      },
    },
  },
  refunds: true,
} as const;

type ItemReviewRow = OrderRow['items'][number]['reviews'][number];

/** PD-3: what "طلباتي" shows for one review slot of a purchased line. */
function reviewSlot(r: ItemReviewRow | undefined) {
  if (!r) return null;
  const until = editableUntil(r.createdAt);
  return {
    id: r.id,
    deleted: r.deletedAt !== null,
    hidden: r.moderationStatus === 'HIDDEN',
    editable_until: until.toISOString(),
    can_edit:
      r.deletedAt === null &&
      r.moderationStatus === 'VISIBLE' &&
      until > new Date(),
  };
}

type OrderRow = Prisma.BranchOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/** «رمز استلام آمن»: the shopper sees her pickup code only while the order
 * waits to be collected - ready («جاهز»), or an older order preparing on the
 * old path (no preparation start recorded, so no «جاهز» step at all). */
export function pickupCodeVisibleToShopper(o: {
  fulfilmentMethod: string;
  status: string;
  readyAt: Date | null;
  preparationStartedAt: Date | null;
  pickupCode: string | null;
}): boolean {
  return (
    o.fulfilmentMethod === 'PICKUP' &&
    o.pickupCode !== null &&
    o.status === 'PREPARING' &&
    (o.readyAt !== null || o.preparationStartedAt === null)
  );
}

function orderDto(o: OrderRow) {
  const amountRefunded = computeAmountRefunded(o.refunds);
  const hasDeliveryFeeRefund = o.refunds.some(
    (r) => r.reason === 'DELIVERY_FEE',
  );
  return {
    id: o.id,
    vendor_id: o.vendorId,
    vendor_display_name: o.vendor.displayName ?? o.vendor.legalName,
    vendor_slug: o.vendor.slug,
    branch_id: o.branchId,
    branch_name: o.branch.name,
    status: o.status,
    // «إدارة طلبات الفرع v2» phase 2: her PICKUP order is ready at the
    // branch - a flag only (never who prepared it, the checklist or any
    // internal note)
    ready_for_pickup:
      o.fulfilmentMethod === 'PICKUP' &&
      o.status === 'PREPARING' &&
      o.readyAt !== null,
    // package C: held 7 days from «جاهز»; after that the branch checks it
    pickup_hold_until:
      o.fulfilmentMethod === 'PICKUP' &&
      o.status === 'PREPARING' &&
      o.readyAt !== null
        ? new Date(
            o.readyAt.getTime() + PICKUP_HOLD_DAYS * 86_400_000,
          ).toISOString()
        : null,
    pickup_expired:
      o.fulfilmentMethod === 'PICKUP' &&
      o.status === 'PREPARING' &&
      o.pickupExpiredAt !== null,
    fulfilment_method: o.fulfilmentMethod,
    payment_method: o.paymentMethod,
    delivery_attempt_count: o.deliveryAttemptCount,
    items: o.items.map((i) => ({
      id: i.id,
      offer_variant_id: i.offerVariantId,
      title_ar: i.offerVariant.vendorOffer.titleAr,
      title_en: i.offerVariant.vendorOffer.titleEn,
      quantity: i.quantity,
      unit_price: Number(i.unitPrice),
      cancelled_at: i.cancelledAt?.toISOString() ?? null,
      // PD-3: the purchase snapshot (null on orders placed before PD-3).
      color_label: i.colorLabelSnapshot,
      size_label: i.sizeLabelSnapshot,
      // Product colours: the colour as bought (older lines: the label above,
      // no HEX / swatch - the page falls back to the family's colour).
      color_name_ar: i.colorNameArSnapshot ?? i.colorLabelSnapshot,
      color_name_en: i.colorNameEnSnapshot,
      color_hex: i.colorHexSnapshot,
      color_swatch_url: i.colorSwatchUrlSnapshot,
      // TB-25.2: the same snapshot's taxonomy codes (additive), so the web
      // can name the colour/size in the shopper's language; the labels
      // above stay the source when a code is unknown.
      color_code: i.colorCodeSnapshot,
      size_code: i.sizeCodeSnapshot,
      // PD-4: null when no published guide applied (or the order predates PD-4).
      size_guide: sizeGuideSnapshotDto(i.sizeGuideVersionSnapshot),
      // PD-3: review eligibility and state. A product review needs the
      // listing to be matched to a canonical product.
      review: {
        eligible: o.status === 'COMPLETED' && i.cancelledAt === null,
        product_reviewable: i.offerVariant.canonicalVariantId !== null,
        product: reviewSlot(i.reviews.find((r) => r.targetType === 'PRODUCT')),
        store: reviewSlot(i.reviews.find((r) => r.targetType === 'STORE')),
      },
    })),
    // Sprint 20a (review-round requirement): subtotal/delivery_fee/
    // total are ALWAYS the original, immutable values - never
    // recomputed after a cancellation. amount_due/amount_refunded/
    // amount_refundable_remaining are computed fresh on every read
    // instead (branch-order-money.util.ts).
    subtotal: Number(o.subtotal),
    delivery_fee: o.deliveryFee !== null ? Number(o.deliveryFee) : null,
    total: Number(o.total),
    amount_due:
      o.paymentMethod === 'COD'
        ? computeAmountDue(
            o.total,
            o.items,
            hasDeliveryFeeRefund,
            o.deliveryFee,
          ).toNumber()
        : null,
    amount_refunded:
      o.paymentMethod === 'ONLINE' ? amountRefunded.toNumber() : null,
    amount_refundable_remaining:
      o.paymentMethod === 'ONLINE'
        ? computeRemainingRefundable(o.total, o.refunds).toNumber()
        : null,
    // 2026-11-25: a store cancellation with a structured reason shows the
    // shopper a fixed message for its code - never the team's own text
    cancellation_reason_code: o.cancellationReasonCode ?? null,
    cancellation_reason: o.cancellationReasonCode ? null : o.cancellationReason,
    delivery_failed_at: o.deliveryFailedAt?.toISOString() ?? null,
    slot_missed_at: o.slotMissedAt?.toISOString() ?? null,
    // «التوصيل v2»: she may choose a new time herself (reschedule-slots)
    can_reschedule: customerMayReschedule(o),
    // «التوصيل v2» (package B): where a failed delivery stands - a new time
    // may be chosen / the parcel goes back to the branch / it is back. A
    // missed hand-over is internal to the store (never shown to her).
    delivery_state: ((s) => (s === 'handover_missed' ? null : s))(
      deliveryStateOf(o),
    ),
    // the last failed attempt's reason (a code - the team's note never)
    delivery_failure_reason_code: o.deliveryFailureReasonCode ?? null,
    // the owner's decision on her «لم يصلني» report
    dispute_resolution: o.disputeResolution ?? null,
    // an OLDER online order resting after two failed attempts
    can_request_refund:
      o.status === 'DELIVERY_FAILED' &&
      o.paymentMethod === 'ONLINE' &&
      o.deliveryAttemptCount >= 2 &&
      o.returnPendingAt === null,
    cod_collected_amount:
      o.codCollectedAmount !== null ? Number(o.codCollectedAmount) : null,
    cod_collected_at: o.codCollectedAt?.toISOString() ?? null,
    scheduled_date: o.scheduledDate
      ? o.scheduledDate.toISOString().slice(0, 10)
      : null,
    delivery_window: o.deliveryWindow
      ? {
          day_of_week: o.deliveryWindow.dayOfWeek,
          start_time: minutesToTime(o.deliveryWindow.startMinute),
          end_time: minutesToTime(o.deliveryWindow.endMinute),
        }
      : null,
    // «عنوان التوصيل»: the address of THIS order as it was confirmed (or
    // changed while PLACED) - the order's own copy, never her address book
    address: deliveryAddressDto(o),
    // «رمز استلام آمن»: hers alone, and only once the order is ready to be
    // collected (or an older order preparing on the old path, which had it
    // from confirm) - never before, never after it is collected / closed
    pickup_code: pickupCodeVisibleToShopper(o) ? o.pickupCode : null,
    delivered_at: o.deliveredAt?.toISOString() ?? null,
    not_received_reported_at: o.notReceivedReportedAt?.toISOString() ?? null,
    not_received_reason: o.notReceivedReason,
    confirm_reminder_sent_at: o.confirmReminderSentAt?.toISOString() ?? null,
    created_at: o.createdAt.toISOString(),
    // Sprint 20b (FR-CART-014): the customer's own note, read back to
    // them - never internal_store_note, which this DTO must NEVER
    // include under any circumstance (staff/owner only, see
    // BranchOrdersStaffController's own ownerOrderDto/employeeOrderDto).
    customer_note: o.customerNote,
  };
}

// Sprint 11 (RB-ORD-005, RB-FUL-002): the customer's own cross-store
// Orders experience - PDR-026/§3.4's "customer sees all their
// BranchOrders across stores in one Orders experience," rendered as
// one card per BranchOrder (never merging two branches of the same
// store, matching PDR-026: "different branches never share a
// delivery/fee/status even if they belong to one store"). Every read
// and action below is scoped to THIS customer's own orders only - a
// 404, not a 403, for anything that belongs to someone else, matching
// this codebase's established ownership-check convention (e.g.
// CheckoutController's reservation ownership checks).
@Controller('customers/me/orders')
@UseGuards(SessionAuthGuard)
export class CustomerOrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly branchOrderService: BranchOrderService,
    private readonly cancellation: BranchOrderCancellationService,
    private readonly reschedule: BranchOrderRescheduleService,
    private readonly addressChange: BranchOrderAddressChangeService,
    private readonly reconciliation: FulfilmentReconciliationService,
    private readonly outbox: OutboxEventService,
  ) {}

  private async requireCustomerId(user: AuthenticatedUser): Promise<string> {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
    });
    return profile.id;
  }

  @Get()
  async list(@CurrentUser() user: AuthenticatedUser, @Req() req: Request) {
    const customerId = await this.requireCustomerId(user);

    // Sweep any of this customer's DELIVERED orders that are due a
    // reminder/auto-confirm BEFORE building the response, so the list
    // reflects fresh state - see FulfilmentReconciliationService's own
    // comment for why this is lazy, not a real scheduler.
    const candidateIds = (
      await this.prisma.branchOrder.findMany({
        where: {
          customerOrder: { customerId },
          status: 'DELIVERED',
          deliveredAt: { not: null },
        },
        select: { id: true },
      })
    ).map((o) => o.id);
    await this.reconciliation.reconcileMany(candidateIds, req.correlationId);

    const orders = await this.prisma.branchOrder.findMany({
      where: { customerOrder: { customerId } },
      orderBy: { createdAt: 'desc' },
      include: ORDER_INCLUDE,
    });
    return orders.map(orderDto);
  }

  private async requireOwnBranchOrder(
    customerId: string,
    branchOrderId: string,
  ) {
    const order = await this.prisma.branchOrder.findUnique({
      where: { id: branchOrderId },
      include: ORDER_INCLUDE,
    });
    if (!order || order.customerOrder.customerId !== customerId) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_NOT_FOUND',
        message: 'Branch order not found',
      });
    }
    return order;
  }

  // PDR-026: "The customer then confirms delivery in the Orders UI."
  // DELIVERY only - a PICKUP order's own handover already IS its
  // confirmation (see branch-order-state-machine.ts's own comment on
  // PICKED_UP -> COMPLETED), so there is nothing for the customer to
  // confirm there.
  @Post(':branchOrderId/confirm-received')
  async confirmReceived(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    await this.requireOwnBranchOrder(customerId, branchOrderId);
    // Catch up first (e.g. the 72h auto-confirm may already be due) -
    // if that already completes the order, the transition below
    // correctly rejects the now-stale confirm attempt with a clear
    // INVALID_BRANCH_ORDER_TRANSITION rather than silently no-opping.
    await this.reconciliation.reconcileMany([branchOrderId], req.correlationId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const order = await tx.branchOrder.findUniqueOrThrow({
        where: { id: branchOrderId },
      });
      if (order.fulfilmentMethod !== 'DELIVERY') {
        throw new ConflictException({
          code: 'CONFIRM_NOT_APPLICABLE',
          message: 'Only a DELIVERY order can be confirmed as received here',
        });
      }
      return this.branchOrderService.transition(
        tx,
        branchOrderId,
        'COMPLETED',
        user.id,
        req.correlationId,
      );
    });
    return { id: updated.id, status: updated.status };
  }

  // PDR-026: "A 'not received' report requires a reason and directs
  // the customer to external store contact; no in-platform dispute
  // case is created." Idempotent on a pending report: a second call
  // while one is already open simply returns the existing report
  // rather than re-notifying the owner a second time for the same
  // issue.
  @Post(':branchOrderId/report-not-received')
  async reportNotReceived(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: ReportNotReceivedDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    await this.requireOwnBranchOrder(customerId, branchOrderId);

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        {
          id: string;
          vendorId: string;
          branchId: string;
          fulfilmentMethod: string;
          status: string;
          notReceivedReportedAt: Date | null;
        }[]
      >`SELECT id, "vendorId", "branchId", "fulfilmentMethod", status, "notReceivedReportedAt"
        FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE`;
      const order = rows[0];
      if (
        !order ||
        order.fulfilmentMethod !== 'DELIVERY' ||
        order.status !== 'DELIVERED'
      ) {
        throw new ConflictException({
          code: 'REPORT_NOT_APPLICABLE',
          message:
            'Only a DELIVERY order currently awaiting confirmation can be reported not received',
        });
      }
      if (order.notReceivedReportedAt) {
        // Already reported and not yet resolved - a benign replay, not
        // a second notification.
        return {
          reported_at: order.notReceivedReportedAt.toISOString(),
          already_reported: true,
        };
      }

      const reportedAt = new Date();
      await tx.branchOrder.update({
        where: { id: branchOrderId },
        data: {
          notReceivedReportedAt: reportedAt,
          notReceivedReason: dto.reason,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.not_received_reported',
          entityType: 'BranchOrder',
          entityId: branchOrderId,
          afterState: { reason: dto.reason },
        },
        tx,
      );

      // Notify every OWNER of this vendor - an exception event, per
      // this codebase's own "owner receives exceptions, not every
      // order" convention (§3.5). Independent notification per
      // recipient, never bundled.
      const owners = await tx.vendorUser.findMany({
        where: { vendorId: order.vendorId, role: 'OWNER' },
        select: { userId: true },
      });
      for (const owner of owners) {
        await this.outbox.enqueue(
          {
            eventType: 'branch_order.not_received_reported',
            audience: 'STORE',
            payload: {
              branch_order_id: branchOrderId,
              vendor_id: order.vendorId,
              branch_id: order.branchId,
              recipient_user_id: owner.userId,
              reason: dto.reason,
            },
          },
          tx,
        );
      }

      return { reported_at: reportedAt.toISOString(), already_reported: false };
    });
  }

  /** Branch employees (ACTIVE, this branch) + every OWNER of the
   * vendor - the "branch" half of this sprint's recipient table
   * (cancellation/reschedule/refund-requested events). */
  private async notifyBranch(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const recipients = await tx.vendorUser.findMany({
      where: {
        vendorId,
        status: 'ACTIVE',
        OR: [{ role: 'OWNER' }, { role: 'BRANCH_EMPLOYEE', branchId }],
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

  // PDR-028: the customer's own pre-prep self-service cancellation -
  // the WHOLE order (every still-active item + the delivery fee, in
  // one atomic finalize - see BranchOrderCancellationService's own
  // top comment). PLACED only - once preparation starts, only staff
  // can cancel (see BranchOrdersStaffController).
  @Post(':branchOrderId/cancel')
  @UseInterceptors(IdempotencyInterceptor)
  async cancelOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: CancelBranchOrderDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['PLACED'],
      );
      const r = await this.cancellation.cancelWholeOrder(
        tx,
        locked,
        user.id,
        'CUSTOMER_REQUEST',
        dto.reason ?? null,
        req.correlationId,
      );
      await this.notifyBranch(
        tx,
        locked.vendorId,
        locked.branchId,
        'branch_order.cancelled',
        {
          branch_order_id: branchOrderId,
          vendor_id: locked.vendorId,
          branch_id: locked.branchId,
          item_id: null,
        },
      );
      return r;
    });
    return {
      id: branchOrderId,
      order_closed: result.orderClosed,
      refunded_amount: result.refundedAmount.toNumber(),
    };
  }

  // PDR-028: the customer's own pre-prep cancellation of a SINGLE
  // item. If other items remain active, the order itself is
  // untouched; if this was the last one, the whole order closes (see
  // BranchOrderCancellationService.cancelSingleItem's own comment).
  @Post(':branchOrderId/items/:itemId/cancel')
  @UseInterceptors(IdempotencyInterceptor)
  async cancelItem(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: CancelBranchOrderDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['PLACED'],
      );
      const r = await this.cancellation.cancelSingleItem(
        tx,
        locked,
        itemId,
        user.id,
        'CUSTOMER_REQUEST',
        dto.reason ?? null,
        req.correlationId,
      );
      await this.notifyBranch(
        tx,
        locked.vendorId,
        locked.branchId,
        'branch_order.cancelled',
        {
          branch_order_id: branchOrderId,
          vendor_id: locked.vendorId,
          branch_id: locked.branchId,
          item_id: itemId,
        },
      );
      return r;
    });
    return {
      id: branchOrderId,
      item_id: itemId,
      order_closed: result.orderClosed,
      refunded_amount: result.refundedAmount.toNumber(),
    };
  }

  /**
   * «التوصيل v2»: the times she can choose from when she reschedules - the
   * branch's OPEN slots of the next seven days (the same rule as checkout),
   * never counting this order itself. Nothing is held by reading it.
   */
  @Get(':branchOrderId/reschedule-slots')
  async rescheduleSlots(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
  ) {
    const customerId = await this.requireCustomerId(user);
    const order = await this.requireOwnBranchOrder(customerId, branchOrderId);
    if (!customerMayReschedule(order)) {
      throw new ConflictException({
        code: 'RESCHEDULE_NOT_APPLICABLE',
        message: 'This order is not currently eligible for rescheduling',
      });
    }
    const slots = await computeAvailableSlots(
      this.prisma,
      order.vendorId,
      order.branchId,
      new Date(),
      undefined,
      order.id,
    );
    return {
      current: {
        delivery_window_id: order.deliveryWindowId,
        scheduled_date: order.scheduledDate
          ? order.scheduledDate.toISOString().slice(0, 10)
          : null,
      },
      slots: slots.map((s) => ({
        delivery_window_id: s.deliveryWindowId,
        date: s.date,
        day_of_week: s.dayOfWeek,
        start_time: s.startTime,
        end_time: s.endTime,
      })),
    };
  }

  // PDR-025/027: the customer's own reschedule, usable in both
  // triggers - a PLACED/PREPARING order past its slot deadline
  // (slotMissedAt set), or a DELIVERY_FAILED order at its first
  // (only) reschedulable attempt. See BranchOrderRescheduleService's
  // own comment for the full lock/capacity mechanics.
  @Post(':branchOrderId/reschedule')
  @UseInterceptors(IdempotencyInterceptor)
  async rescheduleOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: RescheduleBranchOrderDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['PLACED', 'PREPARING', 'DELIVERY_FAILED'],
      );
      if (
        locked.status === 'DELIVERY_FAILED' &&
        locked.deliveryAttemptCount >= 2
      ) {
        throw new ConflictException({
          code: 'RESCHEDULE_WINDOW_CLOSED',
          message:
            'Rescheduling is no longer available after a second failed delivery attempt',
        });
      }
      // «التوصيل v2»: one rule with her order DTO and the slot list (a ready
      // order that missed its hand-over is the store's to arrange; an order
      // waiting for its parcel cannot be moved)
      if (!customerMayReschedule(locked)) {
        throw new ConflictException({
          code: 'RESCHEDULE_NOT_APPLICABLE',
          message: 'This order is not currently eligible for rescheduling',
        });
      }
      const outcome = await this.reschedule.reschedule(
        tx,
        locked,
        dto.delivery_window_id,
        dto.scheduled_date,
        user.id,
        req.correlationId,
        {
          trigger:
            locked.status === 'DELIVERY_FAILED'
              ? 'DELIVERY_FAILED'
              : 'SLOT_MISSED',
          byRole: 'CUSTOMER',
          byUserId: user.id,
        },
      );
      // «التوصيل v2»: the order's timeline shows her new time
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.rescheduled_by_customer',
          entityType: 'BranchOrder',
          entityId: locked.id,
          beforeState: {
            scheduled_date:
              locked.scheduledDate?.toISOString().slice(0, 10) ?? null,
          },
          afterState: {
            scheduled_date: outcome.scheduledDate.toISOString().slice(0, 10),
            trigger:
              locked.status === 'DELIVERY_FAILED'
                ? 'DELIVERY_FAILED'
                : 'SLOT_MISSED',
          },
        },
        tx,
      );
      await this.notifyBranch(
        tx,
        locked.vendorId,
        locked.branchId,
        'branch_order.rescheduled',
        {
          branch_order_id: branchOrderId,
          vendor_id: locked.vendorId,
          branch_id: locked.branchId,
        },
      );
      return outcome;
    });
    return {
      id: branchOrderId,
      delivery_window_id: result.deliveryWindowId,
      scheduled_date: result.scheduledDate.toISOString().slice(0, 10),
    };
  }

  // Sprint 22 (PDR-029): "before preparation only" - PLACED, never
  // PREPARING (unlike reschedule() above, which also allows a slot-
  // missed PREPARING order). Lock order: BranchOrder (lockAndRequireOwnStatus,
  // above) -> the CURRENT delivery window (defensive re-lock,
  // BranchOrderAddressChangeService's own first step) -> the NEW
  // address row (explicit SELECT ... FOR UPDATE inside that same
  // service call) - never a bare findUnique for either.
  @Post(':branchOrderId/change-address')
  @UseInterceptors(IdempotencyInterceptor)
  async changeAddress(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: ChangeBranchOrderAddressDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['PLACED'],
      );
      return this.addressChange.changeAddress(
        tx,
        locked,
        customerId,
        dto.address_id,
        user.id,
        req.correlationId,
      );
    });
    if (outcome.kind === 'unsupported') {
      throw new ConflictException({
        code: 'ADDRESS_CHANGE_UNSUPPORTED',
        message:
          'This address cannot be used for this order - cancel, convert to pickup, or try another address',
        // HttpExceptionFilter's response envelope only reads
        // code/message/details from a thrown exception body - any
        // other top-level field is silently dropped, so the
        // structured reason/allowed_actions must live inside details.
        details: [
          {
            reason: outcome.reason,
            allowed_actions: [
              'cancel',
              'convert_to_pickup',
              'retry_with_another_address',
            ],
          },
        ],
      });
    }
    return { id: branchOrderId, address_id: outcome.addressId };
  }

  // Sprint 22 (PDR-029): the customer's own explicit choice once
  // change-address above reports ADDRESS_CHANGE_UNSUPPORTED - never
  // triggered automatically by this controller itself.
  @Post(':branchOrderId/change-address/convert-to-pickup')
  @UseInterceptors(IdempotencyInterceptor)
  async convertToPickup(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['PLACED'],
      );
      const result = await this.addressChange.convertToPickup(
        tx,
        locked,
        user.id,
        req.correlationId,
      );
      await this.notifyBranch(
        tx,
        locked.vendorId,
        locked.branchId,
        'branch_order.converted_to_pickup',
        {
          branch_order_id: branchOrderId,
          vendor_id: locked.vendorId,
          branch_id: locked.branchId,
        },
      );
      return result;
    });
    // «رمز استلام آمن»: no code yet - it is issued when the order is ready
    return { id: branchOrderId, fulfilment_method: updated.fulfilmentMethod };
  }

  // PDR-027: after a second failed delivery attempt (ONLINE only),
  // the customer may request a refund - staff/owner approval is the
  // only way out from here (see BranchOrdersStaffController.approveRefund).
  @Post(':branchOrderId/request-refund')
  @UseInterceptors(IdempotencyInterceptor)
  async requestRefund(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockAndRequireOwnStatus(
        tx,
        customerId,
        branchOrderId,
        ['DELIVERY_FAILED'],
      );
      // «التوصيل v2»: only an OLDER order already resting here (no parcel
      // return recorded or awaited) - a new one is closed by the store once
      // its parcel is back
      if (
        locked.paymentMethod !== 'ONLINE' ||
        locked.deliveryAttemptCount < 2 ||
        locked.returnPendingAt !== null
      ) {
        throw new ConflictException({
          code: 'REFUND_REQUEST_NOT_APPLICABLE',
          message:
            'A refund request is only available for an ONLINE order after a second failed delivery attempt',
        });
      }
      await this.branchOrderService.transition(
        tx,
        branchOrderId,
        'REFUND_REQUESTED',
        user.id,
        req.correlationId,
      );
      await this.notifyBranch(
        tx,
        locked.vendorId,
        locked.branchId,
        'branch_order.refund_requested',
        {
          branch_order_id: branchOrderId,
          vendor_id: locked.vendorId,
          branch_id: locked.branchId,
        },
      );
    });
    return { id: branchOrderId, status: 'REFUND_REQUESTED' };
  }

  /** Shared lock+ownership+status-eligibility check for every write
   * endpoint above - 404 on a non-owned order (BOLA convention), 409
   * INVALID_BRANCH_ORDER_TRANSITION-shaped on an ineligible status
   * (never a silent no-op). */
  private async lockAndRequireOwnStatus(
    tx: Prisma.TransactionClient,
    customerId: string,
    branchOrderId: string,
    allowedStatuses: string[],
  ) {
    await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE`;
    const order = await tx.branchOrder.findUnique({
      where: { id: branchOrderId },
      include: { customerOrder: { select: { customerId: true } } },
    });
    if (!order || order.customerOrder.customerId !== customerId) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_NOT_FOUND',
        message: 'Branch order not found',
      });
    }
    if (!allowedStatuses.includes(order.status)) {
      throw new ConflictException({
        code: 'INVALID_BRANCH_ORDER_TRANSITION',
        message: `This action is not available while the order is ${order.status}`,
      });
    }
    return order;
  }
}
