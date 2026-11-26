import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import {
  BranchOrderRefundInitiator,
  BranchOrderRefundReason,
  BranchOrderStatus,
  Prisma,
} from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { lockOffersWideForRestock } from '../checkout/stock-lock.util';
import {
  enqueueFavoriteNotification,
  enqueueVariantAvailabilityNotifications,
} from '../favorites/favorite-alerts.util';
import { toDecimal } from '../offers/pricing/effective-price.util';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { BranchOrderService } from './branch-order.service';

// Money fields are `unknown` deliberately - every caller passes a
// Prisma-generated row whose Decimal fields need no conversion of
// their own before reaching toDecimal()/computeRemainingRefundable()
// (both already accept `unknown`, same convention as
// effective-price.util.ts's own PriceConfig).
interface LockedOrder {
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

interface ActiveItemRow {
  id: string;
  offerVariantId: string;
  quantity: number;
  unitPrice: unknown;
}

/**
 * Sprint 20a (PDR-028, FR-PAY-004): every cancellation/refund trigger
 * in this sprint - a customer's own pre-prep item/order cancel, a
 * staff cancel after prep, the PDR-025/027 48h-timeout sweeps, a
 * customer's post-second-failure refund request/staff approval, and
 * an admin's forced-cancel - routes through the two methods below.
 * BranchOrder.subtotal/deliveryFee/total are NEVER rewritten; every
 * "amount due/refunded/remaining" figure is computed on demand (see
 * branch-order-money.util.ts).
 *
 * Lock order, always: BranchOrder (by the caller, before either method
 * here is invoked) -> BranchOrderItem(s) being cancelled, sorted by id
 * -> the distinct BranchStock row(s) those items touch, via
 * stock-lock.util.ts's own lockOffersWideForRestock (Sprint 24,
 * FR-FAV-004) - one batched call covering every distinct offerVariant
 * this cancellation restores, never a loop of single-offer calls (see
 * that function's own comment for why: looping would reopen the S21b
 * AB-BA deadlock class across two concurrent multi-item cancellations
 * touching the same offers in opposite order). Refund-row insertion
 * needs no separate lock: @@unique(
 * branchOrderItemId) and the partial unique index on (branchOrderId)
 * WHERE reason='DELIVERY_FEE' make a duplicate insert fail at the DB
 * level, caught the same SAVEPOINT-protected way as every other
 * optimistic-insert-then-reuse pattern in this codebase (S17b's
 * MatchReportsService).
 */
@Injectable()
export class BranchOrderCancellationService {
  constructor(
    private readonly auditLog: AuditLogService,
    private readonly branchOrderService: BranchOrderService,
    private readonly outbox: OutboxEventService,
  ) {}

