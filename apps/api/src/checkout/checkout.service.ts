import {
  assertCurrentAcceptances,
  currentLegalVersions,
  DEFAULT_TERMS_VERSION,
} from '../legal/legal';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditLogService } from '../audit/audit-log.service';
import { stockLockKey } from '../common/availability.util';
import { loadOpeningStates } from '../common/branch-opening.util';
import {
  hasActiveBranchClosure,
  lockBranchOperationalStatus,
} from '../common/branch-operational-lock.util';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import {
  BranchOrderPaymentMethod,
  FulfilmentMethod,
  Prisma,
} from '../../generated/prisma/client';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import { lockDeliveryWindowRow } from '../delivery-windows/delivery-window-locking.util';
import { SubscriptionGateService } from '../subscriptions/subscription-gate.service';
import {
  branchesCoveringAll,
  groupByVendorAndBranch,
  GroupingItem,
} from './checkout-grouping.util';
import {
  assertItemsPurchasable,
  assertItemsPurchasableReadOnly,
  isPlatformHoldRefusal,
} from './purchase-eligibility.util';
import {
  findExpiredReservationIdsForStockKeys,
  findExpiredReservationIdsForWindowKeys,
  lockAndSweepStockRowAssumingReservationsLocked,
  lockReservationRowIfExists,
  lockReservationRowsSorted,
  releaseReservationItemHolds,
} from './stock-lock.util';
import { computeAvailableSlots } from './slot-availability.util';
import { BOOKING_HORIZON_DAYS, daysFromToday } from './delivery-calendar.util';
import {
  assertSlotBookable,
  loadSlotStates,
} from '../delivery-windows/window-status';
import {
  SandboxCardToken,
  SandboxPaymentService,
} from './sandbox-payment.service';
import { QuoteCheckoutDto } from './dto/quote-checkout.dto';
import { ReserveCheckoutDto } from './dto/reserve-checkout.dto';
import {
  PriceConfig,
  addMoney,
  computeEffectivePrice,
  sumLineAmounts,
} from '../offers/pricing/effective-price.util';
import {
  minimumOrderBlocker,
  normalizeMinimumOrderValue,
  resolveDeliveryMinimumOrderValue,
} from './minimum-order.util';
import { deliveryNotAvailableBlocker } from './delivery-coverage.util';
import { buildReturnPolicySnapshot } from '../returns/return-policy.util';
import { deliveryAddressCopy } from '../orders/delivery-address-copy';

const RESERVATION_TTL_MS = 10 * 60 * 1000;
// Sprint 20b (FR-CART-012, platform terms only): the one, current
// version string reserve() requires every request to name exactly -
// bumping this (when the actual terms text changes) immediately makes
// every reservation created against an older version re-prompt the
// customer on their next attempt, never silently reusing a stale
// acceptance. Vendor-specific terms are explicitly NOT built this
// sprint (no mechanism exists for a vendor to author their own terms
// text) - FR-CART-012 stays PARTIAL for that half.
// «الموافقة على الشروط والخصوصية» (2026-12-04): the one source of the
// current version is legal/legal.ts (this constant is its default).
export const CURRENT_PLATFORM_TERMS_VERSION = DEFAULT_TERMS_VERSION;

// Sprint 17 (blocker 1): delegates to the single shared
// computeEffectivePrice() - every call site below is unchanged, only
// this function's own body moved to the shared utility so cart,
// comparison and the public storefront can never compute a different
// number for the "same" variant.
function effectivePrice(variant: PriceConfig): number {
  return computeEffectivePrice(variant);
}

function parseDateOnly(s: string): Date {
  return new Date(`${s}T00:00:00.000Z`);
}

// Sprint 10 / Sprint 22: the delivery-fee rule now lives in
// delivery-fee.util.ts (shared with FulfilmentEligibilityService, PD-2);
// re-exported here for its existing importers.
export { resolveDeliveryFee } from './delivery-fee.util';

/** null = not a physical branch, or the owner never set hours. */
function openingOf(
  st:
    | {
        open_now: boolean | null;
        open_until: string | null;
        next_open_at: string | null;
      }
    | undefined,
) {
  if (!st || st.open_now === null) return null;
  return {
    open_now: st.open_now,
    open_until: st.open_until,
    next_open_at: st.next_open_at,
  };
}
import { resolveDeliveryFee } from './delivery-fee.util';
import { purchaseSnapshots } from './purchase-snapshot.util';
import {
  FulfilmentEligibilityService,
  isBranchSellable,
} from '../fulfilment/fulfilment-eligibility.service';
import { warehouseApprovedVendorIds } from '../vendor-verification/store-verification-requirements';
import { SizeGuidesService } from '../size-guides/size-guides.service';
import { assertCartLinesWithinLimit } from '../cart/cart-line-limit';
import {
  claimLowStockAlert,
  crossesIntoLowStock,
} from '../common/low-stock-alert.util';
import {
  RESERVATION_UNITS_LIMIT,
  lockCustomerCheckout,
  reservationUnitsLimitExceeded,
} from './reservation-customer-lock.util';

export function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/**
 * Codex review round 2 on commit d0ea80d (deadlock fix): every
 * transaction that locks more than one BranchStock/DeliveryWindow row
 * must acquire those locks in the EXACT same global order, or two
 * concurrent multi-item/multi-branch checkouts can lock in opposite
 * orders and deadlock. Sorting by these string keys before locking (in
 * reserve()) and before the final decrement (in confirm()) is what
 * makes that order consistent across every caller, regardless of what
 * order the customer's own request happened to list groups/items in.
 */
function windowLockKey(
  vendorId: string,
  branchId: string,
  windowId: string,
  scheduledDate: string,
): string {
  return `${vendorId}:${branchId}:${windowId}:${scheduledDate}`;
}

interface ResolvedItem {
  cartItemId: string;
  offerVariantId: string;
  quantity: number;
  unitPrice: number;
}
interface ResolvedGroup {
  vendorId: string;
  branchId: string;
  items: ResolvedItem[];
  fulfilmentMethod: FulfilmentMethod;
  paymentMethod: BranchOrderPaymentMethod;
  addressId?: string;
  windowId?: string;
  scheduledDate?: string;
  // Sprint 20b: computed once in Phase 1, reused by the later
  // DELIVERY-minimum check (reserveDeliverySlotAlreadyLocked) without
  // a redundant re-sum or re-query.
  subtotal: number;
  branchMinimumOrderValue: number | null;
  customerNote: string | null;
}

/**
 * Sprint 10 (RB-ORD-002/003/004). See schema.prisma's own Sprint 10
 * section comment for the overall reservation design. Three phases:
 * quote() (read-only preview, no writes at all), reserve() (the real,
 * atomic 10-minute hold - stock AND slot capacity both actually held,
 * not just a signed promise), confirm() (re-validates everything
 * inside one transaction, then creates the real BranchOrders/payment/
 * pickup codes and consumes the reservation).
 */
