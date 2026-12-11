import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomInt } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { lockBranchOperationalStatus } from '../common/branch-operational-lock.util';
import {
  lockOfferWideForRestock,
  lockOffersWideForRestock,
  lockSweepOrCreateStockRow,
} from '../checkout/stock-lock.util';
import {
  enqueueFavoriteNotification,
  enqueueVariantAvailabilityNotifications,
} from '../favorites/favorite-alerts.util';
import {
  computeEffectivePrice,
  toDecimal,
} from '../offers/pricing/effective-price.util';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { ReturnStoreEventType } from '../outbox/return-store-events';
import { PlatformAlertRecipientsService } from '../platform-alerts/platform-alert-recipients.service';
import { PrismaService } from '../prisma/prisma.service';
import { enqueueReturnEscalationAlert } from './return-escalation-alert';
import {
  checkReturnEligibility,
  computeExchangeSettlement,
  isOutcomeAllowedBySnapshot,
} from './return-policy.util';
import {
  SIZE_GUIDE_SNAPSHOT_SELECT,
  sizeGuideSnapshotDto,
} from '../size-guides/size-guide-snapshot';
import {
  assertNotOwnBranchOrder,
  assertNotOwnReturn,
} from '../common/self-decision.util';
import Decimal from 'decimal.js';
import { loadOpeningStates } from '../common/branch-opening.util';
import { computeRemainingRefundable } from '../orders/branch-order-money.util';
import {
  COUNTER_REFUSAL_REASONS,
  MAX_NOTE,
  MIN_NOTE,
  OWNER_REASONS_BY_DECISION,
  UNIT_CONDITIONS,
  codeExpiryAtApproval,
  dropoffDeadline,
  isRestocked,
  paidForOrder,
  piecesAmount,
  returnRefund,
  summarize,
  type CounterRefusalReason,
  type OwnerDecision,
  type UnitCondition,
  type UnitInput,
} from './return-cycle.rules';
import {
  RETURN_VIEW_INCLUDE,
  allowedBranchId,
  branchForReturn,
  deadlineAt,
  itemView,
  moneyView,
  receiptView,
  replacementView,
  variantImages,
  type ReturnViewRow,
} from './return-views';

type StoreRole = 'OWNER' | 'BRANCH_EMPLOYEE';
import { OFFER_NOT_HELD, OPEN_HOLD_SELECT } from '../offers/platform-hold.util';

const RETURN_CODE_MAX_ATTEMPTS = 10;
const VENDOR_REVIEW_SLA_HOURS = 48;
const DISPUTE_WINDOW_DAYS = 7;
// (Sprint 21b's 24-hour exchange hold was replaced on 2026-11-26 by the
// owner's one rule for every code: the return deadline or 24 h after the
// approval, whichever is later - see codeExpiryAtApproval().)

// Every status except these three blocks a second concurrent/duplicate
// Return for the same item - see Return's own partial unique index
// comment (migration SQL) for the exact reasoning, repeated here only
// so the application-layer courtesy pre-check (a clean 409 instead of
// a raw constraint-violation error) stays in sync with the DB-level
// guarantee.
const RESUBMISSION_ALLOWED_STATUSES = [
  'REJECTED_CLOSED',
  'EXPIRED',
  'CANCELLED_BY_CUSTOMER',
] as const;

/**
 * IX-P1 (2026-11-23): the drop-off code is a credential - whoever holds it
 * can make a store record a receipt and a refund - so it comes from the
 * CSPRNG (`crypto.randomInt`, uniform over 000000-999999), never from
 * `Math.random`. Same 6-digit format as before. Uniqueness among the
 * store's OPEN codes is the partial unique index `returns_active_code_key`
 * (vendorId, code) WHERE status = 'APPROVED_AWAITING_DROPOFF'; a collision
 * is retried by createCodeWithRetry() (RETURN_CODE_MAX_ATTEMPTS).
 */
export function generateReturnCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/** The AuditLog action name for an APPROVE decision specifically -
 * distinct for an EXCHANGE outcome, shared by decide() and
 * resolveEscalation() (both go through approveReturn()). Each
 * caller's own REJECT action name differs between the two (store
 * rejection vs. admin's final one) and is kept inline at each call
 * site, unrelated to this. */
function approveAuditAction(desiredOutcome: string): string {
  return desiredOutcome === 'EXCHANGE'
    ? 'return.exchange_approved'
    : 'return.approved';
}

interface ExchangeSettlementRow {
  originalTotal: unknown;
  replacementTotal: unknown;
  netAmount: unknown;
  direction: string;
}

function settlementDto(s: ExchangeSettlementRow | null | undefined) {
  if (!s) return null;
  return {
    original_total: Number(s.originalTotal),
    replacement_total: Number(s.replacementTotal),
    net_amount: Number(s.netAmount),
    direction: s.direction,
  };
}

function returnDto(r: {
  id: string;
  status: string;
  reason: string;
  reasonNote: string | null;
  photoUrls: string[];
  code: string | null;
  codeExpiresAt: Date | null;
  rejectedAt: Date | null;
  disputeDeadlineAt: Date | null;
  rejectionReason: string | null;
  escalatedAt: Date | null;
  receivingBranchId: string | null;
  receivedAt: Date | null;
  itemCondition: string | null;
  createdAt: Date;
  desiredOutcome: string;
  replacementOfferVariantId: string | null;
  replacementBranchId: string | null;
  replacementUnitPriceSnapshot: unknown;
  exchangeSettlement?: ExchangeSettlementRow | null;
  dropoffDeadlineAt?: Date | null;
  ownerDecision?: string | null;
  counterRefusalReasonCode?: string | null;
  refundPaidOutAt?: Date | null;
  exchangeFallbackReason?: string | null;
}) {
  return {
    // «دورة الإرجاعات V1» (codes and dates only - never an internal note)
    dropoff_deadline_at: r.dropoffDeadlineAt ?? null,
    owner_decision: r.ownerDecision ?? null,
    counter_refusal_reason_code: r.counterRefusalReasonCode ?? null,
    refund_paid_out_at: r.refundPaidOutAt ?? null,
    exchange_fallback_reason: r.exchangeFallbackReason ?? null,
    id: r.id,
    status: r.status,
    reason: r.reason,
    reason_note: r.reasonNote,
    photo_urls: r.photoUrls,
    code: r.code,
    code_expires_at: r.codeExpiresAt,
    rejected_at: r.rejectedAt,
    dispute_deadline_at: r.disputeDeadlineAt,
    rejection_reason: r.rejectionReason,
    escalated_at: r.escalatedAt,
    receiving_branch_id: r.receivingBranchId,
    received_at: r.receivedAt,
    item_condition: r.itemCondition,
    created_at: r.createdAt,
    desired_outcome: r.desiredOutcome,
    replacement_offer_variant_id: r.replacementOfferVariantId,
    replacement_branch_id: r.replacementBranchId,
    replacement_unit_price_snapshot:
      r.replacementUnitPriceSnapshot != null
        ? Number(r.replacementUnitPriceSnapshot)
        : null,
    settlement: settlementDto(r.exchangeSettlement),
  };
}

/** PD-4: a return for review, with the size-guide version its item was bought under. */
/**
 * IX-P1 (2026-11-23, same policy as the pickup code): the raw return code
 * is ONLY for the shopper who asked for the return, through her own
 * customer-scoped routes (submit / list / get / cancel / dispute). Every
 * other reader - the originating branch's owner or employees, and
 * platform staff resolving an escalation - gets the same DTO WITHOUT the
 * `code` key (code_expires_at stays: a date, not a credential). The code
 * is the proof the shopper is at the counter with the item; a store user
 * who could read it could record a receipt and a refund alone.
 */
/**
 * IX-P1 / IX-P2: who may receive a return WHERE - read fresh from the
 * membership, never from the request. An employee only at her own assigned
 * branch; the owner at any branch of her store (the same-vendor check is
 * the caller's). Used FIRST by redeem() and by the code preview (lookup), so
 * a refusal writes nothing and says nothing about the code.
 */
export async function assertMayReceiveAt(
  client: { vendorUser: Prisma.TransactionClient['vendorUser'] },
  vendorId: string,
  actorUserId: string,
  receivingBranchId: string,
): Promise<{ role: StoreRole; branchId: string | null }> {
  const actor = await client.vendorUser.findFirst({
    where: { userId: actorUserId, vendorId, status: 'ACTIVE' },
    select: { role: true, branchId: true },
  });
  if (!actor) {
    throw new ForbiddenException({
      code: 'NOT_VENDOR_MEMBER',
      message: 'Only an active member of this store can receive a return',
    });
  }
  if (
    actor.role === 'BRANCH_EMPLOYEE' &&
    actor.branchId !== receivingBranchId
  ) {
    throw new ForbiddenException({
      code: 'RECEIVING_BRANCH_NOT_ASSIGNED',
      message: 'A branch employee can receive a return only at her own branch',
    });
  }
  return { role: actor.role as StoreRole, branchId: actor.branchId };
}

/**
 * «دورة الإرجاعات V1»: the counter may act only at the ONE branch allowed
 * for this return (the order's own branch) - for the owner too. Checked
 * after the code is known (nothing is written on a refusal).
 */
function assertAllowedBranch(
  r: Parameters<typeof allowedBranchId>[0],
  receivingBranchId: string,
): void {
  if (allowedBranchId(r) !== receivingBranchId) {
    throw new ConflictException({
      code: 'RETURN_WRONG_BRANCH',
      message:
        'This return can be handed in only at the branch that fulfilled the order',
      details: [{ allowed_branch_id: allowedBranchId(r) }],
    });
  }
}

/** A trimmed note within the limits, required when `required`. */
function cleanNote(
  raw: string | null | undefined,
  required: boolean,
  code: string,
): string | null {
  const v = (raw ?? '').trim();
  if (!v) {
    if (required) {
      throw new BadRequestException({
        code,
        message: `A note of at least ${MIN_NOTE} characters is required`,
      });
    }
    return null;
  }
  if (v.length < MIN_NOTE && required) {
    throw new BadRequestException({
      code,
      message: `A note of at least ${MIN_NOTE} characters is required`,
    });
  }
  if (v.length > MAX_NOTE) {
    throw new BadRequestException({
      code: 'RETURN_NOTE_TOO_LONG',
      message: `A note is at most ${MAX_NOTE} characters`,
    });
  }
  return v;
}

/**
 * Her dispute is open: a store rejection still inside its dispute window, or
 * a dispute already with the platform (ESCALATED).
 */
export function isDisputeOpen(
  r: { status: string; disputeDeadlineAt: Date | null },
  now: Date,
): boolean {
  if (r.status === 'ESCALATED') return true;
  return (
    r.status === 'REJECTED' &&
    r.disputeDeadlineAt !== null &&
    r.disputeDeadlineAt > now
  );
}

function withoutCode<T extends { code: unknown }>(dto: T): Omit<T, 'code'> {
  const copy: Partial<T> = { ...dto };
  delete copy.code;
  return copy as Omit<T, 'code'>;
}

function withSizeGuide(
  r: Parameters<typeof returnDto>[0] & {
    branchOrderItem: {
      sizeGuideVersionSnapshot: Parameters<typeof sizeGuideSnapshotDto>[0];
    };
  },
) {
  return {
    ...returnDto(r),
    size_guide: sizeGuideSnapshotDto(
      r.branchOrderItem.sizeGuideVersionSnapshot,
    ),
  };
}

/**
 * Review-round requirement: redeem() is deliberately reachable by any
 * employee/owner of ANY branch of this vendor (PDR-031's cross-branch
 * acceptance) - but reason_note/photo_urls/rejection_reason/code are
 * only for the customer, the ORIGINATING branch's own staff, and
 * PLATFORM_ADMIN (same privacy convention as Sprint 20b's
 * internalStoreNote). The full returnDto() above must never be the
 * response to a redeem call - this is the only safe subset.
 */