  /**
   * Cancels exactly one still-active item. If another item remains
   * active afterward, BranchOrder.status is left untouched entirely -
   * only this item's own cancelledAt/cancelledReason and (ONLINE) its
   * own refund row are written. If this was the LAST active item, the
   * whole order finalizes in the same transaction (delivery fee
   * refunded too, for ONLINE).
   *
   * Assumes the caller has ALREADY locked the BranchOrder row and
   * confirmed its status is PLACED or PREPARING.
   */
  async cancelSingleItem(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    itemId: string,
    actorId: string | null,
    initiatedBy: BranchOrderRefundInitiator,
    reasonText: string | null,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    await this.lockItemRow(tx, itemId);
    const item = await tx.branchOrderItem.findUniqueOrThrow({
      where: { id: itemId },
    });
    if (item.branchOrderId !== order.id) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_ITEM_NOT_FOUND',
        message: 'Item not found on this branch order',
      });
    }
    if (item.cancelledAt !== null) {
      throw new ConflictException({
        code: 'ITEM_ALREADY_CANCELLED',
        message: 'This item was already cancelled',
      });
    }

    return this.finalizeCancelledItems(
      tx,
      order,
      [
        {
          id: item.id,
          offerVariantId: item.offerVariantId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        },
      ],
      BranchOrderRefundReason.ITEM_CANCELLED,
      initiatedBy,
      actorId,
      reasonText,
      correlationId,
    );
  }

  /**
   * Cancels EVERY still-active item of this BranchOrder in one
   * transaction - "cancel the whole order" is implemented as exactly
   * this, never a separate lump-refund code path (see this service's
   * own top comment). Assumes the caller has already locked the
   * BranchOrder row and confirmed its status is PLACED or PREPARING.
   */
  async cancelWholeOrder(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    actorId: string | null,
    initiatedBy: BranchOrderRefundInitiator,
    reasonText: string | null,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      BranchOrderRefundReason.ITEM_CANCELLED,
      initiatedBy,
      actorId,
      reasonText,
      correlationId,
    );
  }

  /**
   * PDR-025 (slot missed, 48h timeout) / PDR-027 (first delivery
   * failure, 48h timeout) - system-triggered, every still-active item
   * refunded/cancelled and the order finalized directly. Assumes the
   * caller has already locked the BranchOrder row, confirmed
   * eligibility, and picked the correct `reason`.
   */
  async finalizeTimeout(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    reason: 'SLOT_MISSED' | 'DELIVERY_FAILURE_TIMEOUT',
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      reason,
      BranchOrderRefundInitiator.SYSTEM,
      null,
      null,
      correlationId,
    );
  }

  /**
   * PDR-027, COD only: the SECOND failed delivery attempt finalizes
   * straight to CANCELLED (never rests at DELIVERY_FAILED - see the
   * state machine's own SENT->CANCELLED(COD, minDeliveryAttemptCount:1)
   * rule). Nothing was ever charged, so no refund row is created
   * (finalizeCancelledItems's own `isOnline` check already skips that
   * for COD) - but every still-active item IS marked cancelled and its
   * reserved stock released, exactly like any other closing
   * cancellation. Called from branch-orders-staff.controller.ts's own
   * markDeliveryFailed BEFORE the status transition itself (this
   * method performs that transition internally, via
   * finalizeCancelledItems).
   */
  async finalizeCodSecondDeliveryFailure(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    actorId: string,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      BranchOrderRefundReason.DELIVERY_FAILED_TWICE,
      BranchOrderRefundInitiator.STAFF,
      actorId,
      null,
      correlationId,
      { deliveryAttemptCount: { increment: 1 }, deliveryFailedAt: null },
    );
  }

  /**
   * «التوصيل v2» (package B): the parcel of a failed delivery is BACK at the
   * branch (parcelReturnedAt set by the caller, under the order lock) - only
   * now are the items cancelled and restocked (ORDER_CANCEL_RESTOCK) and,
   * for an online order, the items + delivery fee refunded: COD closes to
   * CANCELLED, ONLINE to REFUNDED (the existing primitive). The refund reason
   * follows why the parcel came back; the order keeps the cancellation
   * reason code DELIVERY_FAILED. A second call finds no active item (409).
   */
  async finalizeAfterParcelReturn(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    actorId: string,
    returnPendingReason: string | null,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    const reason =
      returnPendingReason === 'SECOND_FAILURE'
        ? BranchOrderRefundReason.DELIVERY_FAILED_TWICE
        : returnPendingReason === 'RESCHEDULE_TIMEOUT'
          ? BranchOrderRefundReason.DELIVERY_FAILURE_TIMEOUT
          : BranchOrderRefundReason.ITEM_CANCELLED;
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      reason,
      BranchOrderRefundInitiator.STAFF,
      actorId,
      null,
      correlationId,
      { cancellationReasonCode: 'DELIVERY_FAILED' },
    );
  }

  /**
   * PDR-027: staff/owner approves a REFUND_REQUESTED order (reached
   * only after a second failed delivery attempt, ONLINE only). Every
   * still-active item is refunded + the delivery fee, same as any
   * other full-order finalization - the only difference is the
   * REFUND_REQUESTED->REFUNDED transition target instead of a
   * PLACED/PREPARING/DELIVERY_FAILED-rooted one.
   */
  async approveRequestedRefund(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    actorId: string,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      BranchOrderRefundReason.DELIVERY_FAILED_TWICE,
      BranchOrderRefundInitiator.STAFF,
      actorId,
      null,
      correlationId,
    );
  }

  /**
   * PLATFORM_ADMIN forced cancel. Assumes the caller has ALREADY
   * locked the BranchOrder row and confirmed its status is PLACED or
   * PREPARING - the same restriction as the customer's/staff's own
   * cancellation window, never "any non-terminal status" (review-
   * round fix, 2026-10-08: past PLACED/PREPARING, the physical goods
   * may already be out of the branch or in the customer's hands, so
   * restoring stock here would be unsafe without a real, confirmed
   * stock-return event - genuine S21 scope). COD closes to CANCELLED
   * with no refund (nothing was ever charged); ONLINE refunds every
   * active item + delivery fee and closes to REFUNDED, in the SAME
   * transaction - never a bare cancel that leaves an ONLINE customer's
   * money uncredited.
   */
  async adminForceCancel(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    actorId: string,
    reasonText: string,
    correlationId: string,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    const items = await this.lockActiveItemsSorted(tx, order.id);
    return this.finalizeCancelledItems(
      tx,
      order,
      items,
      BranchOrderRefundReason.ITEM_CANCELLED,
      BranchOrderRefundInitiator.PLATFORM_ADMIN,
      actorId,
      reasonText,
      correlationId,
    );
  }

  // ---- shared internals ----

  private async lockItemRow(
    tx: Prisma.TransactionClient,
    itemId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM branch_order_items WHERE id = ${itemId} FOR UPDATE`;
  }

  private async lockActiveItemsSorted(
    tx: Prisma.TransactionClient,
    branchOrderId: string,
  ): Promise<ActiveItemRow[]> {
    const ids = (
      await tx.branchOrderItem.findMany({
        where: { branchOrderId, cancelledAt: null },
        select: { id: true },
        orderBy: { id: 'asc' },
      })
    ).map((i) => i.id);
    const items: ActiveItemRow[] = [];
    for (const id of ids) {
      await this.lockItemRow(tx, id);
      const fresh = await tx.branchOrderItem.findUniqueOrThrow({
        where: { id },
      });
      // Re-check under lock - a concurrent cancellation of this exact
      // item (racing in between the unlocked discovery query above and
      // this lock) must never be double-counted.
      if (fresh.cancelledAt === null) {
        items.push({
          id: fresh.id,
          offerVariantId: fresh.offerVariantId,
          quantity: fresh.quantity,
          unitPrice: fresh.unitPrice,
        });
      }
    }
    return items;
  }

  /**
   * The one place that actually writes cancelledAt/refund rows/stock
   * restoration/the final BranchOrder transition - every public method
   * above funnels into this with its own (reason, initiatedBy,
   * approvedByUserId) triple. `items` must already be locked (see
   * lockActiveItemsSorted) when calling for >1 item, or locked via
   * lockItemRow for the single-item case.
   */
  private async finalizeCancelledItems(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    items: ActiveItemRow[],
    reason: BranchOrderRefundReason,
    initiatedBy: BranchOrderRefundInitiator,
    actorId: string | null,
    reasonText: string | null,
    correlationId: string,
    extraTransitionData?: Record<string, unknown>,
  ): Promise<{ orderClosed: boolean; refundedAmount: Decimal }> {
    if (items.length === 0) {
      throw new ConflictException({
        code: 'NO_ACTIVE_ITEMS_TO_CANCEL',
        message: 'This branch order has no active items left to cancel',
      });
    }
    // Caught by an e2e run, not by inspection: checkout's OWN confirm
    // step (checkout.service.ts, the sortedItems loop) decrements BOTH
    // quantity and reservedQuantity together at the moment an order is
    // placed - the temporary hold (reservedQuantity) is released
    // there, and quantity is permanently reduced (a real sale, not
    // just a hold). By the time a BranchOrder reaches PLACED,
    // reservedQuantity already carries none of this order's
    // contribution, so decrementing it further here drove it negative
    // and tripped BranchStock's own CHECK constraint on every single
    // cancellation. The correct inverse of checkout's sale is to
    // increment `quantity` back up - undoing the sale, exactly
    // symmetric to how it was removed - never touching
    // reservedQuantity, which has nothing to do with an already-placed
    // order.
    //
    // Sprint 24 (FR-FAV-004): merged by offerVariantId FIRST - two
    // active items of the same BranchOrder CAN share an offerVariantId
    // (nothing in checkout prevents two separate line items for the
    // same offer), and lockOffersWideForRestock's own per-mutation loop
    // reads its pre-write snapshot once up front, so passing the same
    // target key twice in one batch would silently drop one item's
    // quantity from the write. One mutation per distinct offerVariantId,
    // one batched call for the WHOLE set this cancellation restores -
    // never a loop of single-offer calls (this service's own top
    // comment explains why).
    const qtyByOffer = new Map<string, number>();
    for (const item of items) {
      qtyByOffer.set(
        item.offerVariantId,
        (qtyByOffer.get(item.offerVariantId) ?? 0) + item.quantity,
      );
    }
    const siblingBranches = await tx.storeBranch.findMany({
      where: {
        vendorId: order.vendorId,
        isPhysical: true,
        archivedAt: null,
        id: { not: order.branchId },
      },
      select: { id: true },
    });
    const siblingBranchIds = siblingBranches.map((b) => b.id);
    const restockResults = await lockOffersWideForRestock(
      tx,
      [...qtyByOffer.entries()].map(([offerVariantId, quantity]) => ({
        vendorId: order.vendorId,
        branchId: order.branchId,
        offerVariantId,
        quantityDelta: quantity,
        siblingBranchIds,
      })),
    );

    // «إدارة مخزون الفرع v1» (2026-11-22): the stock log line of each
    // restock just done (same transaction; the restock itself is unchanged).
    // The role is the actor's at this moment: the shopper, the platform, the
    // system (a sweep - no actor), or the staff member's store role.
    let actorRole: string | null;
    if (initiatedBy === 'CUSTOMER_REQUEST') actorRole = 'CUSTOMER';
    else if (initiatedBy === 'PLATFORM_ADMIN') actorRole = 'PLATFORM_STAFF';
    else if (initiatedBy === 'SYSTEM' || !actorId) actorRole = 'SYSTEM';
    else {
      const member = await tx.vendorUser.findFirst({
        where: { vendorId: order.vendorId, userId: actorId },
        select: { role: true },
      });
      actorRole = member?.role ?? null; // unknown: never guessed
    }
    for (const [offerVariantId, quantity] of qtyByOffer) {
      const restock = restockResults.get(`${order.branchId}:${offerVariantId}`);
      if (!restock) continue;
      await tx.stockMovement.create({
        data: {
          vendorId: order.vendorId,
          branchId: order.branchId,
          offerVariantId,
          quantityDelta: quantity,
          resultingQuantity: restock.targetStock.quantity,
          reason: 'ORDER_CANCEL_RESTOCK',
          reasonNote: 'إلغاء طلب أونلاين - إعادة إلى المخزون',
          actorId,
          actorRole,
          branchOrderId: order.id,
        },
      });
    }

    const isOnline = order.paymentMethod === 'ONLINE';
    let refundedAmount = new Decimal(0);

    for (const item of items) {
      await tx.branchOrderItem.update({
        where: { id: item.id },
        data: { cancelledAt: new Date(), cancelledReason: reasonText },
      });
      if (isOnline) {
        const itemAmount = toDecimal(item.unitPrice).times(item.quantity);
        await tx.branchOrderRefund.create({
          data: {
            branchOrderId: order.id,
            branchOrderItemId: item.id,
            paymentTransactionId: order.paymentTransactionId,
            amount: itemAmount.toFixed(2),
            reason,
            initiatedBy,
            approvedByUserId: actorId,
            // Sprint 21: a cancellation-driven refund is always
            // ONLINE_GATEWAY - this whole branch is gated by
            // `isOnline` above, same as every other refund row this
            // service writes (COD never reaches here at all).
            method: 'ONLINE_GATEWAY',
          },
        });
        refundedAmount = refundedAmount.plus(itemAmount);
      }
    }

    // Sprint 24 (FR-FAV-004, final decision #4): OFFER favorites only -
    // fires per distinct offerVariant restored, only on a genuine
    // sold-out-everywhere -> available transition (never a single
    // branch's local crossing), same gate as inventory.controller.ts's
    // own manual-restock alert.
    for (const offerVariantId of qtyByOffer.keys()) {
      const restock = restockResults.get(`${order.branchId}:${offerVariantId}`);
      if (restock?.before === 0 && (restock.after ?? 0) > 0) {
        await enqueueFavoriteNotification(tx, this.outbox, {
          eventType: 'favorite.back_in_stock',
          alertType: 'BACK_IN_STOCK',
          offerVariantId,
          payload: {
            vendor_id: order.vendorId,
            offer_variant_id: offerVariantId,
          },
        });
        await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
          vendorId: order.vendorId,
          offerVariantId,
        });
      }
    }

    // All active items are now cancelled - whole order closes.
    const remainingActive = await tx.branchOrderItem.count({
      where: { branchOrderId: order.id, cancelledAt: null },
    });
    const orderClosed = remainingActive === 0;

    if (!orderClosed) {
      await this.auditLog.record(
        {
          actorId,
          correlationId,
          action: 'branch_order_item.cancelled',
          entityType: 'BranchOrder',
          entityId: order.id,
          afterState: {
            cancelled_item_ids: items.map((i) => i.id),
            reason: reasonText,
          },
        },
        tx,
      );
      return { orderClosed: false, refundedAmount };
    }

    if (
      isOnline &&
      order.fulfilmentMethod === 'DELIVERY' &&
      order.deliveryFee !== null
    ) {
      const feeAmount = toDecimal(order.deliveryFee);
      await tx.branchOrderRefund.create({
        data: {
          branchOrderId: order.id,
          branchOrderItemId: null,
          paymentTransactionId: order.paymentTransactionId,
          amount: feeAmount.toFixed(2),
          reason: BranchOrderRefundReason.DELIVERY_FEE,
          initiatedBy,
          approvedByUserId: actorId,
          method: 'ONLINE_GATEWAY',
        },
      });
      refundedAmount = refundedAmount.plus(feeAmount);
    }

    const terminalStatus: BranchOrderStatus = isOnline
      ? 'REFUNDED'
      : 'CANCELLED';
    await this.branchOrderService.transition(
      tx,
      order.id,
      terminalStatus,
      actorId,
      correlationId,
      {
        ...(reasonText !== null ? { cancellationReason: reasonText } : {}),
        ...extraTransitionData,
      },
    );

    return { orderClosed: true, refundedAmount };
  }
}
