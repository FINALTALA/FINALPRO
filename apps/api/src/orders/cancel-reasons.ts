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
