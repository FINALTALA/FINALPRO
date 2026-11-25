/**
 * «نافذة إلغاء أوضح» (2026-11-25): the closed list of reasons the owner / a
 * branch employee picks when cancelling a whole order. OTHER needs the team's
 * own explanation (10+ characters). The shopper is shown a fixed message per
 * code (web), never the team's text. Mirrored by the CHECK of migration
 * 20261203120000_order_cancel_reasons.
 */
export const CANCEL_REASON_CODES = [
  'CUSTOMER_REQUEST',
  'OUT_OF_STOCK',
  'ITEM_DAMAGED',
  'CUSTOMER_UNREACHABLE',
  'DUPLICATE_ORDER',
  'OTHER',
] as const;
export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

/** package C: the reason the system's «إعادة القطع للمخزون» stores for an
 * uncollected pickup order - never chosen in the cancel dialog. */
export const NOT_COLLECTED = 'NOT_COLLECTED' as const;
export const PICKUP_HOLD_DAYS = 7;
export const PICKUP_REMINDER_DAY = 3;
export const PICKUP_FINAL_REMINDER_DAY = 6;

/**
 * «سياسة الإلغاء الآمنة» (2026-11-25, package B): the operational reasons a
 * BRANCH EMPLOYEE may cancel with - and only a cash-on-delivery order before
 * the hand-over (a cancellation that triggers an online refund needs the
 * owner). «سبب آخر» is the owner's.
 */
export const EMPLOYEE_CANCEL_REASON_CODES: readonly CancelReasonCode[] = [
  'OUT_OF_STOCK',
  'ITEM_DAMAGED',
  'DUPLICATE_ORDER',
  'CUSTOMER_UNREACHABLE',
  'CUSTOMER_REQUEST',
];