@Injectable()
export class CheckoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly sandboxPayment: SandboxPaymentService,
    private readonly subscriptionGate: SubscriptionGateService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly outbox: OutboxEventService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly sizeGuides: SizeGuidesService,
  ) {}

  // ============================================================
  // QUOTE - pure read, no reservation, no side effects.
  // ============================================================

  async quote(customerId: string, dto: QuoteCheckoutDto) {
    const cartItems = await this.prisma.cartItem.findMany({
      where: { id: { in: dto.cart_item_ids }, customerId },
      include: {
        offerVariant: {
          select: {
            basePrice: true,
            salePrice: true,
            discountPercent: true,
            discountStartAt: true,
            discountEndAt: true,
            vendorOffer: { select: { titleAr: true, titleEn: true } },
          },
        },
      },
    });
    if (cartItems.length !== dto.cart_item_ids.length) {
      throw new NotFoundException({
        code: 'CART_ITEM_NOT_FOUND',
        message: 'One or more cart items were not found in your cart',
      });
    }
    // TB-1: a line over the public per-item limit never gets quoted.
    assertCartLinesWithinLimit(cartItems);

    // Codex review round 2: eligibility (offer/vendor/subscription
    // state) must be checked at quote too, not just reserve/confirm -
    // a stale preview showing a now-unsellable item is misleading.
    //
    // Codex review round 3 on commit 3d81c9b (fix #1): quote() must
    // stay genuinely read-only. The round-2 version called
    // assertItemsPurchasable(), which uses
    // SubscriptionGateService.refreshStatus() - that takes a `FOR
    // UPDATE` lock on the vendor row and, if a trial has lapsed,
    // PERSISTS the ACTIVE->EXPIRED transition and writes an AuditLog
    // row. Merely previewing a cart must never do any of that.
    // assertItemsPurchasableReadOnly() uses peekEffectiveStatus()
    // instead - the same ACTIVE/periodEnd logic, computed by reading
    // only. Still wrapped in $transaction purely for a consistent
    // snapshot read across the vendor/offer/subscription rows - no
    // statement inside ever locks or writes.
    await this.prisma.$transaction((tx) =>
      assertItemsPurchasableReadOnly(
        tx,
        this.subscriptionGate,
        cartItems.map((ci) => ({
          vendorId: ci.vendorId,
          offerVariantId: ci.offerVariantId,
        })),
      ),
    );

    const addressRow = dto.address_id
      ? await this.prisma.address.findFirst({
          where: { id: dto.address_id, customerId },
        })
      : null;
    if (dto.address_id && !addressRow) {
      throw new NotFoundException({
        code: 'ADDRESS_NOT_FOUND',
        message: 'Address not found',
      });
    }

    const groupingItems: GroupingItem[] = cartItems.map((ci) => ({
      cartItemId: ci.id,
      vendorId: ci.vendorId,
      offerVariantId: ci.offerVariantId,
      quantity: ci.quantity,
    }));

    // her own live hold is the one she will replace: it counts as available
    const availabilityByVariant = await this.buildAvailabilityMap(
      groupingItems,
      customerId,
    );
    const { groups, unavailableItems } = groupByVendorAndBranch(
      groupingItems,
      availabilityByVariant,
    );

    const cartItemById = new Map(cartItems.map((ci) => [ci.id, ci]));
    const branches = await this.prisma.storeBranch.findMany({
      where: { id: { in: groups.flatMap((g) => g.eligibleBranchIds) } },
    });
    const branchById = new Map(branches.map((b) => [b.id, b]));

    const zoneSettingsByVendor = new Map<
      string,
      {
        region: string;
        fee: unknown;
        enabled: boolean;
        minimumOrderValue: unknown;
      }[]
    >();
    const vendorIds = [...new Set(groups.map((g) => g.vendorId))];
    for (const vendorId of vendorIds) {
      const settings = await this.prisma.vendorDeliveryZone.findMany({
        where: { vendorId },
      });
      zoneSettingsByVendor.set(vendorId, settings);
    }

    // «ساعات العمل والإغلاقات v1»: per physical branch, open now / next
    // opening - informational only (pickup outside hours is still allowed;
    // the order is prepared at the next opening).
    const openingByBranch = await loadOpeningStates(
      this.prisma,
      groups.flatMap((g) =>
        g.eligibleBranchIds.filter((id) => branchById.get(id)?.isPhysical),
      ),
    );

    const groupDtos = await Promise.all(
      groups.map(async (g) => {
        const items = g.cartItemIds.map((id) => {
          const ci = cartItemById.get(id)!;
          return {
            cart_item_id: ci.id,
            offer_variant_id: ci.offerVariantId,
            title_ar: ci.offerVariant.vendorOffer.titleAr,
            title_en: ci.offerVariant.vendorOffer.titleEn,
            quantity: ci.quantity,
            unit_price: effectivePrice(ci.offerVariant),
          };
        });
        // Review-round fix: Decimal-precise summation across every
        // line (never native-float `sum + unit_price * quantity`,
        // which can accumulate rounding error line by line) - see
        // effective-price.util.ts's own comment.
        const subtotal = sumLineAmounts(
          items.map((i) => ({ amount: i.unit_price, quantity: i.quantity })),
        );
        const eligibleBranches = await Promise.all(
          g.eligibleBranchIds.map(async (branchId) => {
            const branch = branchById.get(branchId)!;
            let deliveryFee: number | null = null;
            let zoneSetting:
              | { enabled: boolean; fee: unknown; minimumOrderValue: unknown }
              | undefined;
            if (addressRow?.zone) {
              zoneSetting = zoneSettingsByVendor
                .get(g.vendorId)
                ?.find((s) => s.region === addressRow.zone);
              deliveryFee = resolveDeliveryFee(zoneSetting ?? null);
            }
            const availableSlots = await computeAvailableSlots(
              this.prisma,
              g.vendorId,
              branchId,
            );
            // Sprint 20b (FR-PRICE-006/FR-CART-015): quote() doesn't yet
            // know which fulfilment method the customer will pick for
            // this branch, so both are previewed independently - PICKUP
            // only meaningful when is_physical, DELIVERY only
            // meaningful when an address was supplied AND this zone is
            // actually deliverable (delivery_fee !== null). Neither
            // blocks anything here - reserve() is the real gate.
            const branchMinimum = normalizeMinimumOrderValue(
              branch.minimumOrderValue,
            );
            const pickupMinimum = branch.isPhysical ? branchMinimum : null;
            const deliveryMinimum =
              addressRow?.zone && deliveryFee !== null
                ? resolveDeliveryMinimumOrderValue(
                    branchMinimum,
                    normalizeMinimumOrderValue(zoneSetting?.minimumOrderValue),
                  )
                : null;
            const blockers = [];
            if (pickupMinimum !== null && subtotal < pickupMinimum) {
              blockers.push(
                minimumOrderBlocker('PICKUP', pickupMinimum, subtotal),
              );
            }
            if (deliveryMinimum !== null && subtotal < deliveryMinimum) {
              blockers.push(
                minimumOrderBlocker('DELIVERY', deliveryMinimum, subtotal),
              );
            }
            // Review-round fix (FR-CART-015): a customer who HAS
            // supplied an address but whose zone this branch's vendor
            // simply doesn't deliver to at all (no VendorDeliveryZone
            // row, or disabled) must get a real structured blocker, not
            // just an implicit null on delivery_fee/minimum_order_value
            // a client would have to already know to check. No address
            // yet -> no delivery intent stated -> nothing to warn about
            // (same as is_physical for PICKUP). Never fires alongside
            // the DELIVERY minimum-order blocker above - deliveryMinimum
            // is only ever non-null when deliveryFee is also non-null.
            if (addressRow?.zone && deliveryFee === null) {
              blockers.push(deliveryNotAvailableBlocker());
            }
            return {
              branch_id: branch.id,
              branch_name: branch.name,
              is_physical: branch.isPhysical,
              opening: openingOf(openingByBranch.get(branch.id)),
              delivery_fee: deliveryFee,
              minimum_order_value: {
                pickup: pickupMinimum,
                delivery: deliveryMinimum,
              },
              blockers,
              available_slots: availableSlots.map((s) => ({
                delivery_window_id: s.deliveryWindowId,
                date: s.date,
                day_of_week: s.dayOfWeek,
                start_time: s.startTime,
                end_time: s.endTime,
                remaining_capacity: s.remainingCapacity,
              })),
            };
          }),
        );
        return {
          vendor_id: g.vendorId,
          cart_item_ids: g.cartItemIds,
          items,
          subtotal,
          // «سلامة السلة والحجز واختيار الفرع»: one group per store; when no
          // single branch can prepare all of it, it is blocked (no branch,
          // nothing reserved from it) - NO_SINGLE_BRANCH_FOR_STORE
          blocked_reason: g.blockedReason,
          eligible_branches: eligibleBranches,
          // a neutral default («فرع متاح»), never "nearest"
          suggested_branch_id: g.eligibleBranchIds[0] ?? null,
        };
      }),
    );

    return {
      groups: groupDtos,
      unavailable_items: unavailableItems.map((u) => ({
        cart_item_id: u.cartItemId,
        reason: u.reason,
      })),
      // TB-5: the public per-order units limit, so the page can warn
      // before reserving (reserve() still decides).
      units_limit: RESERVATION_UNITS_LIMIT,
    };
  }

  /**
   * Codex review round 2 (lazy-expiry fix): quote must stay read-only,
   * so this ignores the (possibly stale) BranchStock.reservedQuantity
   * counter entirely and instead sums only LIVE (unexpired)
   * CheckoutReservationItem rows directly, batched in one query - the
   * mathematically correct "available right now" figure without
   * taking any lock or writing anything.
   *
   * Codex review round 4 on commit 95a8430 (fix #2): the live-
   * reservation batch query itself now comes from the shared
   * liveReservedQuantityByKey() - the exact same primitive the public
   * storefront/offer-detail/comparison surfaces use - so there is only
   * one implementation of "what's actually held right now" for this
   * whole codebase to keep correct, not two independently-written
   * copies of the same query that could quietly drift apart.
   */
  private async buildAvailabilityMap(
    items: GroupingItem[],
    /** her own LIVE hold counts as available again (she replaces it) */
    customerId?: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<
    Map<
      string,
      { branchId: string; availableQuantity: number; createdAt: Date }[]
    >
  > {
    // PD-2: the shared read side - only sellable branches (APPROVED, not
    // archived, not temporarily closed), live holds subtracted. UX only;
    // reserve() re-checks under its own locks.
    const stock = await this.fulfilment.stockByVariant(
      items.map((i) => i.offerVariantId),
    );
    const map = new Map<
      string,
      { branchId: string; availableQuantity: number; createdAt: Date }[]
    >();
    const own = new Map<string, number>();
    if (customerId) {
      const held = await db.checkoutReservationItem.findMany({
        where: {
          reservation: { customerId, expiresAt: { gt: new Date() } },
          offerVariantId: { in: items.map((i) => i.offerVariantId) },
        },
        select: { branchId: true, offerVariantId: true, quantity: true },
      });
      for (const h of held) {
        const key = `${h.branchId}:${h.offerVariantId}`;
        own.set(key, (own.get(key) ?? 0) + h.quantity);
      }
    }
    for (const [variantId, rows] of stock) {
      map.set(
        variantId,
        rows.map((r) => ({
          branchId: r.branchId,
          availableQuantity:
            r.available + (own.get(`${r.branchId}:${variantId}`) ?? 0),
          createdAt: r.branchCreatedAt,
        })),
      );
    }
    return map;
  }

  // ============================================================
  // RESERVE - the real, atomic 10-minute hold.
  // ============================================================

  async reserve(
    customerId: string,
    dto: ReserveCheckoutDto,
    correlationId: string,
    idempotencyClaimId: string | undefined,
    actorId?: string,
  ) {
    // Sprint 20b (FR-CART-012, platform terms only): checked first,
    // before any DB read - a pure request-shape validation, same as
    // the duplicate checks right below. Platform terms are checkout-
    // wide, not per group.
    if (dto.terms_accepted !== true) {
      throw new ConflictException({
        code: 'TERMS_NOT_ACCEPTED',
        message: 'You must accept the platform terms of service to continue',
      });
    }
    if (dto.terms_version !== currentLegalVersions().TERMS) {
      throw new ConflictException({
        code: 'TERMS_VERSION_MISMATCH',
        message:
          'The terms of service have changed since this page was loaded - please reload and accept again',
      });
    }

    // «الموافقة على الشروط والخصوصية» (2026-12-04): the account must have
    // accepted the CURRENT terms of use and privacy policy - on the server,
    // whatever the page did (409 LEGAL_ACCEPTANCE_REQUIRED)
    const { userId: acceptingUserId } =
      await this.prisma.customerProfile.findUniqueOrThrow({
        where: { id: customerId },
        select: { userId: true },
      });
    await assertCurrentAcceptances(this.prisma, acceptingUserId);

    const branchIds = dto.groups.map((g) => g.branch_id);
    if (new Set(branchIds).size !== branchIds.length) {
      throw new ConflictException({
        code: 'DUPLICATE_BRANCH_IN_CHECKOUT',
        message:
          'Each branch may only appear once across the groups of one checkout',
      });
    }
    const allCartItemIds = dto.groups.flatMap((g) => g.cart_item_ids);
    if (new Set(allCartItemIds).size !== allCartItemIds.length) {
      throw new ConflictException({
        code: 'DUPLICATE_CART_ITEM_IN_CHECKOUT',
        message: 'Each cart item may only appear in one group',
      });
    }

    const expiresAt = new Date(Date.now() + RESERVATION_TTL_MS);

    return this.prisma.$transaction(async (tx) => {
      // TB-5: first of all, the account lock and this customer's
      // reservation lock (lockCustomerCheckout(), the same pair
      // confirm()/cancelReservation() take, in the same order) - so a new
      // reservation and the customer's previous one are never in flight
      // at once.
      await lockCustomerCheckout(tx, customerId);
      const cartItems = await tx.cartItem.findMany({
        where: { id: { in: allCartItemIds }, customerId },
        include: {
          offerVariant: {
            select: {
              basePrice: true,
              salePrice: true,
              discountPercent: true,
              discountStartAt: true,
              discountEndAt: true,
            },
          },
        },
      });
      if (cartItems.length !== allCartItemIds.length) {
        throw new NotFoundException({
          code: 'CART_ITEM_NOT_FOUND',
          message: 'One or more cart items were not found in your cart',
        });
      }
      // TB-1: nor reserved (defence in depth - the cart already refuses it).
      assertCartLinesWithinLimit(cartItems);
      // TB-5: every line of this reservation together - all stores,
      // branches and variants - stays within the units limit.
      const units = cartItems.reduce((sum, ci) => sum + ci.quantity, 0);
      if (units > RESERVATION_UNITS_LIMIT) {
        throw reservationUnitsLimitExceeded();
      }
      const cartItemById = new Map(cartItems.map((ci) => [ci.id, ci]));

      // TB-5: everything this customer still holds - a live reservation
      // (replaced by this one) and expired leftovers the lazy sweep never
      // reached (cleaned up here). Stable under the customer lock above:
      // only the expiry sweep could still touch them, and it is
      // serialised by the reservation-row lock taken in Position 1.
      const previous = await tx.checkoutReservation.findMany({
        where: { customerId },
        include: { items: true, slots: true },
      });
      const now = Date.now();
      const replacedLive = previous.filter((r) => r.expiresAt.getTime() > now);

      // Phase 0 (Sprint 18b): lock every distinct branch's own
      // operational-status advisory lock FIRST, sorted ascending by
      // branchId - a fixed order, so two concurrent multi-branch
      // checkouts can never deadlock against each other, and so this
      // is always acquired before this method's own later stock-row
      // locks (same already-established principle as
      // loadEligibilityContext's own vendorId sort). This is the real
      // guarantee against a branch being closed/archived in the
      // instant between Phase 1's read below and this transaction
      // committing - see branch-operational-lock.util.ts's own
      // comment for why a plain read-then-decide is not enough.
      const distinctBranchIds = [...new Set(branchIds)].sort();
      // vendorId is immutable once a branch exists (no endpoint ever
      // moves a branch to a different vendor) - safe to read before
      // the lock below; only the MUTABLE fields this method checks
      // next (verificationStatus/archivedAt/closure) need the lock-
      // then-read discipline, which Phase 1 below provides.
      const branchVendorIds = await tx.storeBranch.findMany({
        where: { id: { in: distinctBranchIds } },
        select: { id: true, vendorId: true },
      });
      for (const id of distinctBranchIds) {
        const found = branchVendorIds.find((b) => b.id === id);
        if (found) {
          await lockBranchOperationalStatus(tx, found.vendorId, id);
        }
        // A branch that doesn't exist at all simply has nothing to
        // lock here - Phase 1's own findUnique below reports
        // BRANCH_NOT_FOUND for it as it already did before this change.
      }

      // Phase 1: resolve every group (read-only validation, now under
      // the locks above).
      const resolvedGroups: ResolvedGroup[] = [];
      for (const group of dto.groups) {
        const branch = await tx.storeBranch.findUnique({
          where: { id: group.branch_id },
        });
        if (!branch) {
          throw new NotFoundException({
            code: 'BRANCH_NOT_FOUND',
            message: 'Branch not found',
          });
        }
        // Sprint 18b: a branch that isn't APPROVED, is archived, or is
        // under an active temporary closure right now may not be used
        // for a NEW reservation - checked fresh, under the lock taken
        // in Phase 0 above, so this can never read a branch as open a
        // moment before a concurrent archive()/closure POST commits.
        // confirm() deliberately does NOT repeat this check - a
        // reservation already created before a closure/archive stays
        // confirmable (product decision).
        // PD-2: the same predicate every public availability read uses.
        // Phase 2A: a non-physical branch is verified by its store's
        // latest warehouse review (isBranchVerifiedForSale). Once a store
        // is ACTIVE that review no longer changes (warehouse evidence is
        // submitted and decided only before activation).
        const warehouseApproved =
          !branch.isPhysical && branch.verificationStatus !== 'APPROVED'
            ? (await warehouseApprovedVendorIds(tx, [branch.vendorId])).has(
                branch.vendorId,
              )
            : false;
        if (
          !isBranchSellable(
            branch,
            await hasActiveBranchClosure(tx, branch.id),
            warehouseApproved,
          )
        ) {
          throw new ConflictException({
            code: 'BRANCH_NOT_AVAILABLE_FOR_ORDERS',
            message:
              'This branch is not approved, is archived, or is temporarily closed right now',
          });
        }
        const vendorId = branch.vendorId;
        const items: ResolvedItem[] = group.cart_item_ids.map((id) => {
          const ci = cartItemById.get(id);
          if (!ci || ci.vendorId !== vendorId) {
            throw new ConflictException({
              code: 'CART_ITEM_VENDOR_MISMATCH',
              message:
                "A cart item in this group does not belong to the selected branch's vendor",
            });
          }
          return {
            cartItemId: id,
            offerVariantId: ci.offerVariantId,
            quantity: ci.quantity,
            unitPrice: effectivePrice(ci.offerVariant),
          };
        });
        // Sprint 20b (FR-PRICE-006): the ITEMS-ONLY subtotal of this
        // group - never delivery fee, never any future tax/fee - the
        // one figure both the PICKUP check right below and the
        // DELIVERY check inside reserveDeliverySlotAlreadyLocked
        // compare against.
        const groupSubtotal = sumLineAmounts(
          items.map((i) => ({ amount: i.unitPrice, quantity: i.quantity })),
        );
        const branchMinimumOrderValue = normalizeMinimumOrderValue(
          branch.minimumOrderValue,
        );

        if (group.fulfilment_method === 'PICKUP') {
          if (!branch.isPhysical) {
            throw new ConflictException({
              code: 'PICKUP_REQUIRES_PHYSICAL_BRANCH',
              message: 'This branch cannot be used for pickup',
            });
          }
          if (
            branchMinimumOrderValue !== null &&
            groupSubtotal < branchMinimumOrderValue
          ) {
            const blocker = minimumOrderBlocker(
              'PICKUP',
              branchMinimumOrderValue,
              groupSubtotal,
            );
            throw new ConflictException({
              code: blocker.code,
              message: blocker.message,
              details: [
                {
                  branch_id: branch.id,
                  vendor_id: vendorId,
                  fulfilment_method: blocker.fulfilment_method,
                  required: blocker.required,
                  current: blocker.current,
                },
              ],
            });
          }
        } else if (
          !group.address_id ||
          !group.delivery_window_id ||
          !group.scheduled_date
        ) {
          throw new ConflictException({
            code: 'DELIVERY_REQUIRES_ADDRESS_AND_SLOT',
            message:
              'A DELIVERY group requires address_id, delivery_window_id, and scheduled_date',
          });
        }

        resolvedGroups.push({
          vendorId,
          branchId: branch.id,
          items,
          fulfilmentMethod: group.fulfilment_method,
          paymentMethod: group.payment_method,
          addressId: group.address_id,
          windowId: group.delivery_window_id,
          scheduledDate: group.scheduled_date,
          subtotal: groupSubtotal,
          branchMinimumOrderValue,
          customerNote: group.customer_note ?? null,
        });
      }

      // «سلامة السلة والحجز واختيار الفرع»: the server's own groups, never the
      // browser's - one group per store (a store is never split between
      // branches), built from the cart lines read above; the chosen branch
      // must still be able to prepare EVERY line of its store's group in its
      // quantity (live availability, her own replaced hold counted back).
      // No other branch is chosen for her, nothing is moved. The locked
      // stock check below stays the final guarantee.
      {
        const seen = new Set<string>();
        for (const g of resolvedGroups) {
          if (seen.has(g.vendorId)) {
            throw new ConflictException({
              code: 'STORE_SPLIT_NOT_ALLOWED',
              message:
                "A store's products are prepared by ONE branch - choose one branch for this store",
              details: [{ vendor_id: g.vendorId }],
            });
          }
          seen.add(g.vendorId);
        }
        const availability = await this.buildAvailabilityMap(
          resolvedGroups.flatMap((g) =>
            g.items.map((i) => ({
              cartItemId: i.cartItemId,
              vendorId: g.vendorId,
              offerVariantId: i.offerVariantId,
              quantity: i.quantity,
            })),
          ),
          customerId,
          tx,
        );
        for (const g of resolvedGroups) {
          const eligible = branchesCoveringAll(
            g.items.map((i) => ({
              cartItemId: i.cartItemId,
              vendorId: g.vendorId,
              offerVariantId: i.offerVariantId,
              quantity: i.quantity,
            })),
            availability,
          );
          if (eligible.length === 0) {
            throw new ConflictException({
              code: 'NO_SINGLE_BRANCH_FOR_STORE',
              message:
                "No single branch can prepare all of this store's products in these quantities",
              details: [{ vendor_id: g.vendorId }],
            });
          }
          if (!eligible.includes(g.branchId)) {
            throw new ConflictException({
              code: 'BRANCH_NOT_ELIGIBLE',
              message:
                "This branch can no longer prepare all of this store's products - review your choice",
              details: [{ vendor_id: g.vendorId, branch_id: g.branchId }],
            });
          }
        }
      }

      // Codex review round 4 on commit 95a8430 (fix #1): one single,
      // consistent global lock order for this whole transaction -
      //  (1) every CheckoutReservation row this checkout might need to
      //      sweep, across EVERY stock/window key it touches, locked
      //      together in one sorted batch, before anything else;
      //  (2) vendor rows (eligibility), sorted;
      //  (3) BranchStock rows, sorted;
      //  (4) DeliveryWindow rows, sorted.
      // confirm()/cancelReservation() already lock in this same
      // relative order (reservation row first, then vendor rows where
      // applicable, then stock rows - see their own comments). The
      // round-3 version of this method discovered and locked
      // reservations ONE STOCK ROW AT A TIME, interleaved with locking
      // that same row - which meant two different "batches" within one
      // reserve() call (or between reserve() and a concurrent
      // cancel()/confirm()) could each hold a lock the other was still
      // waiting for. Locking the FULL reservation set up front, before
      // touching any vendor/stock/window row, closes that gap.
      const stockKeys = new Map<
        string,
        { vendorId: string; branchId: string; offerVariantId: string }
      >();
      for (const g of resolvedGroups) {
        for (const item of g.items) {
          stockKeys.set(
            stockLockKey(g.vendorId, g.branchId, item.offerVariantId),
            {
              vendorId: g.vendorId,
              branchId: g.branchId,
              offerVariantId: item.offerVariantId,
            },
          );
        }
      }
      // TB-5: the previous reservations' rows join the same sorted lock
      // sets, so releasing them never breaks the global lock order.
      const newStockKeys = new Set(stockKeys.keys());
      for (const r of previous) {
        for (const item of r.items) {
          stockKeys.set(
            stockLockKey(item.vendorId, item.branchId, item.offerVariantId),
            {
              vendorId: item.vendorId,
              branchId: item.branchId,
              offerVariantId: item.offerVariantId,
            },
          );
        }
      }
      const sortedStockKeys = [...stockKeys.keys()].sort();

      const windowIdByKey = new Map<string, string>();
      const windowDateKeys: {
        deliveryWindowId: string;
        scheduledDate: Date;
      }[] = [];
      for (const g of resolvedGroups) {
        if (g.fulfilmentMethod === 'DELIVERY') {
          windowIdByKey.set(
            windowLockKey(
              g.vendorId,
              g.branchId,
              g.windowId!,
              g.scheduledDate!,
            ),
            g.windowId!,
          );
          windowDateKeys.push({
            deliveryWindowId: g.windowId!,
            scheduledDate: parseDateOnly(g.scheduledDate!),
          });
        }
      }
      const sortedWindowIds = [
        ...new Set([
          ...windowIdByKey.values(),
          ...previous.flatMap((r) => r.slots.map((sl) => sl.deliveryWindowId)),
        ]),
      ].sort();

      // Position 1: the full reservation-lock set, batched across every
      // target stock AND window key at once - not discovered/locked
      // per-row.
      const [expiredFromStock, expiredFromWindows] = await Promise.all([
        findExpiredReservationIdsForStockKeys(tx, [...stockKeys.values()]),
        findExpiredReservationIdsForWindowKeys(tx, windowDateKeys),
      ]);
      const reservationIdsToLock = [
        ...new Set([
          ...expiredFromStock,
          ...expiredFromWindows,
          ...previous.map((r) => r.id),
        ]),
      ];
      await lockReservationRowsSorted(tx, reservationIdsToLock);

      // Position 2: eligibility - vendor locks, sorted internally.
      await assertItemsPurchasable(
        tx,
        this.subscriptionGate,
        correlationId,
        resolvedGroups.flatMap((g) =>
          g.items.map((i) => ({
            vendorId: g.vendorId,
            offerVariantId: i.offerVariantId,
          })),
        ),
      );

      // Position 3, then 4: stock rows, then window rows - using the
      // reservation locks already held above; never re-discovering or
      // re-locking a reservation row from inside this loop.
      const lockedStock = new Map<
        string,
        { id: string; quantity: number; reservedQuantity: number }
      >();
      for (const key of sortedStockKeys) {
        const { vendorId, branchId, offerVariantId } = stockKeys.get(key)!;
        const locked = await lockAndSweepStockRowAssumingReservationsLocked(
          tx,
          vendorId,
          branchId,
          offerVariantId,
          reservationIdsToLock,
        );
        if (!locked) {
          // Only a row this reservation needs must exist.
          if (!newStockKeys.has(key)) continue;
          throw new ConflictException({
            code: 'INSUFFICIENT_STOCK',
            message: 'No stock recorded for this item at the selected branch',
          });
        }
        lockedStock.set(key, locked);
      }
      for (const windowId of sortedWindowIds) {
        await lockDeliveryWindowRow(tx, windowId);
      }

      // TB-5: release what the customer still holds, under the locks
      // above, before this reservation checks availability - the
      // replaced hold counts as available again for its replacement.
      if (previous.length > 0) {
        await this.releaseLockedHolds(
          tx,
          previous.flatMap((r) => r.items),
          lockedStock,
        );
        await tx.checkoutReservation.deleteMany({
          where: { id: { in: previous.map((r) => r.id) } },
        });
      }

      // Phase 3: locks held - check availability and write.
      const reservation = await tx.checkoutReservation.create({
        data: {
          customerId,
          expiresAt,
          platformTermsVersion: dto.terms_version,
          termsAcceptedAt: new Date(),
        },
      });

      for (const g of resolvedGroups) {
        for (const item of g.items) {
          const key = stockLockKey(g.vendorId, g.branchId, item.offerVariantId);
          const stock = lockedStock.get(key)!;
          const available = stock.quantity - stock.reservedQuantity;
          if (available < item.quantity) {
            throw new ConflictException({
              code: 'INSUFFICIENT_STOCK',
              // TB-1: never the branch's real quantity.
              message: 'The requested quantity is not available at this branch',
            });
          }
          await tx.branchStock.update({
            where: { id: stock.id },
            data: { reservedQuantity: { increment: item.quantity } },
          });
          stock.reservedQuantity += item.quantity;
          // Sprint 19 (approved decision 3.4: "Any reserve that leaves
          // only 1-3 stock notifies owner and branch employee").
          // Stateless by design, no new column: fires only on the
          // CROSSING into the low band (available was > 3 before this
          // increment, 1-3 after it) - never again while it stays low,
          // and correctly fires again after a restock-then-redrop,
          // since "before" is re-evaluated fresh every single reserve()
          // call against the row's current state under its own lock.
          const afterReserve = available - item.quantity;
          // 2026-11-22: the owner's safety threshold is the source of truth
          // (the 1-3 band only while none is set) - read from the row this
          // transaction already holds locked.
          const { safetyStockThreshold } =
            await tx.branchStock.findUniqueOrThrow({
              where: { id: stock.id },
              select: { safetyStockThreshold: true },
            });
          if (
            crossesIntoLowStock(
              available,
              afterReserve,
              safetyStockThreshold,
            ) &&
            (await claimLowStockAlert(tx, g.branchId, item.offerVariantId))
          ) {
            await this.enqueueLowStockNotification(
              tx,
              g.vendorId,
              g.branchId,
              item.offerVariantId,
              afterReserve,
            );
          }
          await tx.checkoutReservationItem.create({
            data: {
              reservationId: reservation.id,
              vendorId: g.vendorId,
              branchId: g.branchId,
              offerVariantId: item.offerVariantId,
              quantity: item.quantity,
              unitPriceAtReserve: item.unitPrice,
              fulfilmentMethod: g.fulfilmentMethod,
              paymentMethod: g.paymentMethod,
              cartItemId: item.cartItemId,
              customerNote: g.customerNote,
            },
          });
        }

        if (g.fulfilmentMethod === 'DELIVERY') {
          await this.reserveDeliverySlotAlreadyLocked(
            tx,
            reservation.id,
            customerId,
            g.vendorId,
            g.branchId,
            g.addressId!,
            g.windowId!,
            g.scheduledDate!,
            g.branchMinimumOrderValue,
            g.subtotal,
          );
        }
      }

      for (const old of replacedLive) {
        await this.auditLog.record(
          {
            actorId,
            correlationId,
            action: 'checkout.reservation_replaced',
            entityType: 'CheckoutReservation',
            entityId: old.id,
            afterState: { replaced_by: reservation.id },
          },
          tx,
        );
      }

      const responseBody = {
        ...(await this.reservationSummary(tx, reservation.id)),
        // TB-5: true only when a LIVE earlier reservation was released;
        // sweeping expired leftovers alone is not a replacement.
        replaced_previous: replacedLive.length > 0,
      };
      await this.idempotencyCompletion.complete(
        tx,
        idempotencyClaimId,
        responseBody,
        201,
      );
      return responseBody;
    });
  }

  /**
   * TB-5: releases a set of reservation items whose stock rows this
   * transaction already locked (reserve()'s Position 3), keeping the
   * in-memory locked rows in step. Same claim-then-decrement rule as
   * releaseReservationHolds(): only an item this call actually deletes
   * gives its quantity back (the expiry sweep may already have).
   */
  private async releaseLockedHolds(
    tx: Prisma.TransactionClient,
    items: {
      id: string;
      vendorId: string;
      branchId: string;
      offerVariantId: string;
      quantity: number;
    }[],
    lockedStock: Map<
      string,
      { id: string; quantity: number; reservedQuantity: number }
    >,
  ): Promise<void> {
    for (const item of items) {
      const deleted = await tx.checkoutReservationItem.deleteMany({
        where: { id: item.id },
      });
      if (deleted.count === 0) continue;
      const key = stockLockKey(
        item.vendorId,
        item.branchId,
        item.offerVariantId,
      );
      const stock = lockedStock.get(key);
      if (!stock) continue;
      // «سلامة المخزون» (2026-11-25): read back - a released hold on a line
      // with a shortage covers it first (the stock row's trigger)
      const written = await tx.branchStock.update({
        where: { id: stock.id },
        data: { reservedQuantity: { decrement: item.quantity } },
        select: { quantity: true, reservedQuantity: true },
      });
      stock.quantity = written.quantity;
      stock.reservedQuantity = written.reservedQuantity;
    }
  }

  /**
   * Assumes the caller already locked this window row (in canonical
   * order, alongside every other lock this transaction needs) - see
   * reserve()'s own Phase 2 comment.
   */
  private async reserveDeliverySlotAlreadyLocked(
    tx: Prisma.TransactionClient,
    reservationId: string,
    customerId: string,
    vendorId: string,
    branchId: string,
    addressId: string,
    windowId: string,
    scheduledDateStr: string,
    branchMinimumOrderValue: number | null,
    groupSubtotal: number,
  ): Promise<void> {
    const address = await tx.address.findUnique({ where: { id: addressId } });
    if (!address || address.customerId !== customerId) {
      throw new NotFoundException({
        code: 'ADDRESS_NOT_FOUND',
        message: 'Address not found',
      });
    }
    if (!address.zone) {
      throw new ConflictException({
        code: 'ADDRESS_ZONE_NOT_SET',
        message:
          'This address has no delivery zone set - re-save it with a zone to use delivery',
      });
    }

    const zoneSetting = await tx.vendorDeliveryZone.findUnique({
      where: { vendorId_region: { vendorId, region: address.zone } },
    });
    const deliveryFee = resolveDeliveryFee(zoneSetting);
    if (deliveryFee === null) {
      throw new ConflictException({
        code: 'DELIVERY_NOT_AVAILABLE_IN_ZONE',
        message: 'This vendor does not deliver to your zone',
      });
    }

    // Sprint 20b (FR-PRICE-006): the zone's own override, if the owner
    // set one, else the branch's own default - see
    // minimum-order.util.ts's own comment for the precedence rule.
    const effectiveMinimum = resolveDeliveryMinimumOrderValue(
      branchMinimumOrderValue,
      normalizeMinimumOrderValue(zoneSetting?.minimumOrderValue),
    );
    if (effectiveMinimum !== null && groupSubtotal < effectiveMinimum) {
      const blocker = minimumOrderBlocker(
        'DELIVERY',
        effectiveMinimum,
        groupSubtotal,
      );
      throw new ConflictException({
        code: blocker.code,
        message: blocker.message,
        details: [
          {
            branch_id: branchId,
            vendor_id: vendorId,
            fulfilment_method: blocker.fulfilment_method,
            required: blocker.required,
            current: blocker.current,
          },
        ],
      });
    }

    const window = await tx.deliveryWindow.findUnique({
      where: { id: windowId },
    });
    if (
      !window ||
      window.vendorId !== vendorId ||
      window.branchId !== branchId
    ) {
      throw new NotFoundException({
        code: 'DELIVERY_WINDOW_NOT_FOUND',
        message: 'Delivery window not found for this branch',
      });
    }

    const scheduledDate = parseDateOnly(scheduledDateStr);
    // PD-5.1: "today" in Palestine time (delivery-calendar.util.ts).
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

    const expiredSlots = await tx.checkoutReservationSlot.findMany({
      where: {
        deliveryWindowId: windowId,
        scheduledDate,
        reservation: { expiresAt: { lt: new Date() } },
      },
    });
    if (expiredSlots.length > 0) {
      await tx.checkoutReservationSlot.deleteMany({
        where: { id: { in: expiredSlots.map((s) => s.id) } },
      });
    }

    // «نوافذ التوصيل v1»: the shared window state, under the window lock
    // the caller already holds - past, closed (date or a planned branch
    // closure), paused, booking stopped, lead time, then capacity.
    const [state] = await loadSlotStates(tx, {
      vendorId,
      branchId,
      dates: [scheduledDate],
      now,
      windowIds: [windowId],
    });
    assertSlotBookable(state);

    await tx.checkoutReservationSlot.create({
      data: {
        reservationId,
        vendorId,
        branchId,
        deliveryWindowId: windowId,
        scheduledDate,
        deliveryFeeAtReserve: deliveryFee,
        addressId,
      },
    });
  }

  private async reservationSummary(
    tx: Prisma.TransactionClient,
    reservationId: string,
  ) {
    const reservation = await tx.checkoutReservation.findUniqueOrThrow({
      where: { id: reservationId },
      include: { items: true, slots: true },
    });
    return {
      reservation_id: reservation.id,
      expires_at: reservation.expiresAt.toISOString(),
      // the page counts down from (expires_at - server_time), never from its
      // own clock; confirm() decides
      server_time: new Date().toISOString(),
      items: reservation.items.map((i) => ({
        vendor_id: i.vendorId,
        branch_id: i.branchId,
        offer_variant_id: i.offerVariantId,
        quantity: i.quantity,
        unit_price: Number(i.unitPriceAtReserve),
        fulfilment_method: i.fulfilmentMethod,
        payment_method: i.paymentMethod,
      })),
      slots: reservation.slots.map((s) => ({
        vendor_id: s.vendorId,
        branch_id: s.branchId,
        delivery_window_id: s.deliveryWindowId,
        scheduled_date: s.scheduledDate.toISOString().slice(0, 10),
        delivery_fee: Number(s.deliveryFeeAtReserve),
      })),
    };
  }

  // ============================================================
  // CANCEL - explicit early release, idempotent.
  // ============================================================

  async cancelReservation(
    customerId: string,
    reservationId: string,
  ): Promise<{ released: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      // TB-5: the account lock and the customer's reservation lock come
      // first (see lockCustomerCheckout()), then the reservation row.
      await lockCustomerCheckout(tx, customerId);
      // Codex review round 3 on commit 3d81c9b (fix #3): lock the
      // CheckoutReservation row itself FIRST, before reading its items -
      // the same lock, taken the same way, lockAndSweepStockRow() now
      // takes before touching a stock row that has expired items
      // belonging to this reservation. Reservation-row-then-stock-rows
      // is the one consistent global order every release path uses, so
      // a lazy sweep (triggered by an unrelated POS movement) and an
      // explicit cancel can never lock in opposite directions.
      const exists = await lockReservationRowIfExists(tx, reservationId);
      if (!exists) {
        return { released: false };
      }
      const reservation = await tx.checkoutReservation.findUnique({
        where: { id: reservationId },
        include: { items: true, slots: true },
      });
      if (!reservation || reservation.customerId !== customerId) {
        return { released: false };
      }
      await this.releaseReservationHolds(tx, reservation.items);
      await tx.checkoutReservation.delete({ where: { id: reservationId } });
      return { released: true };
    });
  }

  /**
   * Codex review round 3 on commit 3d81c9b (fix #3): each item's
   * release is now its own idempotent, atomic step - delete the
   * CheckoutReservationItem row by id FIRST, and only decrement
   * reservedQuantity if THIS call is the one that actually deleted it.
   * A concurrent lockAndSweepStockRow() sweep (or a second call racing
   * on the same reservation) that already consumed this exact item
   * simply deletes zero rows here and correctly no-ops, instead of
   * blindly decrementing a second time from a stale in-memory quantity.
   * The branch_stock row lock below is still what serializes two
   * concurrent releases touching the SAME stock row against each
   * other - this only adds the "did I really just claim this item"
   * check on top of it.
   */
  private async releaseReservationHolds(
    tx: Prisma.TransactionClient,
    items: {
      id: string;
      vendorId: string;
      branchId: string;
      offerVariantId: string;
      quantity: number;
    }[],
  ): Promise<void> {
    // TB-8: the shared primitive (see releaseReservationItemHolds()).
    await releaseReservationItemHolds(tx, items);
  }

  /**
   * TB-8: RESERVATION_NOT_FOUND says WHY only when it is certain - a
   * `checkout.reservation_replaced` audit row for this reservation,
   * written by this same account's own later reserve() (TB-5) - so the
   * page says "you started another checkout" only then, never for a
   * hold the expiry sweep or a cancel removed. Keyed on the caller's
   * own user id: nothing is revealed about another account's holds.
   */
  private async reservationNotFound(
    reservationId: string,
    actorId: string,
  ): Promise<NotFoundException> {
    const replaced = await this.prisma.auditLog.findFirst({
      where: {
        entityType: 'CheckoutReservation',
        entityId: reservationId,
        action: 'checkout.reservation_replaced',
        actorId,
      },
      select: { id: true },
    });
    return new NotFoundException({
      code: 'RESERVATION_NOT_FOUND',
      message: 'Reservation not found',
      ...(replaced ? { details: [{ reason: 'REPLACED' }] } : {}),
    });
  }

  // ============================================================
  // CONFIRM - re-validate everything, create the real order(s).
  // ============================================================

  async confirm(
    customerId: string,
    reservationId: string,
    actorId: string,
    correlationId: string,
    idempotencyClaimId: string | undefined,
    sandboxCardToken?: SandboxCardToken,
  ) {
    // «الموافقة على الشروط والخصوصية» (2026-12-04): no new order for an
    // account without the CURRENT terms / privacy acceptance (a version may
    // have changed between reserve and confirm) - the hold is left as it is
    await assertCurrentAcceptances(this.prisma, actorId);

    // Expiry is checked (and, if expired, released) in its OWN
    // transaction, committed BEFORE the error is thrown - see this
    // method's own long-standing comment (unchanged from commit
    // d0ea80d): a rolled-back transaction can never "release, but
    // still fail" atomically.
    const expiryOutcome = await this.prisma.$transaction(async (tx) => {
      // TB-5: never alongside a reserve() that could be replacing it
      // (account lock first - see lockCustomerCheckout()).
      await lockCustomerCheckout(tx, customerId);
      // Codex review round 3 on commit 3d81c9b (fix #3): lock the
      // reservation row before reading it or its items - same order as
      // cancelReservation() and lockAndSweepStockRow() now both use.
      const exists = await lockReservationRowIfExists(tx, reservationId);
      if (!exists) {
        return 'not_found' as const;
      }
      const reservation = await tx.checkoutReservation.findUnique({
        where: { id: reservationId },
        include: { items: true },
      });
      if (!reservation || reservation.customerId !== customerId) {
        return 'not_found' as const;
      }
      if (reservation.expiresAt.getTime() < Date.now()) {
        await this.releaseReservationHolds(tx, reservation.items);
        await tx.checkoutReservation.delete({ where: { id: reservationId } });
        return 'expired' as const;
      }
      return 'ok' as const;
    });
    if (expiryOutcome === 'not_found') {
      throw await this.reservationNotFound(reservationId, actorId);
    }
    if (expiryOutcome === 'expired') {
      throw new ConflictException({
        code: 'RESERVATION_EXPIRED',
        message:
          'This checkout hold has expired - please quote and reserve again',
      });
    }

    // VIA phase 2C: a confirmation refused because an item is under a
    // platform hold still releases this reservation's stock and slots -
    // in its own transaction (the refused one rolled back), idempotently
    // (cancelReservation; the hold's own cleanup may have done it first).
    return this.confirmInTransaction(
      customerId,
      reservationId,
      actorId,
      correlationId,
      idempotencyClaimId,
      sandboxCardToken,
    ).catch(async (err: unknown) => {
      if (isPlatformHoldRefusal(err)) {
        await this.cancelReservation(customerId, reservationId);
      }
      throw err;
    });
  }

  private async confirmInTransaction(
    customerId: string,
    reservationId: string,
    actorId: string,
    correlationId: string,
    idempotencyClaimId: string | undefined,
    sandboxCardToken?: SandboxCardToken,
  ) {
    return this.prisma.$transaction(async (tx) => {
      // Review-round requirement: the account-state lock is taken
      // FIRST, before even the reservation lock - the global fixed order
      // customer-account-lock.util.ts documents, now taken together by
      // lockCustomerCheckout() in every checkout path (TB-5). Closes the
      // race where DELETE /customers/me and confirm() interleave such
      // that confirm() reads "not yet deactivated" a moment before
      // deactivate() commits, then still creates a BranchOrder for an
      // account that is, by the time anyone reads it again, already
      // deactivated; and a reserve() replacing this reservation waits
      // for this payment to finish or roll back, and vice versa.
      const ownerUserId = await lockCustomerCheckout(tx, customerId);
      const ownerFresh = await tx.user.findUniqueOrThrow({
        where: { id: ownerUserId },
        select: { deactivatedAt: true },
      });
      if (ownerFresh.deactivatedAt !== null) {
        throw new ForbiddenException({
          code: 'ACCOUNT_DEACTIVATED',
          message: 'This account is deactivated - checkout cannot be completed',
        });
      }

      // Codex review round 3 on commit 3d81c9b (fix #3): lock the
      // reservation row here too, before reading it fresh - a
      // concurrent lockAndSweepStockRow() sweep that decides (indepen-
      // dently) this reservation is expired must fully serialize
      // against this transaction, never interleave with it.
      const exists = await lockReservationRowIfExists(tx, reservationId);
      const reservation = exists
        ? await tx.checkoutReservation.findUnique({
            where: { id: reservationId },
            include: { items: true, slots: true },
          })
        : null;
      if (!reservation || reservation.customerId !== customerId) {
        throw await this.reservationNotFound(reservationId, actorId);
      }
      // Defensive re-check: the expiry-check transaction above already
      // verified this reservation was not expired and committed, but a
      // narrow gap exists between that commit and this transaction
      // starting - if a sweep triggered by something else (e.g. a POS
      // movement) crossed paths with that exact boundary and released
      // some or all of this reservation's items in between, this must
      // never silently create an order with fewer items than the
      // customer actually reserved.
      if (
        reservation.expiresAt.getTime() < Date.now() ||
        reservation.items.length === 0
      ) {
        await this.releaseReservationHolds(tx, reservation.items);
        await tx.checkoutReservation.delete({ where: { id: reservationId } });
        throw new ConflictException({
          code: 'RESERVATION_EXPIRED',
          message:
            'This checkout hold has expired - please quote and reserve again',
        });
      }

      // Codex review round 2: eligibility can change DURING the
      // 10-minute hold (owner unpublishes, offer goes DRAFT,
      // subscription lapses) - re-check at confirm, not just reserve.
      await assertItemsPurchasable(
        tx,
        this.subscriptionGate,
        correlationId,
        reservation.items.map((i) => ({
          vendorId: i.vendorId,
          offerVariantId: i.offerVariantId,
        })),
      );

      const priceChanges: {
        offer_variant_id: string;
        old_price: number;
        new_price: number;
      }[] = [];
      const variantIds = [
        ...new Set(reservation.items.map((i) => i.offerVariantId)),
      ];
      const variants = await tx.offerVariant.findMany({
        where: { id: { in: variantIds } },
      });
      const variantById = new Map(variants.map((v) => [v.id, v]));
      for (const item of reservation.items) {
        const variant = variantById.get(item.offerVariantId);
        if (!variant) continue;
        const currentPrice = effectivePrice(variant);
        if (currentPrice !== Number(item.unitPriceAtReserve)) {
          priceChanges.push({
            offer_variant_id: item.offerVariantId,
            old_price: Number(item.unitPriceAtReserve),
            new_price: currentPrice,
          });
        }
      }

      const feeChanges: {
        delivery_window_id: string;
        old_fee: number;
        new_fee: number | null;
      }[] = [];
      for (const slot of reservation.slots) {
        const address = await tx.address.findUnique({
          where: { id: slot.addressId },
        });
        const currentSetting = address?.zone
          ? await tx.vendorDeliveryZone.findUnique({
              where: {
                vendorId_region: {
                  vendorId: slot.vendorId,
                  region: address.zone,
                },
              },
            })
          : null;
        const currentFee = resolveDeliveryFee(currentSetting);
        if (
          currentFee === null ||
          currentFee !== Number(slot.deliveryFeeAtReserve)
        ) {
          feeChanges.push({
            delivery_window_id: slot.deliveryWindowId,
            old_fee: Number(slot.deliveryFeeAtReserve),
            new_fee: currentFee,
          });
        }
      }

      if (priceChanges.length > 0 || feeChanges.length > 0) {
        const priceLines = priceChanges.map(
          (c) =>
            `variant ${c.offer_variant_id}: ${c.old_price} -> ${c.new_price}`,
        );
        const feeLines = feeChanges.map(
          (c) =>
            `delivery fee for window ${c.delivery_window_id}: ${c.old_fee} -> ${c.new_fee ?? 'unavailable'}`,
        );
        throw new ConflictException({
          code: 'CHECKOUT_PRICE_CHANGED',
          message: `One or more prices changed since this checkout was reserved: ${[...priceLines, ...feeLines].join('; ')}`,
          // Structured diff for the UI (the message text above is kept
          // as-is for existing clients).
          details: [
            ...priceChanges.map((c) => ({ type: 'price_change', ...c })),
            ...feeChanges.map((c) => ({ type: 'delivery_fee_change', ...c })),
          ],
        });
      }

      const itemsByBranch = new Map<string, typeof reservation.items>();
      for (const item of reservation.items) {
        const key = `${item.vendorId}:${item.branchId}`;
        const list = itemsByBranch.get(key) ?? [];
        list.push(item);
        itemsByBranch.set(key, list);
      }
      const slotByBranchKey = new Map(
        reservation.slots.map((s) => [`${s.vendorId}:${s.branchId}`, s]),
      );

      // Codex review round 2 (deadlock fix): the real decrement locks
      // one row per statement - sort ALL items by canonical stock key
      // FIRST, decrement in that global order, before any BranchOrder
      // is created, so lock-acquisition order never depends on how the
      // items happened to group by branch.
      const sortedItems = [...reservation.items].sort((a, b) => {
        const ka = stockLockKey(a.vendorId, a.branchId, a.offerVariantId);
        const kb = stockLockKey(b.vendorId, b.branchId, b.offerVariantId);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      // 2026-11-22: each line's quantity after the decrement, for its
      // ORDER_SALE stock log line written once its BranchOrder exists below
      // (same transaction; the decrement itself is unchanged).
      const resultingByItem = new Map<(typeof sortedItems)[number], number>();
      for (const item of sortedItems) {
        const updated = await tx.$queryRaw<{ id: string; quantity: number }[]>`
          UPDATE branch_stock
          SET quantity = quantity - ${item.quantity}, "reservedQuantity" = "reservedQuantity" - ${item.quantity}, "updatedAt" = now()
          WHERE "vendorId" = ${item.vendorId} AND "branchId" = ${item.branchId} AND "offerVariantId" = ${item.offerVariantId}
            AND quantity - ${item.quantity} >= 0 AND "reservedQuantity" - ${item.quantity} >= 0
          RETURNING id, quantity
        `;
        if (updated.length === 0) {
          throw new ConflictException({
            code: 'INSUFFICIENT_STOCK',
            message: 'Stock changed unexpectedly - please try again',
          });
        }
        resultingByItem.set(item, updated[0].quantity);
      }

      // «نوافذ التوصيل v1»: every held delivery slot is re-checked HERE,
      // under its window row lock (taken after the stock rows - the same
      // order reserve() uses), against what may have changed since the
      // hold: a planned branch closure, a closed or booking-stopped date,
      // a paused window, a longer lead time, a lower capacity. The hold
      // itself is excluded from the count (it already is the seat). Any
      // failure rolls this whole transaction back - no order, no stock
      // change, the customer's cart untouched - and orders confirmed
      // earlier are never affected.
      const slotsToRecheck = [...reservation.slots].sort((a, b) =>
        a.deliveryWindowId < b.deliveryWindowId
          ? -1
          : a.deliveryWindowId > b.deliveryWindowId
            ? 1
            : 0,
      );
      for (const slot of slotsToRecheck) {
        await lockDeliveryWindowRow(tx, slot.deliveryWindowId);
        const [slotState] = await loadSlotStates(tx, {
          vendorId: slot.vendorId,
          branchId: slot.branchId,
          dates: [slot.scheduledDate],
          now: new Date(),
          windowIds: [slot.deliveryWindowId],
          excludeReservationId: reservation.id,
        });
        if (slotState?.status !== 'OPEN') {
          throw new ConflictException({
            code: 'SLOT_NO_LONGER_AVAILABLE',
            message:
              'The delivery time you held is no longer available - choose another time',
            details: [
              {
                delivery_window_id: slot.deliveryWindowId,
                scheduled_date: slot.scheduledDate.toISOString().slice(0, 10),
                status: slotState?.status ?? 'NOT_FOUND',
              },
            ],
          });
        }
      }

      // PD-3: what each line is right now, frozen onto its order item.
      const snapshots = await purchaseSnapshots(
        tx,
        sortedItems.map((i) => i.offerVariantId),
      );
      // PD-4 (decision 6): the size-guide version describing each line's
      // size when bought - kept for any later return dispute.
      const guideVersions = await this.sizeGuides.versionSnapshots(
        tx,
        sortedItems.map((i) => i.offerVariantId),
      );

      let onlineTotal = 0;
      for (const [key, items] of itemsByBranch) {
        if (items[0].paymentMethod !== 'ONLINE') continue;
        // Review-round fix: Decimal-precise, same as quote()'s own
        // subtotal above - this is real money about to be charged via
        // sandboxPayment.charge().
        const subtotal = sumLineAmounts(
          items.map((i) => ({
            amount: i.unitPriceAtReserve,
            quantity: i.quantity,
          })),
        );
        const slot = slotByBranchKey.get(key);
        const deliveryFee = slot ? Number(slot.deliveryFeeAtReserve) : 0;
        onlineTotal = addMoney(onlineTotal, subtotal, deliveryFee);
      }

      const customerOrder = await tx.customerOrder.create({
        data: {
          customerId,
          // Sprint 20b (FR-CART-012): a verbatim snapshot of the
          // reservation's own acceptance - reserve() never allows a
          // reservation to exist without both set, so these are never
          // backfilled or defaulted here.
          platformTermsVersion: reservation.platformTermsVersion,
          termsAcceptedAt: reservation.termsAcceptedAt,
        },
      });

      let paymentTransactionId: string | null = null;
      if (onlineTotal > 0) {
        const result = await this.sandboxPayment.charge(
          onlineTotal,
          sandboxCardToken,
        );
        if (!result.success) {
          // Everything above (stock decrement, order rows) rolls back with
          // this throw, so the reservation stays live and the customer can
          // retry inside the same 10-minute hold.
          throw new ConflictException({
            code: 'PAYMENT_FAILED',
            message: 'The sandbox payment was not successful',
            details: [{ decline_code: result.declineCode ?? 'card_declined' }],
          });
        }
        const transaction = await tx.paymentTransaction.create({
          data: {
            customerOrderId: customerOrder.id,
            amount: onlineTotal,
            status: 'SUCCEEDED',
            sandboxReference: result.reference,
          },
        });
        paymentTransactionId = transaction.id;
      }

      // «رمز استلام آمن»: no pickup code at confirm - it is issued when the
      // order is marked ready and shown in her order then (never here)
      const createdBranchOrders: {
        id: string;
        fulfilment_method: string;
        total: number;
      }[] = [];

      for (const [key, items] of itemsByBranch) {
        const [vendorId, branchId] = key.split(':');
        const fulfilmentMethod = items[0].fulfilmentMethod;
        const paymentMethod = items[0].paymentMethod;
        const slot = slotByBranchKey.get(key);
        // Review-round fix: Decimal-precise, same reasoning as above -
        // this is the amount persisted on the BranchOrder row.
        const subtotal = sumLineAmounts(
          items.map((i) => ({
            amount: i.unitPriceAtReserve,
            quantity: i.quantity,
          })),
        );
        const deliveryFee = slot ? Number(slot.deliveryFeeAtReserve) : null;
        const total = addMoney(subtotal, deliveryFee ?? 0);

        // Sprint 21 (PDR-030): the vendor's return policy exactly AS
        // IT IS right now, snapshotted onto this BranchOrder and never
        // re-read afterward - see return-policy.util.ts's own comment.
        // A later change to the vendor's live policy must never
        // retroactively change what this already-placed order is
        // eligible for.
        const vendorForReturnPolicy = await tx.vendor.findUniqueOrThrow({
          where: { id: vendorId },
          select: {
            returnsEnabled: true,
            returnMode: true,
            returnWindowDays: true,
            returnFeeIls: true,
            exchangeFeeIls: true,
            returnPolicyUpdatedAt: true,
          },
        });
        const returnPolicySnapshot = buildReturnPolicySnapshot(
          vendorForReturnPolicy,
        );

        const baseData = {
          customerOrderId: customerOrder.id,
          vendorId,
          branchId,
          deliveryWindowId: slot?.deliveryWindowId,
          scheduledDate: slot?.scheduledDate,
          addressId: slot?.addressId,
          fulfilmentMethod,
          paymentMethod,
          subtotal,
          deliveryFee,
          total,
          // Sprint 20b (FR-CART-014): every item in this group carries
          // the identical value (denormalized at reserve() time, same
          // convention as fulfilmentMethod/paymentMethod above) - null
          // when the customer left no note for this group.
          customerNote: items[0].customerNote,
          paymentTransactionId:
            paymentMethod === 'ONLINE' ? paymentTransactionId : null,
          returnPolicySnapshotEnabled:
            returnPolicySnapshot.returnPolicySnapshotEnabled,
          returnPolicySnapshotMode:
            returnPolicySnapshot.returnPolicySnapshotMode,
          returnPolicySnapshotWindowDays:
            returnPolicySnapshot.returnPolicySnapshotWindowDays,
          returnPolicySnapshotFeeIls:
            returnPolicySnapshot.returnPolicySnapshotFeeIls?.toFixed(2) ?? null,
          returnPolicySnapshotExchangeFeeIls:
            returnPolicySnapshot.returnPolicySnapshotExchangeFeeIls?.toFixed(
              2,
            ) ?? null,
          returnPolicySnapshotVersion:
            returnPolicySnapshot.returnPolicySnapshotVersion,
        };

        // «عنوان التوصيل»: a copy of the address as it is now - the order
        // never re-reads her address book (she may edit it later)
        const addressRow = slot?.addressId
          ? await tx.address.findUnique({ where: { id: slot.addressId } })
          : null;
        if (fulfilmentMethod === 'DELIVERY' && !addressRow) {
          throw new ConflictException({
            code: 'ADDRESS_NOT_FOUND',
            message: 'The delivery address of this checkout is gone',
          });
        }
        const branchOrder = await tx.branchOrder.create({
          data: {
            ...baseData,
            pickupCode: null,
            ...(fulfilmentMethod === 'DELIVERY' && addressRow
              ? deliveryAddressCopy(addressRow)
              : {}),
          },
        });

        for (const item of items) {
          await tx.branchOrderItem.create({
            data: {
              vendorId: item.vendorId,
              branchOrderId: branchOrder.id,
              offerVariantId: item.offerVariantId,
              quantity: item.quantity,
              unitPrice: item.unitPriceAtReserve,
              ...snapshots.get(item.offerVariantId),
              sizeGuideVersionIdSnapshot:
                guideVersions.get(item.offerVariantId) ?? null,
            },
          });
          // «إدارة مخزون الفرع v1» (2026-11-22): the stock log line of this
          // order's units (the decrement above already happened, unchanged)
          await tx.stockMovement.create({
            data: {
              vendorId: item.vendorId,
              branchId: item.branchId,
              offerVariantId: item.offerVariantId,
              quantityDelta: -item.quantity,
              resultingQuantity: resultingByItem.get(item)!,
              reason: 'ORDER_SALE',
              reasonNote: 'طلب أونلاين',
              actorId,
              actorRole: 'CUSTOMER',
              branchOrderId: branchOrder.id,
            },
          });
        }

        await this.auditLog.record(
          {
            actorId,
            correlationId,
            action: 'branch_order.created',
            entityType: 'BranchOrder',
            entityId: branchOrder.id,
            afterState: {
              status: branchOrder.status,
              total: Number(branchOrder.total),
              fulfilment_method: branchOrder.fulfilmentMethod,
            },
          },
          tx,
        );
        await this.enqueueNewOrderForEmployeeNotification(
          tx,
          vendorId,
          branchId,
          branchOrder.id,
        );
        await this.enqueueNewOrderForOwnerAndShopper(
          tx,
          vendorId,
          branchId,
          branchOrder.id,
          actorId,
        );

        createdBranchOrders.push({
          id: branchOrder.id,
          fulfilment_method: fulfilmentMethod,
          total,
        });
      }

      // Codex review round 2 (fix #2): decrement only the RESERVED
      // amount from the ORIGINAL cart line (tracked via cartItemId at
      // reserve time), never bulk-delete by vendor+variant match - a
      // customer who raised this line's quantity during the hold keeps
      // the extra, never-reserved units. Two conditional statements,
      // not one: cart_items.quantity has its own CHECK (quantity > 0),
      // so an UPDATE can never be the one to write it down to exactly
      // zero - the first statement only succeeds when positive
      // quantity remains; if it matches nothing, the line is either
      // already gone or exactly (or over-)consumed, and the second,
      // separately-scoped DELETE removes it in precisely that case (a
      // concurrent quantity bump between the two re-evaluates fresh
      // under this same transaction's snapshot, so it's never wrongly
      // deleted). If the line was deleted or its quantity dropped
      // below what's being reconciled, both statements simply match
      // zero rows: the cart is secondary bookkeeping that must never
      // block a valid checkout.
      for (const item of reservation.items) {
        if (!item.cartItemId) continue;
        const updated = await tx.$queryRaw<{ id: string }[]>`
          UPDATE cart_items
          SET quantity = quantity - ${item.quantity}, "updatedAt" = now()
          WHERE id = ${item.cartItemId} AND quantity - ${item.quantity} > 0
          RETURNING id
        `;
        if (updated.length === 0) {
          await tx.cartItem.deleteMany({
            where: { id: item.cartItemId, quantity: { lte: item.quantity } },
          });
        }
      }

      await tx.checkoutReservation.delete({ where: { id: reservationId } });

      const responseBody = {
        customer_order_id: customerOrder.id,
        branch_orders: createdBranchOrders,
      };
      await this.idempotencyCompletion.complete(
        tx,
        idempotencyClaimId,
        responseBody,
        201,
      );
      return responseBody;
    });
  }

  // Sprint 19: recipient snapshot taken HERE, inside the SAME
  // transaction reserve() already holds the stock row lock under -
  // never resolved later at relay time. Owner(s) AND the branch's
  // active employee(s), per the approved decision's own wording
  // (deliberately different from stock_movement's owner-only
  // recipients above).
  private async enqueueLowStockNotification(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    offerVariantId: string,
    remainingQuantity: number,
  ): Promise<void> {
    const recipients = await tx.vendorUser.findMany({
      where: {
        vendorId,
        OR: [
          { role: 'OWNER' },
          { role: 'BRANCH_EMPLOYEE', branchId, status: 'ACTIVE' },
        ],
      },
      select: { userId: true },
    });
    for (const recipient of recipients) {
      await this.outbox.enqueue(
        {
          eventType: 'checkout.low_stock_after_reserve',
          audience: 'STORE',
          payload: {
            vendor_id: vendorId,
            branch_id: branchId,
            offer_variant_id: offerVariantId,
            remaining_quantity: remainingQuantity,
            recipient_user_id: recipient.userId,
          },
        },
        tx,
      );
    }
  }

  // Sprint 19 (approved decision 3.5: "Employee gets immediate
  // new-order notification; owner receives exceptions, not every
  // order" - the employee ONLY, deliberately unlike every other
  // owner-directed event above). Recipient snapshot taken HERE, same
  // transaction as the BranchOrder itself.
  private async enqueueNewOrderForEmployeeNotification(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    branchOrderId: string,
  ): Promise<void> {
    const employees = await tx.vendorUser.findMany({
      where: { vendorId, branchId, role: 'BRANCH_EMPLOYEE', status: 'ACTIVE' },
      select: { userId: true },
    });
    for (const employee of employees) {
      await this.outbox.enqueue(
        {
          eventType: 'branch_order.new_order_for_employee',
          audience: 'STORE',
          payload: {
            vendor_id: vendorId,
            branch_id: branchId,
            branch_order_id: branchOrderId,
            recipient_user_id: employee.userId,
          },
        },
        tx,
      );
    }
  }

  /**
   * «تأكيد الطلب» (2026-12-04): with the order itself, in the same
   * transaction (so a retried / replayed confirm never adds a second one -
   * the reservation is consumed, the idempotent replay returns the saved
   * answer, and Notification is unique per (event, recipient)):
   *  - every OWNER of the store: «طلب جديد» - whether or not the branch has
   *    active employees (they get NEW_ORDER_FOR_EMPLOYEE above);
   *  - the shopper: «تم استلام طلبك», with the order's link.
   * The payloads carry ids only - never an address, a code or a price.
   */
  private async enqueueNewOrderForOwnerAndShopper(
    tx: Prisma.TransactionClient,
    vendorId: string,
    branchId: string,
    branchOrderId: string,
    shopperUserId: string,
  ): Promise<void> {
    const owners = await tx.vendorUser.findMany({
      where: { vendorId, role: 'OWNER', status: 'ACTIVE' },
      select: { userId: true },
    });
    for (const owner of owners) {
      await this.outbox.enqueue(
        {
          eventType: 'branch_order.new_order_for_owner',
          audience: 'STORE',
          payload: {
            vendor_id: vendorId,
            branch_id: branchId,
            branch_order_id: branchOrderId,
            recipient_user_id: owner.userId,
          },
        },
        tx,
      );
    }
    await this.outbox.enqueue(
      {
        eventType: 'branch_order.placed',
        audience: 'CUSTOMER',
        payload: {
          vendor_id: vendorId,
          branch_id: branchId,
          branch_order_id: branchOrderId,
          recipient_user_id: shopperUserId,
        },
      },
      tx,
    );
  }
}
