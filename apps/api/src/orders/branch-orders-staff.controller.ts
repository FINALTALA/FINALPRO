import {
  BadRequestException,
  HttpException,
  HttpStatus,
  HttpCode,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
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
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import { BranchOrderCancellationService } from './branch-order-cancellation.service';
import { BranchOrderDelayService } from './branch-order-delay.service';
import { EMPLOYEE_CANCEL_REASON_CODES, NOT_COLLECTED } from './cancel-reasons';
import { delayDueAtFor } from './order-delay-deadline';

/** 2026-11-25: the pickup-code guessing guard - wrong codes in a row before
 * the hand-over of that order is locked, and for how long. */
export const PICKUP_CODE_MAX_ATTEMPTS = 5;
export const PICKUP_CODE_LOCK_MINUTES = 15;
class WrongPickupCode extends Error {}
import { computeAmountDue } from './branch-order-money.util';
import { BranchOrderService } from './branch-order.service';
import {
  assertReadyIfRequired,
  BranchOrderPrepService,
  PREP_ITEM_KEYS,
  PrepActor,
  PrepItemKey,
} from './branch-order-prep.service';
import { MarkDeliveryFailedDto } from './dto/mark-delivery-failed.dto';
import { MarkDeliveredDto } from './dto/delivery-cycle.dto';
import { FAILURE_OTHER_NOTE_MIN } from './delivery-cycle';
import { PickupHandoverDto } from './dto/pickup-handover.dto';
import { PrepCheckDto } from './dto/prep-check.dto';
import { RecordDelayReasonDto } from './dto/record-delay-reason.dto';
import { StaffCancelBranchOrderDto } from './dto/staff-cancel-branch-order.dto';
import { UpdateInternalOrderNoteDto } from './dto/update-internal-order-note.dto';
import { FulfilmentReconciliationService } from './fulfilment-reconciliation.service';
import { OrderActorContextInterceptor } from './order-actor-context.interceptor';
import {
  assertNotOwnBranchOrder,
  auditSelfFulfilment,
} from '../common/self-decision.util';
import { pickupCodeMatches } from './pickup-code.util';
import { shownPhone } from '../common/account-erasure';

interface BranchOrderRow {
  id: string;
  status: string;
  fulfilmentMethod: string;
  paymentMethod: string;
  total: unknown;
  deliveryFee: unknown;
  createdAt: Date;
  deliveredAt: Date | null;
  notReceivedReportedAt: Date | null;
  notReceivedReason: string | null;
  cancellationReason: string | null;
  codCollectedAmount: unknown;
  codCollectedAt: Date | null;
  customerNote: string | null;
  internalStoreNote: string | null;
  items: { unitPrice: unknown; quantity: number; cancelledAt: Date | null }[];
  refunds: { amount: unknown; reason: string }[];
  customerOrder: {
    customer: { displayName: string | null; user: { phone: string } };
  };
}

// Owner-facing DTO - a wider surface within the owner's own authority
// (PDR-009: "the owner controls ... all store inventory/orders").
// Sprint 11 (RB-FUL-002): delivered_at/not_received_* added - the
// owner needs to know a report is pending in order to resolve it
// externally and re-request confirmation (PDR-026). Never added to
// employeeOrderDto below - not part of the agreed minimal employee
// surface.
function ownerOrderDto(o: BranchOrderRow) {
  const hasDeliveryFeeRefund = o.refunds.some(
    (r) => r.reason === 'DELIVERY_FEE',
  );
  return {
    id: o.id,
    status: o.status,
    fulfilment_method: o.fulfilmentMethod,
    payment_method: o.paymentMethod,
    total: Number(o.total),
    created_at: o.createdAt.toISOString(),
    customer_name: o.customerOrder.customer.displayName,
    customer_phone: shownPhone(o.customerOrder.customer.user.phone),
    // 2026-11-22 (approved policy): the raw pickup code is never sent to the
    // store - owner or employee. Only the order's own shopper sees it
    // (checkout / customers/me/orders); the staff hand-over checks it.
    delivered_at: o.deliveredAt?.toISOString() ?? null,
    not_received_reported_at: o.notReceivedReportedAt?.toISOString() ?? null,
    not_received_reason: o.notReceivedReason,
    cancellation_reason: o.cancellationReason,
    cod_collected_amount:
      o.codCollectedAmount !== null ? Number(o.codCollectedAmount) : null,
    cod_collected_at: o.codCollectedAt?.toISOString() ?? null,
    amount_due:
      o.paymentMethod === 'COD'
        ? computeAmountDue(
            o.total,
            o.items,
            hasDeliveryFeeRefund,
            o.deliveryFee,
          ).toNumber()
        : null,
    // Sprint 20b (FR-CART-014): both notes are staff-visible - never
    // sent to the customer's own order DTO (customer-orders.controller.ts
    // exposes customer_note only, never internal_store_note).
    customer_note: o.customerNote,
    internal_store_note: o.internalStoreNote,
  };
}

// Codex review round 2 on commit d0ea80d: RB-ORD-004's own wording is
// explicit - "staff view limited to name/phone/code, no address" - and
// the previous single shared DTO gave a BRANCH_EMPLOYEE the SAME wide
// surface as the owner (status/total/payment_method/created_at), well
// beyond what that requirement names.
//
// Codex review round 4 on commit 95a8430 (fix #3): `id` was removed
// entirely - at the time, this list was read-only, so `id` served no
// purpose beyond a React key, which the frontend can construct another
// way.
//
// Sprint 11 (RB-FUL-002, PDR-009): that reasoning no longer holds -
// PDR-009 grants an employee real authority over "the assigned
// branch's orders," and this sprint gives them actual actions to take
// (start preparation, mark sent, mark delivered, pickup handover).
// None of those actions are possible without a way to target a
// SPECIFIC order, and none can be shown/hidden sensibly without
// knowing its current status and fulfilment method - so `id`, `status`
// and `fulfilment_method` are restored here as a genuine functional
// requirement of this sprint's own scope, not a React-key convenience.
// `total`, `payment_method`, `created_at`, and address stay excluded -
// nothing in this sprint's actions needs them, and PDR-009's "cannot
// edit ... another branch" boundary is unaffected (VendorMembershipGuard
// still scopes every action to the employee's own assigned branch).
//
// Codex review on commit f940a80: the employee's own orders page
// showed a "re-request confirmation" button on every DELIVERED order,
// even though the backend only accepts that action when a "not
// received" report is actually open - confusing, and only discoverable
// by clicking it and getting a 409. `has_open_not_received_report` is
// the minimum operational signal to gate that button correctly - a
// plain boolean, never the report's timestamp or reason text, which
// stay owner-only (not_received_reported_at/not_received_reason above).
// Sprint 20a (review-round requirement): `payment_method` and
// `amount_due` are added here too - excluding `total`/`payment_method`
// made sense when nothing in the employee's own action set needed
// them, but COD collection (now folded into mark-delivered/pickup-
// handover) genuinely cannot happen without the employee knowing it IS
// a COD order and exactly how much to collect. `total` itself (the
// ORIGINAL, pre-cancellation value) stays excluded - amount_due is the
// only money figure exposed here, same minimal-surface principle as
// before, just updated for what this sprint's own actions need.
function employeeOrderDto(o: BranchOrderRow) {
  const hasDeliveryFeeRefund = o.refunds.some(
    (r) => r.reason === 'DELIVERY_FEE',
  );
  return {
    id: o.id,
    status: o.status,
    fulfilment_method: o.fulfilmentMethod,
    payment_method: o.paymentMethod,
    customer_name: o.customerOrder.customer.displayName,
    customer_phone: shownPhone(o.customerOrder.customer.user.phone),
    // 2026-11-22: no raw pickup code for the store (see ownerOrderDto)
    has_open_not_received_report: o.notReceivedReportedAt !== null,
    amount_due:
      o.paymentMethod === 'COD'
        ? computeAmountDue(
            o.total,
            o.items,
            hasDeliveryFeeRefund,
            o.deliveryFee,
          ).toNumber()
        : null,
    cod_collected_amount:
      o.codCollectedAmount !== null ? Number(o.codCollectedAmount) : null,
    // Sprint 20b (FR-CART-014): same reasoning as ownerOrderDto's own
    // comment - both notes are operationally necessary for whoever is
    // actually fulfilling the order, not an owner-only extra.
    customer_note: o.customerNote,
    internal_store_note: o.internalStoreNote,
  };
}

const ORDER_INCLUDE = {
  customerOrder: {
    select: {
      customer: {
        select: { displayName: true, user: { select: { phone: true } } },
      },
    },
  },
  items: { select: { unitPrice: true, quantity: true, cancelledAt: true } },
  refunds: { select: { amount: true, reason: true } },
} as const;

// Sprint 10 (RB-ORD-004, PDR-009): a minimal, READ-ONLY order list for
// branch staff/owners.
// Sprint 11 (RB-FUL-002, PDR-009/025/026): now also the branch/owner
// fulfilment-action surface - start preparation, mark sent, mark
// delivered, complete a pickup handover, and re-request confirmation
// after resolving a "not received" report externally. Every action
// below is available to BOTH an OWNER (vendor-wide) and a
// BRANCH_EMPLOYEE (their own assigned branch only, per PDR-009's
// general "an employee controls only the assigned branch's orders") -
// VendorMembershipGuard enforces the branch match from :branchId, and
// every handler additionally re-verifies the SPECIFIC :branchOrderId
// actually belongs to this vendor/branch (the guard only checks the
// route params, never the resource itself - skipping this check would
// be a real BOLA hole: a crafted :branchOrderId for a different
// vendor/branch, called under one's own legitimate vendorId/branchId
// route params, must still 404).
@Controller('vendors/:vendorId')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
// 2026-11-22: every branch-order audit row these actions write also keeps
// the actor's role, branch and name at that moment (the order's timeline).
@UseInterceptors(OrderActorContextInterceptor)
export class BranchOrdersStaffController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly branchOrderService: BranchOrderService,
    private readonly cancellation: BranchOrderCancellationService,
    private readonly reconciliation: FulfilmentReconciliationService,
    private readonly outbox: OutboxEventService,
    private readonly prep: BranchOrderPrepService,
    private readonly delays: BranchOrderDelayService,
  ) {}

  /** The acting person and their store role (from VendorMembershipGuard). */
  private prepActor(req: Request, user: AuthenticatedUser): PrepActor {
    return {
      userId: user.id,
      role:
        req.vendorMembership?.role === 'BRANCH_EMPLOYEE'
          ? 'BRANCH_EMPLOYEE'
          : 'OWNER',
    };
  }

  // PDR-009: "An employee controls only the assigned branch's orders."
  // VendorMembershipGuard itself already 403s a BRANCH_EMPLOYEE whose
  // own membership.branchId doesn't match this route's :branchId - the
  // same guard behavior every other per-branch route in this codebase
  // already relies on (e.g. DeliveryWindowsController). An OWNER has no
  // such restriction and may view any of their own vendor's branches -
  // and, reaching this same route, still gets the WIDER owner DTO
  // (role-conditional response shape, not a separate endpoint).
  @Get('branches/:branchId/orders')
  async listForBranch(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Req() req: Request,
  ) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    await this.sweepDelivered({ vendorId, branchId }, req.correlationId);
    const orders = await this.prisma.branchOrder.findMany({
      where: { vendorId, branchId },
      orderBy: { createdAt: 'desc' },
      include: ORDER_INCLUDE,
    });
    const isEmployee = req.vendorMembership?.role === 'BRANCH_EMPLOYEE';
    // Two genuinely different response shapes now (the employee DTO
    // carries has_open_not_received_report, the owner DTO carries the
    // full timestamp/reason instead) - branching the whole .map() call,
    // rather than selecting between the two functions for one shared
    // .map(), keeps each one's own return type exact instead of
    // TypeScript widening it to their intersection.
    if (isEmployee) {
      return orders.map(employeeOrderDto);
    }
    return orders.map(ownerOrderDto);
  }

  // PDR-009: "The owner controls ... all store inventory/orders."
  // Owner-only, all branches of this vendor at once - a convenience on
  // top of the per-branch endpoint above, not a separate authorization
  // model.
  @Get('orders')
  @RequireVendorRole('OWNER')
  async listForVendor(
    @Param('vendorId') vendorId: string,
    @Req() req: Request,
  ) {
    await this.sweepDelivered({ vendorId }, req.correlationId);
    const orders = await this.prisma.branchOrder.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
      include: ORDER_INCLUDE,
    });
    return orders.map(ownerOrderDto);
  }

  private async sweepDelivered(
    where: { vendorId: string; branchId?: string },
    correlationId: string,
  ): Promise<void> {
    const candidates = await this.prisma.branchOrder.findMany({
      where: { ...where, status: 'DELIVERED', deliveredAt: { not: null } },
      select: { id: true },
    });
    await this.reconciliation.reconcileMany(
      candidates.map((c) => c.id),
      correlationId,
    );
  }

  /**
   * Every action handler below re-verifies the branch order actually
   * belongs to THIS vendor/branch before touching it - see the
   * controller's own comment on why this is required beyond what
   * VendorMembershipGuard already checks.
   */
  private async requireBranchOrderInBranch(
    vendorId: string,
    branchId: string,
    branchOrderId: string,
  ): Promise<{ id: string }> {
    const order = await this.prisma.branchOrder.findUnique({
      where: { id: branchOrderId },
      select: { id: true, vendorId: true, branchId: true },
    });
    if (!order || order.vendorId !== vendorId || order.branchId !== branchId) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_NOT_FOUND',
        message: 'Branch order not found for this branch',
      });
    }
    return { id: order.id };
  }

  /**
   * «إدارة طلبات الفرع v2» (2026-11-24, approved policy): a BRANCH EMPLOYEE
   * never runs an operational action on her OWN order (one she placed as a
   * customer) - start preparation, the checklist, «جاهز», send, deliver,
   * delivery failed, hand-over, re-request confirmation, cancel (whole or one
   * item), approve refund, the internal note - old orders and new alike.
   * Called FIRST in every such handler, right after the branch check (an
   * order of another branch stays 404, never a hint), before any lock, read
   * of the code or write: 403 OWN_ORDER_FORBIDDEN, nothing changes. The
   * OWNER may still fulfil her own order (TB-28), recorded as a
   * self-fulfilment; money decisions on her own order stay forbidden to her
   * too (TB-27, unchanged).
   */
  private async requireActionableOrder(
    vendorId: string,
    branchId: string,
    branchOrderId: string,
    req: Request,
    user: AuthenticatedUser,
  ): Promise<{ id: string }> {
    const { id } = await this.requireBranchOrderInBranch(
      vendorId,
      branchId,
      branchOrderId,
    );
    if (req.vendorMembership?.role === 'BRANCH_EMPLOYEE') {
      const o = await this.prisma.branchOrder.findUniqueOrThrow({
        where: { id },
        select: {
          customerOrder: {
            select: { customer: { select: { userId: true } } },
          },
        },
      });
      if (o.customerOrder.customer.userId === user.id) {
        throw new ForbiddenException({
          code: 'OWN_ORDER_FORBIDDEN',
          message:
            'You placed this order - another member of the team must handle it',
        });
      }
    }
    return { id };
  }

  // PDR-025: "The branch employee explicitly starts preparation."
  @Post('branches/:branchId/orders/:branchOrderId/start-preparation')
  async startPreparation(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const updated = await this.prisma.$transaction(async (tx) => {
      // TB-28: fulfilling one's own order is allowed, but recorded.
      await auditSelfFulfilment(
        tx,
        this.auditLog,
        id,
        user.id,
        'START_PREPARATION',
        req.correlationId,
      );
      // «إدارة طلبات الفرع v2» phase 2: who started and when, in the same
      // atomic write as the status - and with it, this order is on the new
      // path (mark it ready before sending / handing it over).
      const actor = this.prepActor(req, user);
      // 2026-11-25: two members pressing «بدء التجهيز» at once - the row lock
      // serialises them; the second is told plainly that it was already
      // started (no name, nothing she could not read anyway)
      const [current] = await tx.$queryRaw<
        { status: string; branchId: string }[]
      >`SELECT status, "branchId" FROM branch_orders WHERE id = ${id} FOR UPDATE`;
      if (current?.status === 'PREPARING') {
        throw new ConflictException({
          code: 'ORDER_ALREADY_STARTED',
          message: 'Another member of the team has already started this order',
        });
      }
      const startedAt = new Date();
      return this.branchOrderService.transition(
        tx,
        id,
        'PREPARING',
        user.id,
        req.correlationId,
        {
          preparationStartedAt: startedAt,
          preparationStartedBy: { connect: { id: user.id } },
          preparationStartedByRole: actor.role,
          // «وعد التجهيز»: the new stage's business-hours deadline at once
          delayDueAt: current
            ? await delayDueAtFor(tx, current.branchId, startedAt)
            : null,
        },
      );
    });
    return { id: updated.id, status: updated.status };
  }

  // «إدارة طلبات الفرع v2» phase 2: tick / un-tick one prep checklist item
  // (closed keys). PREPARING and not ready only; an employee never on her
  // own order. Every change audited with who, role and branch.
  @Patch('branches/:branchId/orders/:branchOrderId/prep-checklist/:item')
  async setPrepCheck(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Param('item') item: string,
    @Body() dto: PrepCheckDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    if (!PREP_ITEM_KEYS.includes(item)) {
      throw new NotFoundException({
        code: 'PREP_ITEM_NOT_FOUND',
        message: 'There is no such checklist item',
      });
    }
    return this.prep.setCheck(
      id,
      item as PrepItemKey,
      dto.done,
      this.prepActor(req, user),
      req.correlationId,
    );
  }

  // «إعلان الطلب جاهزًا»: the mandatory checklist must be done (checked
  // here, not by the screen). PICKUP: the customer is told it is ready.
  @Post('branches/:branchId/orders/:branchOrderId/mark-ready')
  @UseInterceptors(IdempotencyInterceptor)
  async markReady(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.prep.markReady(
      id,
      this.prepActor(req, user),
      req.correlationId,
    );
  }

  // 2026-11-25: «تسجيل سبب التأخير» - the owner or an employee of THIS branch,
  // never on the employee's own order (refused first, like every action),
  // only while the order is late now; append-only, audited with the text.
  // Internal: the shopper never sees it and nobody is notified.
  @Post('branches/:branchId/orders/:branchOrderId/delay-reasons')
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async recordDelayReason(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: RecordDelayReasonDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.delays.recordReason(
      id,
      dto.reason,
      this.prepActor(req, user),
      req.correlationId,
    );
  }

  // package C (2026-11-25): «إعادة القطع للمخزون» - an uncollected PICKUP
  // order whose 7-day hold ended («انتهت مهلة الاستلام - بانتظار فحص الفرع»):
  // after a member has checked the pieces are physically back, the EXISTING
  // whole-order cancellation returns them to stock and closes the order
  // (COD: CANCELLED; online: REFUNDED - so the owner's, like package B), reason
  // NOT_COLLECTED, audited, the shopper told (the existing ORDER_CANCELLED).
  // Never on one's own order. No fine, no ban.
  @Post('branches/:branchId/orders/:branchOrderId/restock-uncollected')
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async restockUncollected(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockAndRequireStatus(
        tx,
        vendorId,
        branchId,
        branchOrderId,
        ['PREPARING'],
      );
      const hold = await tx.branchOrder.findUniqueOrThrow({
        where: { id: branchOrderId },
        select: {
          fulfilmentMethod: true,
          readyAt: true,
          pickupExpiredAt: true,
        },
      });
      if (
        hold.fulfilmentMethod !== 'PICKUP' ||
        !hold.readyAt ||
        !hold.pickupExpiredAt
      ) {
        throw new ConflictException({
          code: 'PICKUP_HOLD_NOT_EXPIRED',
          message:
            'Only a ready pickup order whose 7-day hold ended can be restocked',
        });
      }
      await assertNotOwnBranchOrder(tx, branchOrderId, user.id);
      if (
        req.vendorMembership?.role === 'BRANCH_EMPLOYEE' &&
        order.paymentMethod !== 'COD'
      ) {
        throw new ForbiddenException({
          code: 'OWNER_CONFIRMATION_REQUIRED',
          message:
            'Closing an order paid online triggers a refund - the store owner must confirm it',
        });
      }
      const r = await this.cancellation.cancelWholeOrder(
        tx,
        order,
        user.id,
        'STAFF',
        null,
        req.correlationId,
      );
      await tx.branchOrder.update({
        where: { id: branchOrderId },
        data: { cancellationReasonCode: NOT_COLLECTED },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.cancelled_by_store',
          entityType: 'BranchOrder',
          entityId: branchOrderId,
          afterState: {
            reason_code: NOT_COLLECTED,
            reason_note: null,
            pieces_checked: true,
            role: this.prepActor(req, user).role,
            branch_id: branchId,
            status_before: order.status,
            payment_method: order.paymentMethod,
            refunded_amount: r.refundedAmount.toNumber(),
          },
        },
        tx,
      );
      await this.notifyCustomer(tx, branchOrderId, 'branch_order.cancelled', {
        branch_order_id: branchOrderId,
        vendor_id: vendorId,
        branch_id: branchId,
        item_id: null,
      });
      return r;
    });
    return {
      id: branchOrderId,
      order_closed: result.orderClosed,
      refunded_amount: result.refundedAmount.toNumber(),
    };
  }

  // PDR-026: "A branch employee marks Sent at hand-off." DELIVERY
  // only - branch-order-state-machine.ts's own graph already enforces
  // this (PICKUP orders use the pickup-handover endpoint below
  // instead), surfacing as a clear INVALID_BRANCH_ORDER_TRANSITION.
  @Post('branches/:branchId/orders/:branchOrderId/mark-sent')
  async markSent(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const updated = await this.prisma.$transaction(async (tx) => {
      // TB-28: fulfilling one's own order is allowed, but recorded.
      await auditSelfFulfilment(
        tx,
        this.auditLog,
        id,
        user.id,
        'MARK_SENT',
        req.correlationId,
      );
      // phase 2: an order on the new path is sent only once ready
      await assertReadyIfRequired(tx, id);
      const sent = await this.branchOrderService.transition(
        tx,
        id,
        'SENT',
        user.id,
        req.correlationId,
      );
      // phase 2: the customer is told her order is on its way (ORDER_SENT -
      // the order id only)
      const order = await tx.branchOrder.findUniqueOrThrow({
        where: { id },
        select: {
          customerOrder: {
            select: { customer: { select: { userId: true } } },
          },
        },
      });
      await this.outbox.enqueue(
        {
          eventType: 'branch_order.sent',
          audience: 'CUSTOMER',
          payload: {
            branch_order_id: id,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: order.customerOrder.customer.userId,
          },
        },
        tx,
      );
      return sent;
    });
    return { id: updated.id, status: updated.status };
  }

  /**
   * Sprint 20a (FR-PAY-001/FR-FUL-012, review-round requirement): for
   * a COD order, computes the real amount still due (original total
   * minus any already-cancelled items/delivery fee) and returns the
   * extraData to merge into the SAME atomic transition() write that
   * marks DELIVERED/COMPLETED - never a separate write, never a
   * staff-entered figure. Returns {} for ONLINE (nothing to collect).
   */
  private async computeCodCollectionExtraData(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<Record<string, unknown>> {
    const order = await tx.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
      include: {
        items: {
          select: { unitPrice: true, quantity: true, cancelledAt: true },
        },
      },
    });
    if (order.paymentMethod !== 'COD') {
      return {};
    }
    const amountDue = computeAmountDue(
      order.total,
      order.items,
      false,
      order.deliveryFee,
    );
    return {
      codCollectedAmount: amountDue.toFixed(2),
      codCollectedAt: new Date(),
    };
  }

  // PDR-026: "and Delivered when informed of arrival." Sets
  // deliveredAt atomically with the status write (see
  // BranchOrderService.transition's own extraData param) - this is
  // what starts the 48h-reminder/72h-auto-confirm clock and, in turn,
  // enqueues the customer's own "please confirm receipt" notification.
  // Sprint 20a: also records the COD collection (if applicable) in the
  // SAME atomic write - see computeCodCollectionExtraData's own
  // comment. Idempotency-Key required (review-round requirement: COD
  // recording is a financial write, never safe to leave un-guarded
  // against a network retry).
  @Post('branches/:branchId/orders/:branchOrderId/mark-delivered')
  @UseInterceptors(IdempotencyInterceptor)
  async markDelivered(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: MarkDeliveredDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const deliveredAt = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // TB-28: fulfilling one's own order is allowed, but recorded.
      await auditSelfFulfilment(
        tx,
        this.auditLog,
        id,
        user.id,
        'MARK_DELIVERED',
        req.correlationId,
      );
      const codData = await this.computeCodCollectionExtraData(tx, id);
      // «التوصيل v2» (package B): how the team knows it was delivered (a
      // closed source) + a short note + the recorder's store role - with the
      // status, in the same write; only from SENT (the state machine).
      const role = req.vendorMembership?.role ?? null;
      const result = await this.branchOrderService.transition(
        tx,
        id,
        'DELIVERED',
        user.id,
        req.correlationId,
        {
          deliveredAt,
          ...codData,
          deliveryConfirmationSource: dto.confirmation_source,
          deliveryConfirmationNote: dto.note,
          deliveredByRole: role,
        },
      );
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.delivery_confirmed',
          entityType: 'BranchOrder',
          entityId: id,
          afterState: {
            confirmation_source: dto.confirmation_source,
            note: dto.note,
            role,
            branch_id: branchId,
          },
        },
        tx,
      );
      const order = await tx.branchOrder.findUniqueOrThrow({
        where: { id },
        include: {
          customerOrder: {
            include: { customer: { select: { userId: true } } },
          },
        },
      });
      await this.outbox.enqueue(
        {
          eventType: 'branch_order.delivered_confirm_requested',
          audience: 'CUSTOMER',
          payload: {
            branch_order_id: id,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: order.customerOrder.customer.userId,
          },
        },
        tx,
      );
      return result;
    });
    return { id: updated.id, status: updated.status };
  }

  // Sprint 11 (RB-FUL-002): completes the pickup handover this
  // codebase's own pickup-code design (RB-ORD-004) already anticipated
  // - branch-scoped (requireBranchOrderInBranch above already confirms
  // the order belongs to THIS branch before the code is even compared,
  // so a code for a different branch's order can never match here) and
  // verified against the exact code generated at checkout confirm. No
  // POS, receipt, or new payment feature - purely the handover/
  // confirmation step the state machine's own PICKED_UP -> COMPLETED
  // comment already documented as "handover IS confirmation," so both
  // transitions happen together, atomically, in one request.
  @Post('branches/:branchId/orders/:branchOrderId/pickup-handover')
  @UseInterceptors(IdempotencyInterceptor)
  async pickupHandover(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: PickupHandoverDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const updated = await this.prisma
      .$transaction(async (tx) => {
        // TB-28: fulfilling one's own order is allowed, but recorded.
        await auditSelfFulfilment(
          tx,
          this.auditLog,
          id,
          user.id,
          'PICKUP_HANDOVER',
          req.correlationId,
        );
        await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${id} FOR UPDATE`;
        const order = await tx.branchOrder.findUniqueOrThrow({ where: { id } });
        if (order.fulfilmentMethod !== 'PICKUP') {
          throw new ConflictException({
            code: 'PICKUP_HANDOVER_NOT_APPLICABLE',
            message: 'This is not a PICKUP order',
          });
        }
        // phase 2: an order on the new path is handed over only once ready -
        // checked before the code, so a not-ready order says nothing about it
        await assertReadyIfRequired(tx, id);
        // 2026-11-25: the guessing guard - locked for a while after too many
        // wrong codes in a row (the code is never echoed, logged or stored)
        if (
          order.pickupCodeLockedUntil &&
          order.pickupCodeLockedUntil.getTime() > Date.now()
        ) {
          throw new HttpException(
            {
              code: 'PICKUP_CODE_LOCKED',
              message:
                'Too many wrong pickup codes for this order - try again later',
              details: [
                { retry_after: order.pickupCodeLockedUntil.toISOString() },
              ],
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        if (!pickupCodeMatches(order.pickupCode, dto.pickup_code)) {
          // recorded OUTSIDE this transaction (it is rolled back) - see below
          throw new WrongPickupCode();
        }
        const codData = await this.computeCodCollectionExtraData(tx, id);
        // Sprint 21 (FR-RET-001 prerequisite): mirrors markDelivered()'s
        // own deliveredAt - the return-window anchor for a PICKUP order,
        // written in this same transaction, never a separate unguarded
        // write.
        await this.branchOrderService.transition(
          tx,
          id,
          'PICKED_UP',
          user.id,
          req.correlationId,
          {
            pickedUpAt: new Date(),
            ...codData,
            pickupCodeFailedAttempts: 0,
            pickupCodeLockedUntil: null,
          },
        );
        return this.branchOrderService.transition(
          tx,
          id,
          'COMPLETED',
          user.id,
          req.correlationId,
        );
      })
      .catch(async (err: unknown) => {
        if (!(err instanceof WrongPickupCode)) throw err;
        // one more wrong code in a row; the 5th locks the hand-over for 15
        // minutes and starts a new count (atomic - parallel tries all count)
        const [row] = await this.prisma.$queryRaw<
          { attempts: number; locked_until: Date | null }[]
        >`UPDATE branch_orders SET
            "pickupCodeFailedAttempts" = CASE WHEN "pickupCodeFailedAttempts" + 1 >= ${PICKUP_CODE_MAX_ATTEMPTS} THEN 0 ELSE "pickupCodeFailedAttempts" + 1 END,
            "pickupCodeLockedUntil" = CASE WHEN "pickupCodeFailedAttempts" + 1 >= ${PICKUP_CODE_MAX_ATTEMPTS}
              THEN (now() AT TIME ZONE 'UTC') + make_interval(mins => ${PICKUP_CODE_LOCK_MINUTES}::int)
              ELSE "pickupCodeLockedUntil" END
          WHERE id = ${id}
          RETURNING "pickupCodeFailedAttempts" AS attempts, "pickupCodeLockedUntil" AS locked_until`;
        const lockedNow =
          row?.locked_until && row.locked_until.getTime() > Date.now();
        await this.auditLog.record({
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.pickup_code_failed',
          entityType: 'BranchOrder',
          entityId: id,
          // never the code - only the count and whether it is now locked
          afterState: {
            failed_in_a_row: lockedNow
              ? PICKUP_CODE_MAX_ATTEMPTS
              : row?.attempts,
            locked_until: lockedNow ? row!.locked_until!.toISOString() : null,
          },
        });
        if (lockedNow) {
          throw new HttpException(
            {
              code: 'PICKUP_CODE_LOCKED',
              message:
                'Too many wrong pickup codes for this order - try again later',
              details: [{ retry_after: row!.locked_until!.toISOString() }],
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw new ConflictException({
          code: 'WRONG_PICKUP_CODE',
          message: 'The pickup code does not match this order',
          details: [
            {
              attempts_left: PICKUP_CODE_MAX_ATTEMPTS - (row?.attempts ?? 0),
            },
          ],
        });
      });
    return { id: updated.id, status: updated.status };
  }

  // PDR-026: "Staff may re-send or re-request confirmation after
  // external resolution [of a 'not received' report]." Only legal
  // while a report is actually open - clears it and restarts the
  // 48h/72h clock from now, then re-notifies the customer.
  @Post('branches/:branchId/orders/:branchOrderId/rerequest-confirmation')
  // «التوصيل v2» (package B): a «لم يصلني» report is the OWNER's to decide
  @RequireVendorRole('OWNER')
  async rerequestConfirmation(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const { id } = await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.prisma.$transaction(async (tx) => {
      // TB-28: fulfilling one's own order is allowed, but recorded.
      await auditSelfFulfilment(
        tx,
        this.auditLog,
        id,
        user.id,
        'RE_REQUEST_CONFIRMATION',
        req.correlationId,
      );
      const rows = await tx.$queryRaw<
        {
          id: string;
          status: string;
          fulfilmentMethod: string;
          notReceivedReportedAt: Date | null;
        }[]
      >`SELECT id, status, "fulfilmentMethod", "notReceivedReportedAt" FROM branch_orders WHERE id = ${id} FOR UPDATE`;
      const order = rows[0];
      if (
        !order ||
        order.status !== 'DELIVERED' ||
        order.fulfilmentMethod !== 'DELIVERY' ||
        !order.notReceivedReportedAt
      ) {
        throw new ConflictException({
          code: 'NO_PENDING_NOT_RECEIVED_REPORT',
          message: 'There is no open "not received" report to resolve',
        });
      }

      const restartedAt = new Date();
      await tx.branchOrder.update({
        where: { id },
        data: {
          deliveredAt: restartedAt,
          notReceivedReportedAt: null,
          notReceivedReason: null,
          confirmReminderSentAt: null,
          disputeResolution: 'REREQUESTED',
          disputeResolvedAt: restartedAt,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.confirmation_rerequested',
          entityType: 'BranchOrder',
          entityId: id,
        },
        tx,
      );

      const withCustomer = await tx.branchOrder.findUniqueOrThrow({
        where: { id },
        include: {
          customerOrder: {
            include: { customer: { select: { userId: true } } },
          },
        },
      });
      await this.outbox.enqueue(
        {
          eventType: 'branch_order.confirm_rerequested',
          audience: 'CUSTOMER',
          payload: {
            branch_order_id: id,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: withCustomer.customerOrder.customer.userId,
          },
        },
        tx,
      );

      return { id, restarted_at: restartedAt.toISOString() };
    });
  }

  /** Customer of this BranchOrder, as a notification recipient - the
   * staff-side half of this sprint's recipient table (cancellation,
   * delivery-failed, refund-approved events). */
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

  /** «التوصيل v2»: the owner(s) + this branch's ACTIVE employees, never the
   * order's own customer (when she is a member of the store). */
  private async notifyBranchTeam(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    branchOrderId: string,
    eventType: string,
  ): Promise<void> {
    const o = await tx.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
      select: {
        customerOrder: { select: { customer: { select: { userId: true } } } },
      },
    });
    const recipients = await tx.vendorUser.findMany({
      where: {
        vendorId,
        status: 'ACTIVE',
        OR: [{ role: 'OWNER' }, { role: 'BRANCH_EMPLOYEE', branchId }],
        userId: { not: o.customerOrder.customer.userId },
      },
      select: { userId: true },
    });
    for (const r of recipients) {
      await this.outbox.enqueue(
        {
          eventType,
          audience: 'STORE',
          payload: {
            branch_order_id: branchOrderId,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: r.userId,
          },
        },
        tx,
      );
    }
  }

  /** Shared lock+branch-ownership+status-eligibility check for every
   * staff write endpoint below. */
  private async lockAndRequireStatus(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    branchOrderId: string,
    allowedStatuses: string[],
  ) {
    await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE`;
    const order = await tx.branchOrder.findUnique({
      where: { id: branchOrderId },
    });
    if (!order || order.vendorId !== vendorId || order.branchId !== branchId) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_NOT_FOUND',
        message: 'Branch order not found for this branch',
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

  // PDR-028: staff/owner cancellation - PLACED (same as the
  // customer's own window, so a staff member can act on a customer's
  // behalf after a phone call) or PREPARING (after prep, before Sent
  // - reason mandatory here, the auditable record of the required
  // external contact). Whole order: every still-active item + the
  // delivery fee, in one atomic finalize.
  @Post('branches/:branchId/orders/:branchOrderId/cancel')
  @UseInterceptors(IdempotencyInterceptor)
  async cancelOrder(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: StaffCancelBranchOrderDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    // the employee's own order: refused before anything (see requireActionableOrder)
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockAndRequireStatus(
        tx,
        vendorId,
        branchId,
        branchOrderId,
        ['PLACED', 'PREPARING'],
      );
      // TB-28: a staff cancellation (it refunds an online payment) is
      // never made on one's own order.
      await assertNotOwnBranchOrder(tx, branchOrderId, user.id);
      // package B: an employee cancels only a COD order, with an operational reason
      this.requireEmployeeMayCancel(
        req,
        order.paymentMethod,
        dto.reason_code ?? null,
      );
      // 2026-11-25: a structured reason (the improved dialog) satisfies the
      // «reason once preparing» rule; «سبب آخر» needs the team's own text.
      // Without a code, the old rule is unchanged.
      if (dto.reason_code === 'OTHER' && !dto.reason) {
        throw new BadRequestException({
          code: 'CANCELLATION_NOTE_REQUIRED',
          message:
            '«سبب آخر» needs an explanation of 10-1000 characters (reason)',
        });
      }
      if (!dto.reason_code) {
        this.requireReasonIfPreparing(order.status, dto.reason);
      }
      const r = await this.cancellation.cancelWholeOrder(
        tx,
        order,
        user.id,
        'STAFF',
        dto.reason ?? null,
        req.correlationId,
      );
      if (dto.reason_code) {
        await tx.branchOrder.update({
          where: { id: branchOrderId },
          data: { cancellationReasonCode: dto.reason_code },
        });
      }
      // the full record of the decision (the actor snapshot - role, branch,
      // name - is added by OrderActorContextInterceptor)
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.cancelled_by_store',
          entityType: 'BranchOrder',
          entityId: branchOrderId,
          afterState: {
            reason_code: dto.reason_code ?? null,
            reason_note: dto.reason ?? null,
            role: this.prepActor(req, user).role,
            branch_id: branchId,
            status_before: order.status,
            payment_method: order.paymentMethod,
            refunded_amount: r.refundedAmount.toNumber(),
          },
        },
        tx,
      );
      await this.notifyCustomer(tx, branchOrderId, 'branch_order.cancelled', {
        branch_order_id: branchOrderId,
        vendor_id: vendorId,
        branch_id: branchId,
        item_id: null,
      });
      return r;
    });
    return {
      id: branchOrderId,
      order_closed: result.orderClosed,
      refunded_amount: result.refundedAmount.toNumber(),
    };
  }

  // PDR-028: staff/owner cancellation of a SINGLE item - same
  // PLACED/PREPARING window and reason rule as the whole-order action
  // above.
  @Post('branches/:branchId/orders/:branchOrderId/items/:itemId/cancel')
  @UseInterceptors(IdempotencyInterceptor)
  async cancelItem(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: StaffCancelBranchOrderDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    // the employee's own order: refused before anything (see requireActionableOrder)
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockAndRequireStatus(
        tx,
        vendorId,
        branchId,
        branchOrderId,
        ['PLACED', 'PREPARING'],
      );
      // TB-28: see cancelOrder.
      await assertNotOwnBranchOrder(tx, branchOrderId, user.id);
      // package B: no partial cancellation (or online refund) by an employee
      this.requireEmployeeMayCancel(req, order.paymentMethod, null, true);
      this.requireReasonIfPreparing(order.status, dto.reason);
      const r = await this.cancellation.cancelSingleItem(
        tx,
        order,
        itemId,
        user.id,
        'STAFF',
        dto.reason ?? null,
        req.correlationId,
      );
      await this.notifyCustomer(tx, branchOrderId, 'branch_order.cancelled', {
        branch_order_id: branchOrderId,
        vendor_id: vendorId,
        branch_id: branchId,
        item_id: itemId,
      });
      return r;
    });
    return {
      id: branchOrderId,
      item_id: itemId,
      order_closed: result.orderClosed,
      refunded_amount: result.refundedAmount.toNumber(),
    };
  }

  /** PDR-028: "after preparation ... staff may cancel ... after
   * external contact" - the reason is this cancellation's own
   * auditable record of that contact, so it is mandatory once
   * preparation has started, optional (matching the customer's own
   * window) while still PLACED. */
  /**
   * «سياسة الإلغاء الآمنة» (2026-11-25, package B): a branch employee may
   * cancel only a cash-on-delivery order (nothing to refund) and only with one
   * of the operational reasons; a cancellation that would trigger an online
   * refund is the owner's (403 OWNER_CONFIRMATION_REQUIRED). The owner keeps
   * every cancellation the existing rules allow her.
   */
  private requireEmployeeMayCancel(
    req: Request,
    paymentMethod: string,
    reasonCode: string | null,
    partial = false,
  ): void {
    if (req.vendorMembership?.role !== 'BRANCH_EMPLOYEE') return;
    if (paymentMethod !== 'COD') {
      throw new ForbiddenException({
        code: 'OWNER_CONFIRMATION_REQUIRED',
        message:
          'Cancelling an order paid online triggers a refund - the store owner must confirm it',
      });
    }
    if (partial) {
      throw new ForbiddenException({
        code: 'PARTIAL_CANCEL_NOT_ALLOWED',
        message:
          'A branch employee cancels a whole order only (no partial cancellation)',
      });
    }
    if (
      !reasonCode ||
      !(EMPLOYEE_CANCEL_REASON_CODES as readonly string[]).includes(reasonCode)
    ) {
      throw new BadRequestException({
        code: 'EMPLOYEE_CANCEL_REASON_REQUIRED',
        message:
          'A branch employee cancels with one of the operational reasons only',
      });
    }
  }

  private requireReasonIfPreparing(
    status: string,
    reason: string | undefined,
  ): void {
    if (status === 'PREPARING' && (!reason || reason.trim().length < 10)) {
      throw new ConflictException({
        code: 'CANCELLATION_REASON_REQUIRED',
        message:
          'A reason (10-1000 characters) is required to cancel an order that has already started preparation',
      });
    }
  }

  // PDR-027: staff reports a failed delivery attempt. First failure:
  // rests at DELIVERY_FAILED (reschedulable by the customer). Second
  // failure: COD finalizes straight to CANCELLED in this same call;
  // ONLINE rests at DELIVERY_FAILED again, awaiting the customer's own
  // refund request.
  @Post('branches/:branchId/orders/:branchOrderId/mark-delivery-failed')
  @UseInterceptors(IdempotencyInterceptor)
  async markDeliveryFailed(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: MarkDeliveryFailedDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    // the employee's own order: refused before anything (see requireActionableOrder)
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    // «التوصيل v2» (package B): «سبب آخر» needs an explanation
    if (
      dto.reason_code === 'OTHER' &&
      (dto.note ?? '').trim().length < FAILURE_OTHER_NOTE_MIN
    ) {
      throw new BadRequestException({
        code: 'FAILURE_NOTE_REQUIRED',
        message: `Explain the other reason (at least ${FAILURE_OTHER_NOTE_MIN} characters)`,
      });
    }
    const outcome = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockAndRequireStatus(
        tx,
        vendorId,
        branchId,
        branchOrderId,
        ['SENT'],
      );
      // TB-28: fulfilling one's own order is allowed, but recorded.
      await auditSelfFulfilment(
        tx,
        this.auditLog,
        branchOrderId,
        user.id,
        'MARK_DELIVERY_FAILED',
        req.correlationId,
      );
      if (order.fulfilmentMethod !== 'DELIVERY') {
        throw new ConflictException({
          code: 'DELIVERY_FAILURE_NOT_APPLICABLE',
          message: 'Only a DELIVERY order can have a failed delivery attempt',
        });
      }
      // «التوصيل v2» (package B): no attempt ever cancels, refunds or
      // restocks by itself. The first one waits for a new time
      // («بانتظار إعادة محاولة»); the second waits for the parcel to come
      // back to the branch («بانتظار عودة الطرد للفرع»).
      const isSecondFailure = order.deliveryAttemptCount >= 1;
      const now = new Date();
      const result = await this.branchOrderService.transition(
        tx,
        branchOrderId,
        'DELIVERY_FAILED',
        user.id,
        req.correlationId,
        {
          deliveryAttemptCount: { increment: 1 },
          deliveryFailedAt: now,
          deliveryFailureReasonCode: dto.reason_code,
          deliveryFailureNote: dto.note ?? null,
          ...(isSecondFailure
            ? { returnPendingAt: now, returnPendingReason: 'SECOND_FAILURE' }
            : {}),
        },
      );
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_order.delivery_failure_details',
          entityType: 'BranchOrder',
          entityId: branchOrderId,
          afterState: {
            reason_code: dto.reason_code,
            note: dto.note ?? null,
            attempt: order.deliveryAttemptCount + 1,
            return_pending: isSecondFailure,
            role: req.vendorMembership?.role ?? null,
            branch_id: branchId,
          },
        },
        tx,
      );
      await this.notifyCustomer(
        tx,
        branchOrderId,
        'branch_order.delivery_failed',
        {
          branch_order_id: branchOrderId,
          vendor_id: vendorId,
          branch_id: branchId,
        },
      );
      if (isSecondFailure) {
        await this.notifyBranchTeam(
          tx,
          vendorId,
          branchId,
          branchOrderId,
          'branch_order.return_pending',
        );
      }
      return result.status;
    });
    return { id: branchOrderId, status: outcome };
  }

  // PDR-027: staff/owner approves a REFUND_REQUESTED order - every
  // still-active item + the delivery fee refunded in one atomic
  // finalize, same as any other full-order resolution.
  @Post('branches/:branchId/orders/:branchOrderId/approve-refund')
  @UseInterceptors(IdempotencyInterceptor)
  async approveRefund(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    // the employee's own order: refused before anything (see requireActionableOrder)
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockAndRequireStatus(
        tx,
        vendorId,
        branchId,
        branchOrderId,
        ['REFUND_REQUESTED'],
      );
      // TB-28: never approving a refund of one's own order.
      await assertNotOwnBranchOrder(tx, branchOrderId, user.id);
      const r = await this.cancellation.approveRequestedRefund(
        tx,
        order,
        user.id,
        req.correlationId,
      );
      await this.notifyCustomer(
        tx,
        branchOrderId,
        'branch_order.refund_approved',
        {
          branch_order_id: branchOrderId,
          vendor_id: vendorId,
          branch_id: branchId,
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

  // Sprint 20b (FR-CART-014): an operational note the branch's own
  // staff/owner attach to this order - visible only to them, never
  // the customer, never surfaced to any Outbox/Notification payload.
  // No status restriction (unlike cancellationReason, written once at
  // closing time) - editable any time while the order exists.
  // Idempotency-Key required; AuditLog records ONLY that it changed
  // and the new length - never the note text itself.
  @Patch('branches/:branchId/orders/:branchOrderId/internal-note')
  @UseInterceptors(IdempotencyInterceptor)
  async updateInternalNote(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('branchOrderId') branchOrderId: string,
    @Body() dto: UpdateInternalOrderNoteDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    // the employee's own order: refused before anything (see requireActionableOrder)
    await this.requireActionableOrder(
      vendorId,
      branchId,
      branchOrderId,
      req,
      user,
    );
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE`;
      const order = await tx.branchOrder.findUnique({
        where: { id: branchOrderId },
        select: {
          id: true,
          vendorId: true,
          branchId: true,
          internalStoreNote: true,
        },
      });
      if (
        !order ||
        order.vendorId !== vendorId ||
        order.branchId !== branchId
      ) {
        throw new NotFoundException({
          code: 'BRANCH_ORDER_NOT_FOUND',
          message: 'Branch order not found for this branch',
        });
      }
      const changed = order.internalStoreNote !== dto.note;
      if (changed) {
        await tx.branchOrder.update({
          where: { id: branchOrderId },
          data: { internalStoreNote: dto.note },
        });
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'branch_order.internal_note_updated',
            entityType: 'BranchOrder',
            entityId: branchOrderId,
            // Never the note text itself - only that it changed and
            // its new length (review-round requirement).
            afterState: { changed: true, new_length: dto.note.length },
          },
          tx,
        );
      }
      return { id: branchOrderId, internal_store_note: dto.note };
    });
  }
}