function redeemResultDto(
  r: {
    id: string;
    status: string;
    receivingBranchId: string | null;
    receivedAt: Date | null;
    itemCondition: string | null;
  },
  settlement?: ExchangeSettlementRow | null,
  refund?: { amount: number; method: 'ONLINE_GATEWAY' | 'COD_CASH' } | null,
  inspection?: { units: Record<string, number>; awaiting_owner: boolean },
) {
  return {
    // «دورة الإرجاعات V1»: the pieces counted by condition, and whether the
    // owner must decide before any money (never the inspection notes)
    units: inspection?.units ?? null,
    awaiting_owner: inspection?.awaiting_owner ?? false,
    // a recorded refund is DUE until a member confirms the hand-over
    refund_payout: refund ? ('DUE' as const) : null,
    id: r.id,
    status: r.status,
    receiving_branch_id: r.receivingBranchId,
    received_at: r.receivedAt,
    item_condition: r.itemCondition,
    // EXCHANGED is only ever reached via the EXCHANGE outcome, so the
    // status alone determines this - no need to thread desiredOutcome
    // through every caller's input shape.
    desired_outcome: r.status === 'EXCHANGED' ? 'EXCHANGE' : 'RETURN',
    // Sprint 21b: the redeeming staff member NEEDS this to do the cash
    // hand-over correctly - still privacy-safe, same as the rest of
    // this DTO (never reason_note/photo_urls/rejection_reason/code).
    settlement: settlementDto(settlement),
    // IX-P2: a RETURN's refund as recorded in this same transaction - the
    // counter must know what to hand back (COD_CASH) or that an online
    // refund was recorded (ONLINE_GATEWAY). null for an exchange.
    refund: refund ?? null,
  };
}

/**
 * Sprint 21 (EPIC-RET). The full Return lifecycle - submit, customer
 * cancel/dispute, vendor decide, vendor redeem, admin escalation
 * decision. See Return's own schema.prisma comment for the state
 * machine and the partial-unique-index invariants this service's own
 * pre-checks mirror (but never replace - the DB constraint is the
 * real guarantee under concurrency, these are only for a clean error
 * message on the common, non-racing path).
 */
