import Decimal from 'decimal.js';
import { roundIls, toDecimal } from '../offers/pricing/effective-price.util';

/**
 * «دورة الإرجاعات V1» (2026-11-26) - the owner's rules in ONE place, pure
 * and DB-free (the service, the queue / board, the shopper's page and the
 * sweep all read them from here).
 *
 * 1. Window: 14 days from delivery (DELIVERY) or from the hand-over at the
 *    branch (PICKUP). An order keeps its own snapshot; an older snapshot is
 *    never made SHORTER (effective = max(snapshot, 14)).
 * 2. Returning in the branch is free: no return fee is ever deducted (an
 *    older order's snapshotted fee is waived). The exchange fee is unchanged.
 * 3. Only the branch that fulfilled the order receives its return (no
 *    cross-branch receipt, no stock moved between branches) - and only while
 *    that branch is open (its opening hours; a branch with no hours set is
 *    not blocked).
 * 4. Every piece is inspected on its own:
 *      INTACT               -> back to sellable stock, full refund
 *      MANUFACTURING_DEFECT -> full refund, NOT back to sellable stock
 *      WRONG_ITEM           -> full refund, NOT back to sellable stock
 *      CUSTOMER_DAMAGE      -> NOT back to stock; the OWNER decides
 *    Any CUSTOMER_DAMAGE piece sends the return to AWAITING_OWNER_DECISION.
 * 5. Money is never claimed as paid: a recorded refund waits for an
 *    explicit «تم تسليمه نقداً» (COD) / «تم تنفيذ الاسترداد» (online).
 *    Refunds of an order never exceed what was actually paid for it.
 */
export const RETURN_WINDOW_DAYS = 14;
/** An approved return keeps at least this long to be handed in (a late store approval). */
export const MIN_DROPOFF_AFTER_APPROVAL_HOURS = 24;
/** The drop-off reminder goes this long before the deadline (once). */
export const DROPOFF_REMINDER_HOURS = 48;
const DAY_MS = 86_400_000;

export function effectiveWindowDays(snapshotWindowDays: number | null): number {
  return Math.max(snapshotWindowDays ?? 0, RETURN_WINDOW_DAYS);
}

/** The drop-off deadline: anchor (deliveredAt / pickedUpAt) + the effective window. */
export function dropoffDeadline(
  anchor: Date,
  snapshotWindowDays: number | null,
): Date {
  return new Date(
    anchor.getTime() + effectiveWindowDays(snapshotWindowDays) * DAY_MS,
  );
}

/** Code expiry at approval: the deadline, never less than 24 h from the approval. */
export function codeExpiryAtApproval(deadline: Date, now: Date): Date {
  const floor = new Date(
    now.getTime() + MIN_DROPOFF_AFTER_APPROVAL_HOURS * 3_600_000,
  );
  return deadline > floor ? deadline : floor;
}

export const UNIT_CONDITIONS = [
  'INTACT',
  'MANUFACTURING_DEFECT',
  'WRONG_ITEM',
  'CUSTOMER_DAMAGE',
] as const;
export type UnitCondition = (typeof UNIT_CONDITIONS)[number];

export const isRestocked = (c: UnitCondition) => c === 'INTACT';
export const needsOwner = (c: UnitCondition) => c === 'CUSTOMER_DAMAGE';

/** The owner's decision on the damaged / used pieces - closed reason lists. */
export const OWNER_DECISIONS = [
  'ACCEPT_FULL',
  'ACCEPT_PARTIAL',
  'REJECT',
] as const;
export type OwnerDecision = (typeof OWNER_DECISIONS)[number];
export const OWNER_REASONS_BY_DECISION: Record<
  OwnerDecision,
  readonly string[]
> = {
  ACCEPT_FULL: ['DEFECT_CONFIRMED', 'GOODWILL', 'OTHER'],
  ACCEPT_PARTIAL: ['USAGE_SIGNS', 'CUSTOMER_DAMAGE', 'MISSING_PARTS', 'OTHER'],
  REJECT: ['USAGE_SIGNS', 'CUSTOMER_DAMAGE', 'MISSING_PARTS', 'OTHER'],
};
export const OWNER_REASON_CODES = [
  'DEFECT_CONFIRMED',
  'GOODWILL',
  'USAGE_SIGNS',
  'CUSTOMER_DAMAGE',
  'MISSING_PARTS',
  'OTHER',
] as const;

/** «رفض عند الاستلام» - nothing is taken at the counter. */
export const COUNTER_REFUSAL_REASONS = [
  'NOT_ORDER_ITEM',
  'PIECES_MISSING',
  'OTHER',
] as const;
export type CounterRefusalReason = (typeof COUNTER_REFUSAL_REASONS)[number];

/** A note is required for «سبب آخر» and for a damaged piece. */
export const MIN_NOTE = 10;
export const MAX_NOTE = 500;

export interface UnitInput {
  condition: UnitCondition;
  note?: string | null;
}

export interface InspectionSummary {
  total: number;
  intact: number;
  /** full refund, not restocked */
  autoNotRestocked: number;
  damaged: number;
  needsOwner: boolean;
}

export function summarize(units: UnitInput[]): InspectionSummary {
  const intact = units.filter((u) => u.condition === 'INTACT').length;
  const damaged = units.filter((u) => needsOwner(u.condition)).length;
  return {
    total: units.length,
    intact,
    autoNotRestocked: units.length - intact - damaged,
    damaged,
    needsOwner: damaged > 0,
  };
}

/** The line's unit price x n pieces (2 decimals). */
export function piecesAmount(unitPrice: unknown, pieces: number): Decimal {
  return roundIls(toDecimal(unitPrice).times(pieces));
}

/**
 * The refund of a return: every piece accepted by the rule (intact, defect,
 * wrong) in full, plus what the owner granted for the damaged ones; then
 * capped at what is still refundable on the order (paid minus every earlier
 * refund). Never negative.
 */
export function returnRefund(
  unitPrice: unknown,
  autoPieces: number,
  ownerGranted: Decimal | null,
  stillRefundable: Decimal,
): { amount: Decimal; capped: boolean } {
  const wanted = piecesAmount(unitPrice, autoPieces).plus(
    ownerGranted ?? new Decimal(0),
  );
  const cap = stillRefundable.isNegative() ? new Decimal(0) : stillRefundable;
  const amount = roundIls(Decimal.min(wanted, cap));
  return { amount, capped: amount.lessThan(wanted) };
}

/** What was really paid for an order: online = its total; COD = what was collected (never above the total). */
export function paidForOrder(order: {
  paymentMethod: string;
  total: unknown;
  codCollectedAmount: unknown;
}): Decimal {
  const total = toDecimal(order.total);
  if (order.paymentMethod !== 'COD') return total;
  if (order.codCollectedAmount == null) return new Decimal(0);
  return Decimal.min(total, toDecimal(order.codCollectedAmount));
}