@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly outbox: OutboxEventService,
    private readonly alertRecipients: PlatformAlertRecipientsService,
    private readonly flags: FeatureFlagsService,
  ) {}

  // ============================================================
  // Customer-facing
  // ============================================================

  async submit(
    customerId: string,
    actorUserId: string,
    branchOrderId: string,
    itemId: string,
    dto: {
      reason: string;
      reason_note?: string;
      photo_urls?: string[];
      desired_outcome?: 'RETURN' | 'EXCHANGE';
      replacement_offer_variant_id?: string;
      replacement_branch_id?: string;
    },
    correlationId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM branch_order_items WHERE id = ${itemId} FOR UPDATE`;
      const item = await tx.branchOrderItem.findUnique({
        where: { id: itemId },
        include: {
          branchOrder: {
            include: {
              customerOrder: { select: { customerId: true } },
              branch: { select: { isPhysical: true, archivedAt: true } },
            },
          },
          offerVariant: { select: { vendorOfferId: true } },
        },
      });
      if (
        !item ||
        item.branchOrderId !== branchOrderId ||
        item.branchOrder.customerOrder.customerId !== customerId
      ) {
        throw new NotFoundException({
          code: 'BRANCH_ORDER_ITEM_NOT_FOUND',
          message: 'Order item not found',
        });
      }
      // «دورة الإرجاعات V1»: only the branch that fulfilled the order
      // receives its return - it must have a counter (physical) and still
      // operate (not archived).
      if (!item.branchOrder.branch.isPhysical) {
        throw new ConflictException({
          code: 'RETURN_BRANCH_NOT_PHYSICAL',
          message:
            'This order was fulfilled by an online-only branch, which has no counter to receive a return',
        });
      }
      if (item.branchOrder.branch.archivedAt !== null) {
        throw new ConflictException({
          code: 'RETURN_BRANCH_UNAVAILABLE',
          message: 'The branch that fulfilled this order no longer operates',
        });
      }
      // A piece already inspected at the counter (accepted, refused by the
      // owner...) is never asked for again.
      const inspectedBefore = await tx.return.findFirst({
        where: { branchOrderItemId: itemId, inspectedAt: { not: null } },
        select: { id: true },
      });
      if (inspectedBefore) {
        throw new ConflictException({
          code: 'RETURN_ALREADY_INSPECTED',
          message: 'This item was already inspected for a return',
        });
      }
      if (item.cancelledAt !== null) {
        throw new ConflictException({
          code: 'ITEM_CANCELLED_NOT_RETURNABLE',
          message:
            'A cancelled item was never delivered and cannot be returned',
        });
      }

      const order = item.branchOrder;
      const eligibility = checkReturnEligibility(
        {
          status: order.status,
          fulfilmentMethod: order.fulfilmentMethod,
          paymentMethod: order.paymentMethod,
          deliveredAt: order.deliveredAt,
          pickedUpAt: order.pickedUpAt,
          codCollectedAt: order.codCollectedAt,
          returnPolicySnapshotEnabled: order.returnPolicySnapshotEnabled,
          returnPolicySnapshotMode: order.returnPolicySnapshotMode,
          returnPolicySnapshotWindowDays: order.returnPolicySnapshotWindowDays,
        },
        new Date(),
      );
      if (!eligibility.eligible) {
        throw new ConflictException({
          code: 'NOT_ELIGIBLE_FOR_RETURN',
          message: `This item is not eligible for return (${eligibility.reasonCode})`,
          details: [{ reason_code: eligibility.reasonCode }],
        });
      }

      // Sprint 21b: the desired outcome is judged against THIS ORDER's
      // own frozen snapshot, never the vendor's live policy - the
      // outcome itself only ever defaults to RETURN, never silently
      // "upgraded" to EXCHANGE just because that's all the policy
      // permits (an EXCHANGE_ONLY store still requires the customer to
      // actually ask for one, via the replacement fields below).
      const desiredOutcome: 'RETURN' | 'EXCHANGE' =
        dto.desired_outcome ?? 'RETURN';
      // «دورة الإرجاعات V1» (owner's correction): an exchange-only store is
      // never turned into a refund - with no replacement the request waits.
      if (
        !isOutcomeAllowedBySnapshot(
          order.returnPolicySnapshotMode,
          desiredOutcome,
        )
      ) {
        throw new ConflictException({
          code: 'OUTCOME_NOT_ALLOWED_BY_POLICY',
          message: `This store's return policy at the time of purchase does not allow a ${desiredOutcome} outcome`,
        });
      }

      let replacementUnitPriceSnapshot: string | null = null;
      let awaitingReplacementAt: Date | null = null;
      if (desiredOutcome === 'EXCHANGE') {
        if (!dto.replacement_offer_variant_id) {
          throw new BadRequestException({
            code: 'REPLACEMENT_REQUIRED',
            message:
              'replacement_offer_variant_id is required for an EXCHANGE outcome',
          });
        }
        // «دورة الإرجاعات V1»: the exchange happens at the order's own
        // branch, from its stock - a different branch is refused.
        if (
          dto.replacement_branch_id &&
          dto.replacement_branch_id !== order.branchId
        ) {
          throw new BadRequestException({
            code: 'REPLACEMENT_BRANCH_MUST_BE_ORDER_BRANCH',
            message:
              'An exchange is handed over only at the branch that fulfilled the order',
          });
        }
        dto.replacement_branch_id = order.branchId;
        const replacementVariant =
          await this.validateReplacementVariantAndBranch(
            tx,
            item.vendorId,
            item.offerVariantId,
            item.offerVariant.vendorOfferId,
            dto.replacement_offer_variant_id,
            order.branchId,
          );
        replacementUnitPriceSnapshot = computeEffectivePrice({
          basePrice: replacementVariant.basePrice,
          salePrice: replacementVariant.salePrice,
          discountPercent: replacementVariant.discountPercent,
          discountStartAt: replacementVariant.discountStartAt,
          discountEndAt: replacementVariant.discountEndAt,
        }).toFixed(2);
        // an exchange-only store with the chosen replacement not in stock at
        // the branch: the request waits (for the stock / the store's decision)
        if (
          order.returnPolicySnapshotMode === 'EXCHANGE_ONLY' &&
          !(await this.variantAvailableAt(
            tx,
            item.vendorId,
            dto.replacement_offer_variant_id,
            order.branchId,
            item.quantity,
          ))
        ) {
          awaitingReplacementAt = new Date();
        }
      }

      const openExisting = await tx.return.findFirst({
        where: {
          branchOrderItemId: itemId,
          status: { notIn: [...RESUBMISSION_ALLOWED_STATUSES] },
        },
      });
      if (openExisting) {
        throw new ConflictException({
          code: 'RETURN_ALREADY_EXISTS',
          message:
            'This item already has an open or completed return - see the partial unique index comment on Return for which statuses allow resubmission',
        });
      }

      const now = new Date();
      let created;
      try {
        created = await tx.return.create({
          data: {
            vendorId: item.vendorId,
            branchOrderItemId: itemId,
            reason: dto.reason as never,
            reasonNote: dto.reason_note ?? null,
            photoUrls: dto.photo_urls ?? [],
            status: 'REQUESTED',
            vendorReviewDueAt: new Date(
              now.getTime() + VENDOR_REVIEW_SLA_HOURS * 60 * 60 * 1000,
            ),
            // «دورة الإرجاعات V1»: 14 days from delivery / pickup, shown
            // to the customer from now on.
            dropoffDeadlineAt: eligibility.windowExpiresAt ?? null,
            awaitingReplacementAt,
            desiredOutcome,
            replacementOfferVariantId:
              desiredOutcome === 'EXCHANGE'
                ? dto.replacement_offer_variant_id
                : null,
            replacementBranchId:
              desiredOutcome === 'EXCHANGE' ? dto.replacement_branch_id : null,
            replacementUnitPriceSnapshot,
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictException({
            code: 'RETURN_ALREADY_EXISTS',
            message: 'This item already has an open or completed return',
          });
        }
        throw err;
      }

      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.requested',
          entityType: 'Return',
          entityId: created.id,
          afterState: {
            branch_order_item_id: itemId,
            reason: dto.reason,
            desired_outcome: desiredOutcome,
          },
        },
        tx,
      );
      await this.notifyBranch(
        tx,
        order.vendorId,
        order.branchId,
        'return.requested',
        { return_id: created.id, branch_order_id: branchOrderId },
      );
      return returnDto(created);
    });
  }

  /**
   * Sprint 21b (review-round requirement §3): the full server-side
   * replacement validation, re-run VERBATIM under lock inside
   * approveReturn() - never trusted from the UI picker, which is only
   * ever a convenience (see listExchangeOptions()). Checks, in order:
   * (1) a different variant than the original item's own, (2) same
   * vendorId AND same vendorOfferId (colour/size swap only, never an
   * arbitrary product), (3) the branch belongs to this vendor,
   * (4) physical, APPROVED, not archived, (5) the offer/variant are
   * still sellable. The live stock-quantity check is deliberately
   * NOT here - it needs the real lock (lockSweepOrCreateStockRow),
   * which only approveReturn() takes, at the one moment that actually
   * commits a reservation.
   */
  private async validateReplacementVariantAndBranch(
    tx: Prisma.TransactionClient,
    vendorId: string,
    originalOfferVariantId: string,
    originalVendorOfferId: string,
    replacementOfferVariantId: string,
    replacementBranchId: string,
  ) {
    if (replacementOfferVariantId === originalOfferVariantId) {
      throw new BadRequestException({
        code: 'REPLACEMENT_SAME_AS_ORIGINAL',
        message:
          'The replacement must be a different variant than the original item',
      });
    }
    // VIA phase 2C: a platform hold is placed under the vendor row's
    // FOR UPDATE lock; FOR SHARE here makes this check and a concurrent
    // hold serialize, so an exchange cannot slip past a hold being placed.
    // (Vendor before stock - the same order as the hold and confirm.)
    await tx.$queryRaw`SELECT 1 FROM vendors WHERE id = ${vendorId} FOR SHARE`;
    const replacementVariant = await tx.offerVariant.findFirst({
      where: { id: replacementOfferVariantId, vendorId },
      include: {
        vendorOffer: {
          select: {
            status: true,
            vendorId: true,
            platformHolds: OPEN_HOLD_SELECT,
          },
        },
      },
    });
    if (
      !replacementVariant ||
      replacementVariant.vendorOfferId !== originalVendorOfferId
    ) {
      throw new NotFoundException({
        code: 'REPLACEMENT_VARIANT_NOT_FOUND',
        message:
          'The replacement must be another variant of the same product listing',
      });
    }
    if (
      replacementVariant.vendorOffer.status !== 'ACTIVE' ||
      replacementVariant.vendorOffer.platformHolds.length > 0
    ) {
      throw new ConflictException({
        code: 'REPLACEMENT_NOT_AVAILABLE',
        message: 'The replacement is not currently sellable',
      });
    }
    const branch = await tx.storeBranch.findFirst({
      where: { id: replacementBranchId, vendorId },
    });
    if (!branch) {
      throw new NotFoundException({
        code: 'REPLACEMENT_BRANCH_NOT_FOUND',
        message: 'The replacement branch must belong to this vendor',
      });
    }
    if (
      !branch.isPhysical ||
      branch.verificationStatus !== 'APPROVED' ||
      branch.archivedAt !== null
    ) {
      throw new ConflictException({
        code: 'REPLACEMENT_BRANCH_NOT_AVAILABLE',
        message:
          'The replacement branch must be a real, verified, active branch',
      });
    }
    return replacementVariant;
  }

  async cancel(
    customerId: string,
    actorUserId: string,
    returnId: string,
    correlationId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.lockAndRequireOwnReturn(tx, customerId, returnId);
      if (r.status !== 'REQUESTED') {
        throw new ConflictException({
          code: 'RETURN_NOT_CANCELLABLE',
          message:
            'Only a return still pending the store decision (REQUESTED) can be cancelled by the customer',
        });
      }
      const updated = await tx.return.update({
        where: { id: returnId },
        data: { status: 'CANCELLED_BY_CUSTOMER' },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.cancelled_by_customer',
          entityType: 'Return',
          entityId: returnId,
          beforeState: { status: 'REQUESTED' },
          afterState: { status: 'CANCELLED_BY_CUSTOMER' },
        },
        tx,
      );
      // TB-15: the store is told (the customer made the change, so they
      // are not).
      await this.notifyStoreForReturn(
        tx,
        returnId,
        'return.cancelled_for_store',
      );
      return returnDto(updated);
    });
  }

  /**
   * «سأستلم القطعة وأُنهي الاعتراض» - from the CUSTOMER's own page only
   * (customer-scoped route): her explicit, recorded choice to collect a
   * refused piece while her dispute is open. It unlocks the hand-back with
   * her code; the dispute itself closes only at that hand-back. Once.
   */
  async chooseToCollectPieces(
    customerId: string,
    actorUserId: string,
    returnId: string,
    correlationId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.lockAndRequireOwnReturn(tx, customerId, returnId);
      if (!r.piecesReturnDueAt || r.piecesReturnedAt) {
        throw new ConflictException({
          code: 'NO_PIECES_TO_HAND_BACK',
          message: 'No refused piece of this return is waiting for you',
        });
      }
      if (!isDisputeOpen(r, new Date())) {
        throw new ConflictException({
          code: 'NO_OPEN_DISPUTE',
          message:
            'There is no open dispute - you can collect the piece with your code',
        });
      }
      if (r.piecesCollectionChosenAt) return returnDto(r);
      const updated = await tx.return.update({
        where: { id: r.id },
        data: { piecesCollectionChosenAt: new Date() },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.piece_collection_chosen',
          entityType: 'Return',
          entityId: r.id,
          afterState: { status: r.status, ends_dispute_at_hand_back: true },
        },
        tx,
      );
      return returnDto(updated);
    });
  }

  async dispute(
    customerId: string,
    actorUserId: string,
    returnId: string,
    correlationId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.lockAndRequireOwnReturn(tx, customerId, returnId);
      if (r.status !== 'REJECTED') {
        throw new ConflictException({
          code: 'RETURN_NOT_DISPUTABLE',
          message:
            'Only a store-level rejection (REJECTED), not yet closed, can be disputed',
        });
      }
      // she already chose to collect the piece and end her dispute
      if (r.piecesCollectionChosenAt) {
        throw new ConflictException({
          code: 'DISPUTE_ENDED_BY_CHOICE',
          message: 'You chose to collect the piece and end the dispute',
        });
      }
      if (!r.disputeDeadlineAt || new Date() > r.disputeDeadlineAt) {
        throw new ConflictException({
          code: 'DISPUTE_WINDOW_EXPIRED',
          message: 'The dispute window for this rejection has closed',
        });
      }
      const updated = await tx.return.update({
        where: { id: returnId },
        data: { status: 'ESCALATED', escalatedAt: new Date() },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.disputed',
          entityType: 'Return',
          entityId: returnId,
          beforeState: { status: 'REJECTED' },
          afterState: { status: 'ESCALATED' },
        },
        tx,
      );
      // TB-14: the dispute is now the platform's to decide. The
      // customer filed it themselves, so they get no notification.
      await enqueueReturnEscalationAlert(
        tx,
        this.outbox,
        this.alertRecipients,
        returnId,
        'CUSTOMER_DISPUTE',
      );
      return returnDto(updated);
    });
  }

  /** List the customer's own returns, newest first - the minimal
   * read-only plumbing the Orders/Returns UI needs to show "this item
   * already has a return, here's its status" without a client-side
   * returnId cache. */
  async listOwnReturns(customerId: string) {
    const rows = await this.prisma.return.findMany({
      where: {
        branchOrderItem: {
          branchOrder: { customerOrder: { customerId } },
        },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        branchOrderItem: {
          select: {
            id: true,
            branchOrderId: true,
            sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
            offerVariant: {
              select: {
                vendorOffer: { select: { titleAr: true, titleEn: true } },
              },
            },
          },
        },
        exchangeSettlement: true,
      },
    });
    return rows.map((r) => ({
      ...returnDto(r),
      branch_order_id: r.branchOrderItem.branchOrderId,
      branch_order_item_id: r.branchOrderItem.id,
      title_ar: r.branchOrderItem.offerVariant.vendorOffer.titleAr,
      title_en: r.branchOrderItem.offerVariant.vendorOffer.titleEn,
      size_guide: sizeGuideSnapshotDto(
        r.branchOrderItem.sizeGuideVersionSnapshot,
      ),
    }));
  }

  async getOwnReturn(customerId: string, returnId: string) {
    const r = await this.prisma.return.findFirst({
      where: {
        id: returnId,
        branchOrderItem: {
          branchOrder: { customerOrder: { customerId } },
        },
      },
      include: {
        ...RETURN_VIEW_INCLUDE,
        branchOrderItem: {
          include: {
            ...RETURN_VIEW_INCLUDE.branchOrderItem.include,
            sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
          },
        },
      },
    });
    if (!r) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return not found',
      });
    }
    return {
      ...(await this.shopperView(r)),
      size_guide: sizeGuideSnapshotDto(
        r.branchOrderItem.sizeGuideVersionSnapshot,
      ),
    };
  }

  /**
   * Sprint 21b (review-round requirement §2): a real, authenticated,
   * ownership-scoped data source for the customer's own replacement
   * picker - INDICATIVE ONLY, never a reservation. submit() and
   * approveReturn() (under a real lock) remain the only places
   * eligibility/availability is actually enforced. A variant is
   * omitted entirely unless it has a positive live quantity at AT
   * LEAST one eligible branch; a branch is omitted entirely unless it
   * is physical, APPROVED, and not archived.
   */
  async listExchangeOptions(
    customerId: string,
    branchOrderId: string,
    itemId: string,
  ) {
    const item = await this.prisma.branchOrderItem.findUnique({
      where: { id: itemId },
      include: {
        branchOrder: {
          include: { customerOrder: { select: { customerId: true } } },
        },
        offerVariant: { select: { vendorOfferId: true } },
      },
    });
    if (
      !item ||
      item.branchOrderId !== branchOrderId ||
      item.branchOrder.customerOrder.customerId !== customerId
    ) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_ITEM_NOT_FOUND',
        message: 'Order item not found',
      });
    }

    // «دورة الإرجاعات V1»: the order's own branch only (its stock).
    const branches = await this.prisma.storeBranch.findMany({
      where: {
        id: item.branchOrder.branchId,
        vendorId: item.vendorId,
        isPhysical: true,
        verificationStatus: 'APPROVED',
        archivedAt: null,
      },
      select: { id: true, name: true },
    });
    const branchIds = branches.map((b) => b.id);

    const variants = await this.prisma.offerVariant.findMany({
      where: {
        vendorOfferId: item.offerVariant.vendorOfferId,
        id: { not: item.offerVariantId },
        // VIA phase 2C: a held listing offers no replacement.
        vendorOffer: OFFER_NOT_HELD,
      },
      include: {
        branchStocks: {
          where: { branchId: { in: branchIds } },
          select: { branchId: true, quantity: true, reservedQuantity: true },
        },
      },
    });

    const variantsOut = variants
      .map((v) => ({
        id: v.id,
        colour: v.colour,
        size: v.size,
        price: computeEffectivePrice({
          basePrice: v.basePrice,
          salePrice: v.salePrice,
          discountPercent: v.discountPercent,
          discountStartAt: v.discountStartAt,
          discountEndAt: v.discountEndAt,
        }),
        // TB-1: which branches have it - never how many.
        available_at_branches: v.branchStocks
          .filter((s) => s.quantity - s.reservedQuantity > 0)
          .map((s) => ({ branch_id: s.branchId })),
      }))
      .map((v) => ({ ...v, available: v.available_at_branches.length > 0 }))
      // «دورة الإرجاعات V1»: an exchange-only store also lists what is out of
      // stock now - the request then waits for it (never a refund)
      .filter(
        (v) =>
          v.available ||
          item.branchOrder.returnPolicySnapshotMode === 'EXCHANGE_ONLY',
      );

    return {
      variants: variantsOut,
      branches: branches.map((b) => ({ id: b.id, name: b.name })),
    };
  }

  /** This replacement is free in this quantity at this branch now (indicative; approval locks and checks again). */
  private async variantAvailableAt(
    tx: Prisma.TransactionClient,
    vendorId: string,
    variantId: string,
    branchId: string,
    quantity: number,
  ): Promise<boolean> {
    const s = await tx.branchStock.findFirst({
      where: { vendorId, branchId, offerVariantId: variantId },
      select: { quantity: true, reservedQuantity: true },
    });
    return !!s && s.quantity - s.reservedQuantity >= quantity;
  }

  /**
   * «دورة الإرجاعات V1»: what the customer needs BEFORE asking - the piece,
   * the expected refund, the deadline, whether the order may be returned
   * now, and the one branch that receives it (address, opening hours).
   */
  async returnInfo(customerId: string, branchOrderId: string, itemId: string) {
    const item = await this.prisma.branchOrderItem.findUnique({
      where: { id: itemId },
      include: {
        branchOrder: {
          include: {
            customerOrder: { select: { customerId: true } },
            branch: {
              select: {
                id: true,
                name: true,
                addressText: true,
                lat: true,
                lng: true,
                isPhysical: true,
                archivedAt: true,
              },
            },
          },
        },
        offerVariant: {
          select: {
            sizeCode: true,
            vendorOffer: { select: { titleAr: true, titleEn: true } },
          },
        },
      },
    });
    if (
      !item ||
      item.branchOrderId !== branchOrderId ||
      item.branchOrder.customerOrder.customerId !== customerId
    ) {
      throw new NotFoundException({
        code: 'BRANCH_ORDER_ITEM_NOT_FOUND',
        message: 'Order item not found',
      });
    }
    const order = item.branchOrder;
    const eligibility = checkReturnEligibility(
      {
        status: order.status,
        fulfilmentMethod: order.fulfilmentMethod,
        paymentMethod: order.paymentMethod,
        deliveredAt: order.deliveredAt,
        pickedUpAt: order.pickedUpAt,
        codCollectedAt: order.codCollectedAt,
        returnPolicySnapshotEnabled: order.returnPolicySnapshotEnabled,
        returnPolicySnapshotMode: order.returnPolicySnapshotMode,
        returnPolicySnapshotWindowDays: order.returnPolicySnapshotWindowDays,
      },
      new Date(),
    );
    const images = await variantImages(this.prisma, item.vendorId, [
      item.offerVariantId,
    ]);
    // the same two refusals submit() gives: an open / done return, or a
    // piece already inspected at the counter
    const existing = await this.prisma.return.findFirst({
      where: {
        branchOrderItemId: itemId,
        OR: [
          { status: { notIn: [...RESUBMISSION_ALLOWED_STATUSES] } },
          { inspectedAt: { not: null } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    const reasonCode = !eligibility.eligible
      ? eligibility.reasonCode
      : !order.branch.isPhysical
        ? 'RETURN_BRANCH_NOT_PHYSICAL'
        : order.branch.archivedAt !== null
          ? 'RETURN_BRANCH_UNAVAILABLE'
          : existing
            ? 'RETURN_ALREADY_EXISTS'
            : null;
    return {
      eligible: reasonCode === null,
      reason_code: reasonCode,
      existing_return_id: existing?.id ?? null,
      mode: order.returnPolicySnapshotMode,
      payment_method: order.paymentMethod,
      deadline_at: eligibility.windowExpiresAt?.toISOString() ?? null,
      item: {
        title_ar: item.titleArSnapshot ?? item.offerVariant.vendorOffer.titleAr,
        title_en: item.titleEnSnapshot ?? item.offerVariant.vendorOffer.titleEn,
        color_name_ar: item.colorNameArSnapshot ?? item.colorLabelSnapshot,
        color_name_en: item.colorNameEnSnapshot ?? item.colorLabelSnapshot,
        color_hex: item.colorHexSnapshot,
        size_label:
          item.sizeLabelSnapshot ??
          item.sizeCodeSnapshot ??
          item.offerVariant.sizeCode,
        quantity: item.quantity,
        unit_price: Number(item.unitPrice),
        image_url: images.get(item.offerVariantId) ?? null,
      },
      expected_refund: piecesAmount(item.unitPrice, item.quantity).toNumber(),
      branch: await branchForReturn(
        this.prisma as unknown as Prisma.TransactionClient,
        order.branch,
      ),
    };
  }

  /** «دورة الإرجاعات V1»: the customer's own return, with everything her page shows. */
  private async shopperView(r: ReturnViewRow) {
    const images = await variantImages(this.prisma, r.vendorId, [
      r.branchOrderItem.offerVariantId,
      ...(r.replacementOfferVariant ? [r.replacementOfferVariant.id] : []),
    ]);
    const order = r.branchOrderItem.branchOrder;
    const allowed =
      allowedBranchId(r) === order.branchId
        ? order.branch
        : await this.prisma.storeBranch.findUniqueOrThrow({
            where: { id: allowedBranchId(r) },
            select: {
              id: true,
              name: true,
              addressText: true,
              lat: true,
              lng: true,
              isPhysical: true,
              archivedAt: true,
            },
          });
    const pieceWaiting = !!r.piecesReturnDueAt && !r.piecesReturnedAt;
    const open =
      ['REQUESTED', 'APPROVED_AWAITING_DROPOFF', 'ESCALATED'].includes(
        r.status,
      ) || pieceWaiting;
    return {
      ...returnDto(r),
      branch_order_id: order.id,
      branch_order_item_id: r.branchOrderItemId,
      title_ar: r.branchOrderItem.offerVariant.vendorOffer.titleAr,
      title_en: r.branchOrderItem.offerVariant.vendorOffer.titleEn,
      item: itemView(r, images),
      replacement: replacementView(r, images),
      money: moneyView(r),
      payment_method: order.paymentMethod,
      deadline_at: deadlineAt(r)?.toISOString() ?? null,
      // the branch matters while the piece is still to be handed in
      branch: open
        ? await branchForReturn(
            this.prisma as unknown as Prisma.TransactionClient,
            allowed,
          )
        : { id: allowed.id, name: allowed.name, address: allowed.addressText },
      receipt: receiptView(r),
      // she shows her code again to collect a refused piece
      piece_awaiting_collection: pieceWaiting,
      // owner's rule: while her dispute is open the code for the piece is
      // active only after HER choice «سأستلم القطعة وأُنهي الاعتراض»
      dispute_open: isDisputeOpen(r, new Date()),
      piece_collection_chosen_at:
        r.piecesCollectionChosenAt?.toISOString() ?? null,
      awaiting_replacement: !!r.awaitingReplacementAt,
    };
  }

  private async lockAndRequireOwnReturn(
    tx: Prisma.TransactionClient,
    customerId: string,
    returnId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
    const r = await tx.return.findFirst({
      where: {
        id: returnId,
        branchOrderItem: {
          branchOrder: { customerOrder: { customerId } },
        },
      },
    });
    if (!r) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return not found',
      });
    }
    return r;
  }

  // ============================================================
  // Vendor/branch-facing
  // ============================================================

  async listForBranch(vendorId: string, branchId: string) {
    const rows = await this.prisma.return.findMany({
      where: {
        vendorId,
        branchOrderItem: { branchOrder: { branchId } },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        exchangeSettlement: true,
        branchOrderItem: {
          select: {
            sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
          },
        },
      },
    });
    return rows.map((r) => withoutCode(withSizeGuide(r)));
  }

  // ============================================================
  // Admin-facing
  // ============================================================

  /** The admin escalation queue - ESCALATED only, the one status
   * resolveEscalation() actually acts on. */
  async listEscalated() {
    const rows = await this.prisma.return.findMany({
      where: { status: 'ESCALATED' },
      orderBy: { escalatedAt: 'asc' },
      include: {
        branchOrderItem: {
          select: {
            sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
          },
        },
      },
    });
    return rows.map((r) => withoutCode(withSizeGuide(r)));
  }

  async decide(
    vendorId: string,
    branchId: string,
    returnId: string,
    actorUserId: string,
    correlationId: string,
    dto: { decision: 'approve' | 'reject'; rejection_reason?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
      const r = await tx.return.findFirst({
        where: {
          id: returnId,
          vendorId,
          branchOrderItem: { branchOrder: { branchId } },
        },
      });
      if (!r) {
        throw new NotFoundException({
          code: 'RETURN_NOT_FOUND',
          message: 'Return not found for this branch',
        });
      }
      // TB-28: never a decision on one's own return.
      await assertNotOwnReturn(tx, returnId, actorUserId);
      if (r.status !== 'REQUESTED') {
        throw new ConflictException({
          code: 'RETURN_NOT_DECIDABLE',
          message: 'Only a REQUESTED return can be approved/rejected',
        });
      }

      let updated;
      if (dto.decision === 'approve') {
        updated = await this.approveReturn(tx, r, {
          actorId: actorUserId,
          correlationId,
        });
      } else {
        const now = new Date();
        updated = await tx.return.update({
          where: { id: returnId },
          data: {
            status: 'REJECTED',
            rejectedAt: now,
            disputeDeadlineAt: new Date(
              now.getTime() + DISPUTE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
            ),
            rejectionReason: dto.rejection_reason,
          },
        });
      }
      // an exchange-only request whose replacement is still missing: not
      // approved yet - it keeps waiting (approveReturn() audited it)
      if (updated.status === 'REQUESTED') {
        return {
          ...withoutCode(returnDto(updated)),
          awaiting_replacement: true,
        };
      }
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action:
            dto.decision === 'approve'
              ? approveAuditAction(r.desiredOutcome)
              : 'return.rejected',
          entityType: 'Return',
          entityId: returnId,
          beforeState: { status: 'REQUESTED' },
          afterState: { status: updated.status },
        },
        tx,
      );
      await this.notifyCustomerForReturn(
        tx,
        returnId,
        dto.decision === 'approve' ? 'return.approved' : 'return.rejected',
      );
      return withoutCode(returnDto(updated));
    });
  }

  /**
   * Sprint 21b (review-round requirement §1): the ONE place a return
   * or exchange is ever approved - decide() and resolveEscalation()
   * (PLATFORM_ADMIN, after ESCALATED) both call this and nothing else,
   * so an admin's approval can never skip the replacement-reservation
   * step a branch employee's own approval would otherwise require.
   * Caller must already hold the Return row lock (`FOR UPDATE`).
   */
  private async approveReturn(
    tx: Prisma.TransactionClient,
    r: { id: string; vendorId: string; branchOrderItemId: string } & {
      desiredOutcome: string;
      replacementOfferVariantId: string | null;
      replacementBranchId: string | null;
      dropoffDeadlineAt?: Date | null;
      awaitingReplacementAt?: Date | null;
    },
    ctx: { actorId: string | null; correlationId: string },
  ) {
    // «دورة الإرجاعات V1»: the code lives until the return's own deadline
    // (14 days from delivery / pickup), never less than 24 h after a late
    // approval.
    const deadline = await this.deadlineOf(tx, r);
    const now = new Date();
    const returnExpiry = codeExpiryAtApproval(deadline, now);
    if (r.desiredOutcome !== 'EXCHANGE') {
      return this.createCodeWithRetry(tx, r.id, returnExpiry);
    }

    const replacementBranchId = r.replacementBranchId!;
    const replacementOfferVariantId = r.replacementOfferVariantId!;

    // Review-round requirement §9: the branch may have been archived
    // (or the offer/variant turned unsellable) AFTER submit() but
    // BEFORE this approval - re-validate everything fresh, under the
    // SAME operational lock archive() itself takes, so one of the two
    // deterministically wins (see archive()'s own new check).
    await lockBranchOperationalStatus(tx, r.vendorId, replacementBranchId);
    const item = await tx.branchOrderItem.findUniqueOrThrow({
      where: { id: r.branchOrderItemId },
    });
    let unavailable = false;
    try {
      await this.validateReplacementVariantAndBranch(
        tx,
        r.vendorId,
        item.offerVariantId,
        (
          await tx.offerVariant.findUniqueOrThrow({
            where: { id: item.offerVariantId },
            select: { vendorOfferId: true },
          })
        ).vendorOfferId,
        replacementOfferVariantId,
        replacementBranchId,
      );
    } catch (err) {
      // the replacement itself stopped being sellable: a refund instead
      if (
        err instanceof ConflictException &&
        (err.getResponse() as { code?: string }).code ===
          'REPLACEMENT_NOT_AVAILABLE'
      ) {
        unavailable = true;
      } else {
        throw err;
      }
    }

    if (!unavailable) {
      const stock = await lockSweepOrCreateStockRow(
        tx,
        r.vendorId,
        replacementBranchId,
        replacementOfferVariantId,
      );
      const available = stock.quantity - stock.reservedQuantity;
      if (available >= item.quantity) {
        await tx.branchStock.update({
          where: { id: stock.id },
          data: { reservedQuantity: { increment: item.quantity } },
        });
        // owner's rule (2026-11-26): the code - and so the replacement's
        // hold - lasts until the return deadline, or 24 h after the
        // approval, whichever is later
        if (r.awaitingReplacementAt) {
          await tx.return.update({
            where: { id: r.id },
            data: { awaitingReplacementAt: null },
          });
        }
        return this.createCodeWithRetry(tx, r.id, returnExpiry);
      }
      unavailable = true;
    }

    // An exchange-only store (owner's correction): NO refund instead - the
    // request stays REQUESTED, marked as waiting for the replacement, for
    // the stock to come back or the store's decision (reject).
    const mode = (
      await tx.branchOrderItem.findUniqueOrThrow({
        where: { id: r.branchOrderItemId },
        select: { branchOrder: { select: { returnPolicySnapshotMode: true } } },
      })
    ).branchOrder.returnPolicySnapshotMode;
    if (mode === 'EXCHANGE_ONLY') {
      const waiting = await tx.return.update({
        where: { id: r.id },
        data: { awaitingReplacementAt: r.awaitingReplacementAt ?? now },
      });
      await this.auditLog.record(
        {
          actorId: ctx.actorId,
          correlationId: ctx.correlationId,
          action: 'return.awaiting_replacement',
          entityType: 'Return',
          entityId: r.id,
          afterState: {
            replacement_offer_variant_id: replacementOfferVariantId,
          },
        },
        tx,
      );
      return waiting;
    }

    // «دورة الإرجاعات V1» (a store that also refunds): no replacement at the
    // branch -> the return becomes a refund (never another product, never
    // store credit).
    await tx.return.update({
      where: { id: r.id },
      data: {
        desiredOutcome: 'RETURN',
        replacementOfferVariantId: null,
        replacementBranchId: null,
        replacementUnitPriceSnapshot: null,
        exchangeFallbackReason: 'REPLACEMENT_UNAVAILABLE',
      },
    });
    await this.auditLog.record(
      {
        actorId: ctx.actorId,
        correlationId: ctx.correlationId,
        action: 'return.exchange_fallback_to_refund',
        entityType: 'Return',
        entityId: r.id,
        beforeState: {
          desired_outcome: 'EXCHANGE',
          replacement_offer_variant_id: replacementOfferVariantId,
          replacement_branch_id: replacementBranchId,
        },
        afterState: {
          desired_outcome: 'RETURN',
          reason: 'REPLACEMENT_UNAVAILABLE',
        },
      },
      tx,
    );
    return this.createCodeWithRetry(tx, r.id, returnExpiry);
  }

  /** The return's drop-off deadline (a row from before V1: from its order). */
  private async deadlineOf(
    tx: Prisma.TransactionClient,
    r: { branchOrderItemId: string; dropoffDeadlineAt?: Date | null },
  ): Promise<Date> {
    if (r.dropoffDeadlineAt) return r.dropoffDeadlineAt;
    const item = await tx.branchOrderItem.findUniqueOrThrow({
      where: { id: r.branchOrderItemId },
      select: {
        branchOrder: {
          select: {
            fulfilmentMethod: true,
            deliveredAt: true,
            pickedUpAt: true,
            returnPolicySnapshotWindowDays: true,
          },
        },
      },
    });
    const o = item.branchOrder;
    const anchor =
      (o.fulfilmentMethod === 'DELIVERY' ? o.deliveredAt : o.pickedUpAt) ??
      new Date();
    return dropoffDeadline(anchor, o.returnPolicySnapshotWindowDays);
  }

  private async createCodeWithRetry(
    tx: Prisma.TransactionClient,
    returnId: string,
    codeExpiresAt: Date,
  ) {
    for (let attempt = 0; attempt < RETURN_CODE_MAX_ATTEMPTS; attempt++) {
      await tx.$executeRaw`SAVEPOINT return_code_attempt`;
      try {
        const updated = await tx.return.update({
          where: { id: returnId },
          data: {
            status: 'APPROVED_AWAITING_DROPOFF',
            code: generateReturnCode(),
            codeExpiresAt,
          },
        });
        await tx.$executeRaw`RELEASE SAVEPOINT return_code_attempt`;
        return updated;
      } catch (err) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT return_code_attempt`;
        if (isUniqueViolation(err) && attempt < RETURN_CODE_MAX_ATTEMPTS - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error(
      'unreachable: return code retry loop exhausted without returning or throwing',
    );
  }

  /**
   * «دورة الإرجاعات V1» - the counter receipt (POST vendors/:v/returns/redeem):
   * the code (scanned / typed) -> the preview (lookup) -> EVERY piece
   * inspected on its own -> this ONE irreversible transaction.
   *
   * Refused - nothing written - when: the actor may not receive at this
   * branch (IX-P1, checked first, says nothing about the code); the code is
   * invalid / used / expired; it is the actor's own order (TB-28); this is
   * not the return's allowed branch (the order's own branch - also for the
   * owner); the branch is closed now (its opening hours; no hours set = not
   * blocked); the pieces do not match the line (one inspection per piece,
   * exactly `quantity` of them - never another quantity or variant).
   *
   * Then: one immutable inspection row per piece; INTACT pieces back to
   * sellable stock (one RETURN_RESTOCK line), the others never; and
   *   - any CUSTOMER_DAMAGE piece -> AWAITING_OWNER_DECISION (no money yet;
   *     an exchange gives its replacement hold back and becomes a refund
   *     review), the owner is told;
   *   - else a RETURN -> the refund is RECORDED (REFUND_PROCESSING: «مستحق»,
   *     not paid) within what the order still has refundable;
   *   - else an EXCHANGE -> the replacement is handed over (EXCHANGED).
   * The code is never written to the audit, a log line or a store answer.
   * `item_condition` (older clients) still works: RESELLABLE = every piece
   * INTACT, DAMAGED = every piece MANUFACTURING_DEFECT (full refund, no
   * restock - its old meaning).
   */
  async redeem(
    vendorId: string,
    actorUserId: string,
    correlationId: string,
    dto: {
      code: string;
      receiving_branch_id: string;
      item_condition?: 'RESELLABLE' | 'DAMAGED';
      units?: { condition: string; note?: string }[];
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const actor = await assertMayReceiveAt(
        tx,
        vendorId,
        actorUserId,
        dto.receiving_branch_id,
      );
      const r = await this.lockApprovedByCode(tx, vendorId, dto.code);
      // TB-28: nobody accepts the code of their own return (it refunds or
      // hands over the replacement).
      await assertNotOwnBranchOrder(
        tx,
        r.branchOrderItem.branchOrderId,
        actorUserId,
      );
      if (!r.codeExpiresAt || new Date() > r.codeExpiresAt) {
        throw new ConflictException({
          code: 'RETURN_CODE_EXPIRED',
          message: 'This return code has expired',
        });
      }
      assertAllowedBranch(r, dto.receiving_branch_id);
      await this.assertBranchOpenForReturns(tx, dto.receiving_branch_id);

      if (r.desiredOutcome === 'EXCHANGE') {
        // Review-round requirement §9: re-check the branch is still live
        // under the SAME operational lock archive() takes - the branch may
        // have been archived after approval reserved stock there.
        await lockBranchOperationalStatus(tx, vendorId, r.replacementBranchId!);
        const freshBranch = await tx.storeBranch.findUniqueOrThrow({
          where: { id: r.replacementBranchId! },
        });
        if (
          freshBranch.verificationStatus !== 'APPROVED' ||
          freshBranch.archivedAt !== null
        ) {
          throw new ConflictException({
            code: 'REPLACEMENT_BRANCH_NOT_AVAILABLE',
            message: 'The replacement branch is no longer active',
          });
        }
      }

      await tx.$queryRaw`SELECT id FROM branch_order_items WHERE id = ${r.branchOrderItemId} FOR UPDATE`;
      const item = r.branchOrderItem;
      const order = item.branchOrder;
      const units = this.readUnits(dto, item.quantity);
      const sum = summarize(units);
      const now = new Date();

      // the pieces, once and for all
      await tx.returnUnitInspection.createMany({
        data: units.map((u, i) => ({
          returnId: r.id,
          unitIndex: i + 1,
          condition: u.condition,
          note: u.note ?? null,
          restocked: isRestocked(u.condition),
          inspectedById: actorUserId,
          inspectedByRole: actor.role,
        })),
      });
      const received = {
        receivingBranchId: dto.receiving_branch_id,
        receivedByUserId: actorUserId,
        receivedByRole: actor.role,
        receivedAt: now,
        inspectedAt: now,
        inspectedByUserId: actorUserId,
        inspectedByRole: actor.role,
        itemCondition:
          sum.intact === sum.total
            ? ('RESELLABLE' as const)
            : ('DAMAGED' as const),
      };
      const unitsAudit = {
        intact: sum.intact,
        manufacturing_defect: units.filter(
          (u) => u.condition === 'MANUFACTURING_DEFECT',
        ).length,
        wrong_item: units.filter((u) => u.condition === 'WRONG_ITEM').length,
        customer_damage: sum.damaged,
      };

      // ---- an exchange whose pieces all qualify: the replacement now ----
      if (r.desiredOutcome === 'EXCHANGE' && !sum.needsOwner) {
        const [finalReturn, settlement] = await this.fulfillExchange(
          tx,
          vendorId,
          actorUserId,
          correlationId,
          r,
          item,
          order,
          sum.intact,
          received,
          unitsAudit,
        );
        return redeemResultDto(finalReturn, settlement, null, {
          units: unitsAudit,
          awaiting_owner: false,
        });
      }

      if (r.desiredOutcome === 'EXCHANGE') {
        // a damaged / used piece: no exchange at the counter - the
        // replacement hold goes back, the owner decides as for a refund
        await this.releaseExchangeHold(tx, r, item.quantity);
        await tx.return.update({
          where: { id: r.id },
          data: {
            desiredOutcome: 'RETURN',
            replacementOfferVariantId: null,
            replacementBranchId: null,
            replacementUnitPriceSnapshot: null,
            exchangeFallbackReason: 'CUSTOMER_DAMAGE',
          },
        });
        await this.auditLog.record(
          {
            actorId: actorUserId,
            correlationId,
            action: 'return.exchange_fallback_to_refund',
            entityType: 'Return',
            entityId: r.id,
            beforeState: {
              desired_outcome: 'EXCHANGE',
              replacement_offer_variant_id: r.replacementOfferVariantId,
              replacement_branch_id: r.replacementBranchId,
            },
            afterState: {
              desired_outcome: 'RETURN',
              reason: 'CUSTOMER_DAMAGE',
            },
          },
          tx,
        );
      }

      await tx.return.update({
        where: { id: r.id },
        data: {
          ...received,
          status: sum.needsOwner ? 'AWAITING_OWNER_DECISION' : 'RECEIVED',
        },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.received',
          entityType: 'Return',
          entityId: r.id,
          beforeState: { status: 'APPROVED_AWAITING_DROPOFF' },
          afterState: {
            receiving_branch_id: dto.receiving_branch_id,
            item_condition: received.itemCondition,
            role: actor.role,
            units: unitsAudit,
            needs_owner: sum.needsOwner,
          },
        },
        tx,
      );

      if (sum.intact > 0) {
        await this.restockIntact(
          tx,
          vendorId,
          dto.receiving_branch_id,
          item.offerVariantId,
          sum.intact,
          r.id,
          actorUserId,
          actor.role,
        );
      }

      if (sum.needsOwner) {
        await this.notifyOwnersForDecision(tx, vendorId, order.branchId, r.id);
        await this.notifyCustomerForReturn(tx, r.id, 'return.processed');
        const after = await tx.return.findUniqueOrThrow({
          where: { id: r.id },
        });
        return redeemResultDto(after, null, null, {
          units: unitsAudit,
          awaiting_owner: true,
        });
      }

      const refund = await this.recordRefund(
        tx,
        r.id,
        null,
        'STAFF',
        actorUserId,
        correlationId,
      );
      const finalReturn = await tx.return.update({
        where: { id: r.id },
        // nothing left to refund on the order (earlier refunds took it):
        // the pieces are received, no money is due
        data: { status: refund ? 'REFUND_PROCESSING' : 'RECEIVED' },
      });
      await this.notifyCustomerForReturn(tx, r.id, 'return.processed');
      return redeemResultDto(
        finalReturn,
        null,
        refund
          ? { amount: refund.amount.toNumber(), method: refund.method }
          : null,
        { units: unitsAudit, awaiting_owner: false },
      );
    });
  }

  /** The approved return of this code, locked; the same refusal for a wrong, used or expired code. */
  private async lockApprovedByCode(
    tx: Prisma.TransactionClient,
    vendorId: string,
    code: string,
  ) {
    const candidate = await tx.return.findFirst({
      where: { vendorId, code, status: 'APPROVED_AWAITING_DROPOFF' },
      select: { id: true },
    });
    if (!candidate) {
      throw new ConflictException({
        code: 'INVALID_RETURN_CODE',
        message: 'This code is invalid, already used, or expired',
      });
    }
    await tx.$queryRaw`SELECT id FROM returns WHERE id = ${candidate.id} FOR UPDATE`;
    const r = await tx.return.findUniqueOrThrow({
      where: { id: candidate.id },
      include: { branchOrderItem: { include: { branchOrder: true } } },
    });
    if (r.status !== 'APPROVED_AWAITING_DROPOFF' || r.code !== code) {
      throw new ConflictException({
        code: 'INVALID_RETURN_CODE',
        message: 'This code is invalid, already used, or expired',
      });
    }
    return r;
  }

  /**
   * The hand-in happens during the branch's opening hours. A branch with no
   * hours set receives NO return until the owner sets them (owner's
   * correction, 2026-11-26).
   */
  private async assertBranchOpenForReturns(
    tx: Prisma.TransactionClient,
    branchId: string,
  ) {
    const state = (await loadOpeningStates(tx, [branchId])).get(branchId);
    if (!state || state.open_now === null) {
      throw new ConflictException({
        code: 'BRANCH_HOURS_NOT_SET',
        message:
          'This branch has no opening hours yet - returns are received once the owner sets them',
      });
    }
    if (state.open_now === false) {
      throw new ConflictException({
        code: 'BRANCH_CLOSED_FOR_RETURNS',
        message: 'Returns are received only while the branch is open',
        details: [{ next_open_at: state.next_open_at }],
      });
    }
  }

  /** One inspection per piece - exactly the line's quantity, closed conditions, a damage note. */
  private readUnits(
    dto: {
      item_condition?: 'RESELLABLE' | 'DAMAGED';
      units?: { condition: string; note?: string }[];
    },
    quantity: number,
  ): UnitInput[] {
    const raw: { condition: string; note?: string }[] =
      dto.units ??
      (dto.item_condition
        ? Array.from({ length: quantity }, () => ({
            condition:
              dto.item_condition === 'RESELLABLE'
                ? 'INTACT'
                : 'MANUFACTURING_DEFECT',
          }))
        : []);
    if (raw.length !== quantity) {
      throw new BadRequestException({
        code: 'RETURN_UNITS_MISMATCH',
        message: `This return covers exactly ${quantity} piece(s) - inspect each one`,
        details: [{ expected: quantity, received: raw.length }],
      });
    }
    return raw.map((u) => {
      if (!(UNIT_CONDITIONS as readonly string[]).includes(u.condition)) {
        throw new BadRequestException({
          code: 'RETURN_UNIT_CONDITION_INVALID',
          message: 'Unknown piece condition',
        });
      }
      const condition = u.condition as UnitCondition;
      return {
        condition,
        note: cleanNote(
          u.note,
          condition === 'CUSTOMER_DAMAGE',
          'DAMAGE_NOTE_REQUIRED',
        ),
      };
    });
  }

  /** INTACT pieces back to the branch's sellable stock (one log line). */
  private async restockIntact(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    offerVariantId: string,
    pieces: number,
    returnId: string,
    actorUserId: string,
    actorRole: StoreRole,
  ) {
    // Sprint 24 (FR-FAV-004): the offer-wide restock primitive - a correct,
    // phantom-row-free offer-wide BEFORE/AFTER for the back-in-stock alert.
    const siblingBranches = await tx.storeBranch.findMany({
      where: {
        vendorId,
        isPhysical: true,
        archivedAt: null,
        id: { not: branchId },
      },
      select: { id: true },
    });
    const restock = await lockOfferWideForRestock(tx, {
      vendorId,
      branchId,
      offerVariantId,
      quantityDelta: pieces,
      siblingBranchIds: siblingBranches.map((b) => b.id),
    });
    await tx.stockMovement.create({
      data: {
        vendorId,
        branchId,
        offerVariantId,
        quantityDelta: pieces,
        resultingQuantity: restock.targetStock.quantity,
        reason: 'RETURN_RESTOCK',
        reasonNote: `Return ${returnId} - ${pieces} piece(s) received intact`,
        returnId,
        actorId: actorUserId,
        actorRole,
      },
    });
    if (restock.before === 0 && (restock.after ?? 0) > 0) {
      await enqueueFavoriteNotification(tx, this.outbox, {
        eventType: 'favorite.back_in_stock',
        alertType: 'BACK_IN_STOCK',
        offerVariantId,
        payload: { vendor_id: vendorId, offer_variant_id: offerVariantId },
      });
      await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
        vendorId,
        offerVariantId,
      });
    }
  }

  /**
   * The refund row of a return, RECORDED (never claimed as paid): every
   * piece the rule accepts in full + what the owner granted for the damaged
   * ones (`grant`; null = the whole line), within what the order still has
   * refundable (what was paid minus every earlier refund). Null when it
   * comes to nothing (no row is written).
   */
  private async recordRefund(
    tx: Prisma.TransactionClient,
    returnId: string,
    grant: { autoPieces: number; granted: Decimal } | null,
    who: 'STAFF' | 'PLATFORM',
    approverUserId: string,
    correlationId?: string,
  ): Promise<{
    amount: Decimal;
    method: 'ONLINE_GATEWAY' | 'COD_CASH';
  } | null> {
    const r = await tx.return.findUniqueOrThrow({
      where: { id: returnId },
      include: { branchOrderItem: { include: { branchOrder: true } } },
    });
    const item = r.branchOrderItem;
    const order = item.branchOrder;
    await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${order.id} FOR UPDATE`;
    const earlier = await tx.branchOrderRefund.findMany({
      where: { branchOrderId: order.id },
      select: { amount: true },
    });
    const still = computeRemainingRefundable(paidForOrder(order), earlier);
    const { amount, capped } = returnRefund(
      item.unitPrice,
      grant ? grant.autoPieces : item.quantity,
      grant ? grant.granted : null,
      still,
    );
    if (amount.lessThanOrEqualTo(0)) return null;
    const method: 'ONLINE_GATEWAY' | 'COD_CASH' =
      order.paymentMethod === 'ONLINE' ? 'ONLINE_GATEWAY' : 'COD_CASH';
    await tx.branchOrderRefund.create({
      data: {
        branchOrderId: order.id,
        branchOrderItemId: item.id,
        paymentTransactionId:
          method === 'ONLINE_GATEWAY' ? order.paymentTransactionId : null,
        amount: amount.toFixed(2),
        reason: 'ITEM_RETURNED',
        initiatedBy: who === 'PLATFORM' ? 'PLATFORM_ADMIN' : 'STAFF',
        approvedByUserId: approverUserId,
        method,
        returnId,
      },
    });
    await this.auditLog.record(
      {
        actorId: approverUserId,
        correlationId: correlationId ?? returnId,
        action: 'return.refund_processed',
        entityType: 'Return',
        entityId: returnId,
        afterState: {
          amount: amount.toNumber(),
          method,
          payout: 'DUE',
          capped_to_paid: capped,
        },
      },
      tx,
    );
    return { amount, method };
  }

  private async releaseExchangeHold(
    tx: Prisma.TransactionClient,
    r: {
      vendorId: string;
      replacementBranchId: string | null;
      replacementOfferVariantId: string | null;
    },
    quantity: number,
  ) {
    if (!r.replacementBranchId || !r.replacementOfferVariantId) return;
    const stock = await lockSweepOrCreateStockRow(
      tx,
      r.vendorId,
      r.replacementBranchId,
      r.replacementOfferVariantId,
    );
    await tx.branchStock.update({
      where: { id: stock.id },
      data: { reservedQuantity: { decrement: quantity } },
    });
  }

  /**
   * «رفض عند الاستلام» (POST vendors/:v/returns/refuse-at-counter): the
   * piece brought is not this order's piece, or pieces are missing -
   * nothing is taken, no stock moves, no money. A closed reason (+ a note
   * for «سبب آخر»); the return becomes REJECTED with the usual 7-day dispute
   * right; an exchange gives its replacement hold back. The owner or that
   * branch's employee, at the allowed branch only.
   */
  async refuseAtCounter(
    vendorId: string,
    actorUserId: string,
    correlationId: string,
    dto: {
      code: string;
      receiving_branch_id: string;
      reason_code: string;
      note?: string;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const actor = await assertMayReceiveAt(
        tx,
        vendorId,
        actorUserId,
        dto.receiving_branch_id,
      );
      if (
        !(COUNTER_REFUSAL_REASONS as readonly string[]).includes(
          dto.reason_code,
        )
      ) {
        throw new BadRequestException({
          code: 'COUNTER_REFUSAL_REASON_INVALID',
          message: 'Unknown refusal reason',
        });
      }
      const reason = dto.reason_code as CounterRefusalReason;
      // owner's correction: an employee refuses only a wrong piece or missing
      // pieces; anything grey is received (damaged / used) for the owner
      if (reason === 'OTHER' && actor.role !== 'OWNER') {
        throw new ForbiddenException({
          code: 'COUNTER_REFUSAL_OWNER_ONLY',
          message:
            'A branch employee refuses only a wrong piece or missing pieces - receive anything else for the owner to decide',
        });
      }
      const note = cleanNote(
        dto.note,
        reason === 'OTHER',
        'REFUSAL_NOTE_REQUIRED',
      );
      const r = await this.lockApprovedByCode(tx, vendorId, dto.code);
      await assertNotOwnBranchOrder(
        tx,
        r.branchOrderItem.branchOrderId,
        actorUserId,
      );
      assertAllowedBranch(r, dto.receiving_branch_id);
      if (r.desiredOutcome === 'EXCHANGE') {
        await this.releaseExchangeHold(tx, r, r.branchOrderItem.quantity);
      }
      const now = new Date();
      const updated = await tx.return.update({
        where: { id: r.id },
        data: {
          status: 'REJECTED',
          rejectedAt: now,
          disputeDeadlineAt: new Date(
            now.getTime() + DISPUTE_WINDOW_DAYS * 86_400_000,
          ),
          counterRefusalReasonCode: reason,
          counterRefusalNote: note,
          counterRefusedAt: now,
          counterRefusedByUserId: actorUserId,
          counterRefusedByRole: actor.role,
        },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.refused_at_counter',
          entityType: 'Return',
          entityId: r.id,
          beforeState: { status: 'APPROVED_AWAITING_DROPOFF' },
          afterState: {
            status: 'REJECTED',
            reason_code: reason,
            note,
            role: actor.role,
            branch_id: dto.receiving_branch_id,
          },
        },
        tx,
      );
      await this.notifyCustomerForReturn(tx, r.id, 'return.rejected');
      return {
        id: updated.id,
        status: updated.status,
        reason_code: reason,
        dispute_deadline_at: updated.disputeDeadlineAt,
      };
    });
  }

  /**
   * The OWNER's decision on an inspected return with damaged / used pieces
   * (AWAITING_OWNER_DECISION): accept fully, partly (an amount below the
   * damaged pieces' value) or reject - a closed reason per decision, a note
   * for «سبب آخر» (internal, never to the customer). The pieces the rule
   * accepted stay accepted. More than nothing -> the refund is recorded as
   * due; nothing -> REJECTED with the 7-day dispute right.
   */
  async ownerDecide(
    vendorId: string,
    branchId: string,
    returnId: string,
    actorUserId: string,
    correlationId: string,
    dto: {
      decision: string;
      reason_code: string;
      note?: string;
      amount?: number;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
      const r = await tx.return.findFirst({
        where: {
          id: returnId,
          vendorId,
          branchOrderItem: { branchOrder: { branchId } },
        },
        include: {
          branchOrderItem: true,
          unitInspections: true,
        },
      });
      if (!r) {
        throw new NotFoundException({
          code: 'RETURN_NOT_FOUND',
          message: 'Return not found for this branch',
        });
      }
      const owner = await tx.vendorUser.findFirst({
        where: {
          userId: actorUserId,
          vendorId,
          status: 'ACTIVE',
          role: 'OWNER',
        },
        select: { id: true },
      });
      if (!owner) {
        throw new ForbiddenException({
          code: 'RETURN_DECISION_OWNER_ONLY',
          message: 'Only the store owner decides on a damaged or used piece',
        });
      }
      await assertNotOwnReturn(tx, returnId, actorUserId);
      if (r.status !== 'AWAITING_OWNER_DECISION') {
        throw new ConflictException({
          code: 'RETURN_NOT_AWAITING_OWNER',
          message: 'This return is not waiting for the owner decision',
        });
      }
      const decision = dto.decision as OwnerDecision;
      const reasons = OWNER_REASONS_BY_DECISION[decision];
      if (!reasons || !reasons.includes(dto.reason_code)) {
        throw new BadRequestException({
          code: 'OWNER_DECISION_REASON_INVALID',
          message: 'This reason does not fit this decision',
        });
      }
      const note = cleanNote(
        dto.note,
        dto.reason_code === 'OTHER',
        'DECISION_NOTE_REQUIRED',
      );
      const damaged = r.unitInspections.filter(
        (u) => u.condition === 'CUSTOMER_DAMAGE',
      ).length;
      const damagedValue = piecesAmount(r.branchOrderItem.unitPrice, damaged);
      let granted = new Decimal(0);
      if (decision === 'ACCEPT_FULL') granted = damagedValue;
      if (decision === 'ACCEPT_PARTIAL') {
        const a =
          dto.amount === undefined || dto.amount === null
            ? null
            : new Decimal(dto.amount);
        if (
          !a ||
          !a.isFinite() ||
          a.decimalPlaces() > 2 ||
          a.lessThanOrEqualTo(0) ||
          a.greaterThanOrEqualTo(damagedValue)
        ) {
          throw new BadRequestException({
            code: 'PARTIAL_AMOUNT_INVALID',
            message: `A partial amount is more than 0 and less than ${damagedValue.toFixed(2)}`,
            details: [{ max_exclusive: damagedValue.toNumber() }],
          });
        }
        granted = a;
      }
      const now = new Date();
      await tx.return.update({
        where: { id: r.id },
        data: {
          ownerDecision: decision,
          ownerDecisionReasonCode: dto.reason_code,
          ownerDecisionNote: note,
          ownerDecidedAt: now,
          ownerDecidedByUserId: actorUserId,
          ownerDecidedAmount: granted.toFixed(2),
          // owner's correction: a refused piece stays the customer's and
          // waits at the branch for her (never back to stock)
          piecesReturnDueAt: decision === 'REJECT' && damaged > 0 ? now : null,
        },
      });
      const refund = await this.recordRefund(
        tx,
        r.id,
        { autoPieces: r.branchOrderItem.quantity - damaged, granted },
        'STAFF',
        actorUserId,
        correlationId,
      );
      const updated = await tx.return.update({
        where: { id: r.id },
        data: refund
          ? { status: 'REFUND_PROCESSING' }
          : {
              status: 'REJECTED',
              rejectedAt: now,
              disputeDeadlineAt: new Date(
                now.getTime() + DISPUTE_WINDOW_DAYS * 86_400_000,
              ),
            },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.owner_decided',
          entityType: 'Return',
          entityId: r.id,
          beforeState: { status: 'AWAITING_OWNER_DECISION' },
          afterState: {
            status: updated.status,
            decision,
            reason_code: dto.reason_code,
            note,
            granted_for_damaged: granted.toNumber(),
            damaged_pieces: damaged,
            refund_amount: refund ? refund.amount.toNumber() : 0,
            pieces_awaiting_collection: decision === 'REJECT' ? damaged : 0,
          },
        },
        tx,
      );
      await this.notifyCustomerForReturn(
        tx,
        r.id,
        decision === 'REJECT' && damaged > 0
          ? 'return.piece_awaiting_collection'
          : 'return.processed',
      );
      return withoutCode(returnDto(updated));
    });
  }

  /**
   * «بانتظار استلام المتسوقة للقطعة المرفوضة» -> the documented hand-back
   * (POST vendors/:v/branches/:b/returns/:id/hand-back-pieces): the owner or
   * that branch's employee gives the refused piece(s) back to the customer
   * against HER return code (she shows it again - the store never reads it),
   * at the branch that holds them, during its opening hours. No stock moves.
   * Not while the platform reviews a dispute; handing the piece back to her
   * closes a still-open dispute window (REJECTED -> REJECTED_CLOSED). Once.
   */
  async handBackPieces(
    vendorId: string,
    branchId: string,
    returnId: string,
    actorUserId: string,
    actorRole: StoreRole,
    correlationId: string,
    dto: { code: string; note?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
      const r = await tx.return.findFirst({
        where: {
          id: returnId,
          vendorId,
          branchOrderItem: { branchOrder: { branchId } },
        },
        include: { branchOrderItem: true },
      });
      if (!r) {
        throw new NotFoundException({
          code: 'RETURN_NOT_FOUND',
          message: 'Return not found for this branch',
        });
      }
      await assertNotOwnBranchOrder(
        tx,
        r.branchOrderItem.branchOrderId,
        actorUserId,
      );
      if (!r.piecesReturnDueAt || r.piecesReturnedAt) {
        throw new ConflictException({
          code: 'NO_PIECES_TO_HAND_BACK',
          message:
            'No refused piece of this return is waiting for the customer',
        });
      }
      // owner's rule (2026-11-26): while her dispute is open the piece stays
      // held - only HER own explicit choice (from her page) lifts that; the
      // store can never end her dispute by handing the piece back
      const disputeOpen = isDisputeOpen(r, new Date());
      if (disputeOpen && !r.piecesCollectionChosenAt) {
        throw new ConflictException({
          code: 'PIECES_HELD_DURING_DISPUTE',
          message:
            'Her dispute is open - the piece is handed back only after she chooses to collect it and end the dispute',
        });
      }
      // the piece is where it was received
      const heldAt = r.receivingBranchId ?? branchId;
      if (heldAt !== branchId) {
        throw new ConflictException({
          code: 'RETURN_WRONG_BRANCH',
          message: 'The refused piece is held at the branch that received it',
          details: [{ allowed_branch_id: heldAt }],
        });
      }
      await this.assertBranchOpenForReturns(tx, branchId);
      if (!r.code || dto.code !== r.code) {
        throw new ConflictException({
          code: 'INVALID_RETURN_CODE',
          message: 'This is not the code of this return',
        });
      }
      const note = cleanNote(dto.note, false, 'RETURN_NOTE_TOO_LONG');
      const now = new Date();
      // the dispute closes here ONLY because she chose so (open + her choice)
      const closesDispute = disputeOpen && !!r.piecesCollectionChosenAt;
      const updated = await tx.return.update({
        where: { id: r.id },
        data: {
          piecesReturnedAt: now,
          piecesReturnedByUserId: actorUserId,
          piecesReturnedByRole: actorRole,
          piecesReturnNote: note,
          ...(closesDispute ? { status: 'REJECTED_CLOSED' as const } : {}),
        },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.pieces_handed_back',
          entityType: 'Return',
          entityId: r.id,
          beforeState: { status: r.status },
          afterState: {
            status: updated.status,
            role: actorRole,
            branch_id: branchId,
            note,
            dispute_closed: closesDispute,
            dispute_closed_by: closesDispute ? 'CUSTOMER_CHOICE' : null,
            customer_choice_at:
              r.piecesCollectionChosenAt?.toISOString() ?? null,
          },
        },
        tx,
      );
      await this.notifyCustomerForReturn(tx, r.id, 'return.processed');
      return withoutCode(returnDto(updated));
    });
  }

  /**
   * «تم تسليمه نقداً» / «تم تنفيذ الاسترداد»: a recorded refund was really
   * handed over (REFUND_PROCESSING -> REFUNDED), with who and when. A cash
   * refund (COD_CASH): the owner or that branch's employee; an online one:
   * the owner only (there is no payment gateway - she executes it herself).
   * Never on one's own order. Once only.
   */
  async markRefundPaid(
    vendorId: string,
    branchId: string,
    returnId: string,
    actorUserId: string,
    actorRole: StoreRole,
    correlationId: string,
    dto: { note?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
      const r = await tx.return.findFirst({
        where: {
          id: returnId,
          vendorId,
          branchOrderItem: { branchOrder: { branchId } },
        },
        include: { refund: true, branchOrderItem: true },
      });
      if (!r) {
        throw new NotFoundException({
          code: 'RETURN_NOT_FOUND',
          message: 'Return not found for this branch',
        });
      }
      await assertNotOwnBranchOrder(
        tx,
        r.branchOrderItem.branchOrderId,
        actorUserId,
      );
      if (r.status !== 'REFUND_PROCESSING' || !r.refund || r.refundPaidOutAt) {
        throw new ConflictException({
          code: 'RETURN_REFUND_NOT_DUE',
          message: 'There is no recorded refund waiting to be handed over',
        });
      }
      if (r.refund.method === 'ONLINE_GATEWAY' && actorRole !== 'OWNER') {
        throw new ForbiddenException({
          code: 'ONLINE_REFUND_OWNER_ONLY',
          message: 'Only the store owner confirms an online refund',
        });
      }
      const note = cleanNote(dto.note, false, 'RETURN_NOTE_TOO_LONG');
      const now = new Date();
      const updated = await tx.return.update({
        where: { id: r.id },
        data: {
          status: 'REFUNDED',
          refundPaidOutAt: now,
          refundPaidOutByUserId: actorUserId,
          refundPaidOutByRole: actorRole,
          refundPaidOutNote: note,
        },
      });
      await this.auditLog.record(
        {
          actorId: actorUserId,
          correlationId,
          action: 'return.refund_paid_out',
          entityType: 'Return',
          entityId: r.id,
          beforeState: { status: 'REFUND_PROCESSING' },
          afterState: {
            status: 'REFUNDED',
            amount: Number(r.refund.amount),
            method: r.refund.method,
            role: actorRole,
            note,
          },
        },
        tx,
      );
      await this.notifyCustomerForReturn(tx, r.id, 'return.refunded');
      return withoutCode(returnDto(updated));
    });
  }

  private async notifyOwnersForDecision(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    returnId: string,
  ) {
    const owners = await tx.vendorUser.findMany({
      where: { vendorId, status: 'ACTIVE', role: 'OWNER' },
      select: { userId: true },
    });
    for (const o of owners) {
      await this.outbox.enqueue(
        {
          eventType: 'return.owner_decision_needed',
          audience: 'STORE',
          payload: {
            return_id: returnId,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: o.userId,
          },
        },
        tx,
      );
    }
  }

  /**
   * Sprint 21b (review-round requirements §5/§8): the EXCHANGE
   * outcome's own atomic completion - one transaction receives the
   * original item, settles the cash difference, and hands over the
   * replacement, going straight APPROVED_AWAITING_DROPOFF -> EXCHANGED
   * (never through RECEIVED/a processing status - nothing async
   * happens in between). Lock order: Return (caller already holds it)
   * -> branch-operational-status (caller already took it) ->
   * BranchOrderItem (caller already holds it) -> the two BranchStock
   * rows below, locked TOGETHER via one lockOffersWideForRestock batch
   * (Sprint 24, FR-FAV-004 - superseded the original
   * lockSweepOrCreateStockRowsSorted call here, same reasoning: never
   * two sequential standalone single-key calls - a real review-round
   * finding: each standalone call independently discovers-and-locks
   * its own reservation set, which can deadlock against a concurrent
   * checkout reserve() or a second exchange touching the same two keys
   * in the opposite order - see that function's own comment).
   */
  private async fulfillExchange(
    tx: Prisma.TransactionClient,
    vendorId: string,
    actorUserId: string,
    correlationId: string,
    r: {
      id: string;
      replacementBranchId: string | null;
      replacementOfferVariantId: string | null;
      replacementUnitPriceSnapshot: unknown;
    },
    item: {
      id: string;
      offerVariantId: string;
      quantity: number;
      unitPrice: unknown;
    },
    order: { returnPolicySnapshotExchangeFeeIls: unknown },
    // «دورة الإرجاعات V1»: only the INTACT pieces go back to sellable stock
    restockPieces: number,
    received: Prisma.ReturnUpdateInput & {
      itemCondition: 'RESELLABLE' | 'DAMAGED';
    },
    unitsAudit: Record<string, number>,
  ): Promise<
    [
      {
        id: string;
        status: string;
        receivingBranchId: string | null;
        receivedAt: Date | null;
        itemCondition: string | null;
      },
      ExchangeSettlementRow,
    ]
  > {
    const branchId = r.replacementBranchId!;
    const replacementVariantId = r.replacementOfferVariantId!;
    const itemCondition = received.itemCondition;
    const restock = restockPieces > 0;

    // Sprint 24 (FR-FAV-004): ONE batched call for both legs - never
    // two separate lockOffersWideForRestock-family calls in the same
    // transaction, which would reopen the exact AB-BA lock-order
    // hazard S21b's own round-1 fix already closed once (a second
    // concurrent exchange touching the same two offer variants in the
    // opposite order could otherwise deadlock against this one). The
    // replacement leg releases its approval-time reservation hold
    // (reservedQuantityDelta, NOT the expired-reservation sweep - this
    // is a deliberate, non-expired release) in the SAME update as its
    // quantity decrement; the original-item leg only participates when
    // RESELLABLE, with its own sibling branches, so it alone drives the
    // back-in-stock alert decision - the replacement leg carries no
    // siblings and never contributes to or triggers one.
    const siblingBranches = restock
      ? await tx.storeBranch.findMany({
          where: {
            vendorId,
            isPhysical: true,
            archivedAt: null,
            id: { not: branchId },
          },
          select: { id: true },
        })
      : [];
    const results = await lockOffersWideForRestock(tx, [
      {
        vendorId,
        branchId,
        offerVariantId: replacementVariantId,
        quantityDelta: -item.quantity,
        reservedQuantityDelta: -item.quantity,
      },
      ...(restock
        ? [
            {
              vendorId,
              branchId,
              offerVariantId: item.offerVariantId,
              quantityDelta: restockPieces,
              siblingBranchIds: siblingBranches.map((b) => b.id),
            },
          ]
        : []),
    ]);
    const replacementStock = results.get(
      `${branchId}:${replacementVariantId}`,
    )!;
    await tx.stockMovement.create({
      data: {
        vendorId,
        branchId,
        offerVariantId: replacementVariantId,
        quantityDelta: -item.quantity,
        resultingQuantity: replacementStock.targetStock.quantity,
        reason: 'EXCHANGE_FULFILLED',
        reasonNote: `Return ${r.id} - replacement handed over`,
        returnId: r.id, // 2026-11-22: the stock log's reference
        actorId: actorUserId,
        actorRole: received.receivedByRole as string,
      },
    });

    if (restock) {
      const originalStock = results.get(`${branchId}:${item.offerVariantId}`)!;
      await tx.stockMovement.create({
        data: {
          vendorId,
          branchId,
          offerVariantId: item.offerVariantId,
          quantityDelta: restockPieces,
          resultingQuantity: originalStock.targetStock.quantity,
          reason: 'RETURN_RESTOCK',
          reasonNote: `Return ${r.id} - ${restockPieces} exchanged piece(s) received intact`,
          returnId: r.id, // 2026-11-22: the stock log's reference
          actorId: actorUserId,
          actorRole: received.receivedByRole as string,
        },
      });
      if (originalStock.before === 0 && (originalStock.after ?? 0) > 0) {
        await enqueueFavoriteNotification(tx, this.outbox, {
          eventType: 'favorite.back_in_stock',
          alertType: 'BACK_IN_STOCK',
          offerVariantId: item.offerVariantId,
          payload: {
            vendor_id: vendorId,
            offer_variant_id: item.offerVariantId,
          },
        });
        await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
          vendorId,
          offerVariantId: item.offerVariantId,
        });
      }
    }

    const calc = computeExchangeSettlement(
      item.unitPrice,
      r.replacementUnitPriceSnapshot,
      item.quantity,
      order.returnPolicySnapshotExchangeFeeIls,
    );
    const settlement = await tx.exchangeSettlement.create({
      data: {
        returnId: r.id,
        branchOrderItemId: item.id,
        vendorId,
        originalUnitPriceSnapshot: this.decimalToFixed(item.unitPrice),
        replacementUnitPriceSnapshot: this.decimalToFixed(
          r.replacementUnitPriceSnapshot,
        ),
        quantity: item.quantity,
        exchangeFeeSnapshot: this.decimalToFixed(
          order.returnPolicySnapshotExchangeFeeIls,
        ),
        originalTotal: calc.originalTotal.toFixed(2),
        replacementTotal: calc.replacementTotal.toFixed(2),
        netAmount: calc.netAmount.toFixed(2),
        direction: calc.direction,
      },
    });

    const finalReturn = await tx.return.update({
      where: { id: r.id },
      data: { ...received, status: 'EXCHANGED' },
    });
    await this.auditLog.record(
      {
        actorId: actorUserId,
        correlationId,
        action: 'return.received',
        entityType: 'Return',
        entityId: r.id,
        beforeState: { status: 'APPROVED_AWAITING_DROPOFF' },
        afterState: {
          receiving_branch_id: branchId,
          item_condition: itemCondition,
          role: received.receivedByRole as string,
          units: unitsAudit,
          needs_owner: false,
        },
      },
      tx,
    );
    await this.auditLog.record(
      {
        actorId: actorUserId,
        correlationId,
        action: 'return.exchange_fulfilled',
        entityType: 'Return',
        entityId: r.id,
        afterState: {
          item_condition: itemCondition,
          net_amount: calc.netAmount.toNumber(),
          direction: calc.direction,
        },
      },
      tx,
    );
    await this.notifyCustomerForReturn(tx, r.id, 'return.exchanged');

    return [finalReturn, settlement];
  }

  private decimalToFixed(value: unknown): string {
    return value == null ? '0.00' : toDecimal(value).toFixed(2);
  }

  // ============================================================
  // Admin-facing (escalation resolution)
  // ============================================================

  async resolveEscalation(
    adminUserId: string,
    correlationId: string,
    returnId: string,
    dto: { decision: 'approve' | 'reject'; rejection_reason?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM returns WHERE id = ${returnId} FOR UPDATE`;
      const r = await tx.return.findUnique({ where: { id: returnId } });
      if (!r) {
        throw new NotFoundException({
          code: 'RETURN_NOT_FOUND',
          message: 'Return not found',
        });
      }
      // TB-28: an administrator never decides their own return.
      await assertNotOwnReturn(tx, returnId, adminUserId);
      if (r.status !== 'ESCALATED') {
        throw new ConflictException({
          code: 'RETURN_NOT_ESCALATED',
          message: 'Only an ESCALATED return can receive an admin decision',
        });
      }

      let updated;
      if (dto.decision === 'approve' && r.inspectedAt !== null) {
        // «دورة الإرجاعات V1»: the piece is already in the store (the owner
        // refused it after the inspection, the customer disputed) - the
        // platform's approval grants the whole line, recorded as due (no
        // new code: nothing more to hand in).
        await this.recordRefund(
          tx,
          r.id,
          null,
          'PLATFORM',
          adminUserId,
          correlationId,
        );
        updated = await tx.return.update({
          where: { id: returnId },
          data: {
            status: 'REFUND_PROCESSING',
            escalationResolvedAt: new Date(),
            escalationResolvedByUserId: adminUserId,
            // refunded in full: the refused piece stays with the store, it is
            // no longer waiting for the customer (never handed back yet -
            // hand-back is blocked while ESCALATED)
            piecesReturnDueAt: null,
          },
        });
      } else if (dto.decision === 'approve') {
        await this.approveReturn(tx, r, {
          actorId: adminUserId,
          correlationId,
        });
        // TB-15: who resolved the escalation and when - recorded for an
        // approval too, in the same transaction as the decision (it was
        // recorded for a rejection only).
        updated = await tx.return.update({
          where: { id: returnId },
          data: {
            escalationResolvedAt: new Date(),
            escalationResolvedByUserId: adminUserId,
          },
        });
      } else {
        updated = await tx.return.update({
          where: { id: returnId },
          data: {
            status: 'ADMIN_REJECTED',
            rejectionReason: dto.rejection_reason,
            escalationResolvedAt: new Date(),
            escalationResolvedByUserId: adminUserId,
          },
        });
      }
      await this.auditLog.record(
        {
          actorId: adminUserId,
          correlationId,
          action:
            dto.decision === 'approve'
              ? r.desiredOutcome === 'EXCHANGE'
                ? 'return.exchange_escalation_approved'
                : 'return.escalation_approved'
              : 'return.escalation_admin_rejected',
          entityType: 'Return',
          entityId: returnId,
          beforeState: { status: 'ESCALATED' },
          afterState: { status: updated.status },
        },
        tx,
      );
      await this.notifyCustomerForReturn(
        tx,
        returnId,
        dto.decision === 'approve'
          ? 'return.approved'
          : 'return.admin_rejected',
      );
      // TB-15: and the store.
      await this.notifyStoreForReturn(
        tx,
        returnId,
        dto.decision === 'approve'
          ? 'return.platform_approved_for_store'
          : 'return.platform_rejected_for_store',
      );
      return withoutCode(returnDto(updated));
    });
  }

  // ============================================================
  // Notification helpers - deep link/id only, NEVER reasonNote,
  // photoUrls, or rejectionReason (same privacy convention as Sprint
  // 20b's internalStoreNote/customerNote).
  // ============================================================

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
    // vendor_id/branch_id put the notification in that store's
    // workspace (and its link on that branch's returns page).
    for (const recipient of recipients) {
      await this.outbox.enqueue(
        {
          eventType,
          audience: 'STORE',
          payload: {
            ...payload,
            vendor_id: vendorId,
            branch_id: branchId,
            recipient_user_id: recipient.userId,
          },
        },
        tx,
      );
    }
  }

  /**
   * TB-15: ONE outbox event for the transition, carrying only the return
   * id - the relay decides the recipients when it sends (see
   * OutboxRelayService.dispatchReturnStoreEvent). Written only while
   * `return_store_notifications_enabled` is on: switching it off stops
   * new events; events already written are still sent.
   */
  private async notifyStoreForReturn(
    tx: Prisma.TransactionClient,
    returnId: string,
    eventType: ReturnStoreEventType,
  ): Promise<void> {
    if (!(await this.flags.isEnabled('return_store_notifications_enabled'))) {
      return;
    }
    await this.outbox.enqueue(
      { eventType, audience: 'STORE', payload: { return_id: returnId } },
      tx,
    );
  }

  private async notifyCustomerForReturn(
    tx: Prisma.TransactionClient,
    returnId: string,
    eventType: string,
  ): Promise<void> {
    const r = await tx.return.findUniqueOrThrow({
      where: { id: returnId },
      include: {
        branchOrderItem: {
          include: {
            branchOrder: {
              include: {
                customerOrder: {
                  select: { customer: { select: { userId: true } } },
                },
              },
            },
          },
        },
      },
    });
    await this.outbox.enqueue(
      {
        eventType,
        audience: 'CUSTOMER',
        payload: {
          return_id: returnId,
          recipient_user_id:
            r.branchOrderItem.branchOrder.customerOrder.customer.userId,
        },
      },
      tx,
    );
  }
}
