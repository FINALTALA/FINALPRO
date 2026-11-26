/**
 * «التوصيل v2 - دورة التوصيل بعد الإرسال للناقل» (package B): the closed
 * lists of the delivery cycle. The same lists are CHECK constraints of
 * migration 20261209120000_delivery_cycle_v2 and are mirrored by the web
 * (lib/deliveryCycle.ts). No courier company, tracking or delivery code.
 */

/** How the team knows the order was delivered («تم التوصيل»). */
export const DELIVERY_CONFIRMATION_SOURCES = [
  'COURIER_CONFIRMED',
  'CUSTOMER_CONFIRMED_BY_PHONE',
  'HANDED_BY_STAFF',
  'COURIER_PROOF',
] as const;
export type DeliveryConfirmationSource =
  (typeof DELIVERY_CONFIRMATION_SOURCES)[number];

/** Why an attempt failed («تعذّر التوصيل»); OTHER needs an explanation. */
export const DELIVERY_FAILURE_REASONS = [
  'CUSTOMER_ABSENT',
  'NO_ANSWER',
  'WRONG_ADDRESS',
  'REFUSED',
  'OTHER',
] as const;
export type DeliveryFailureReason = (typeof DELIVERY_FAILURE_REASONS)[number];
export const FAILURE_OTHER_NOTE_MIN = 10;

/** Why an order waits for its parcel to come back to the branch. */
export type ReturnPendingReason =
  'SECOND_FAILURE' | 'RESCHEDULE_TIMEOUT' | 'NOT_DELIVERED';

/** The owner's decision on an open «لم يصلني» report. */
export const DISPUTE_RESOLUTIONS = [
  'CONFIRM_DELIVERED',
  'REREQUEST_CONFIRMATION',
  'NOT_DELIVERED',
] as const;
export type DisputeResolution = (typeof DISPUTE_RESOLUTIONS)[number];

/** The cancellation reason code an order closed after its parcel came back carries. */
export const DELIVERY_FAILED_CANCEL_CODE = 'DELIVERY_FAILED' as const;

/** Who changed a delivery time, and why. */
export type RescheduleTrigger =
  'DELIVERY_FAILED' | 'SLOT_MISSED' | 'HANDOVER_MISSED';
export type RescheduleRole = 'CUSTOMER' | 'OWNER' | 'BRANCH_EMPLOYEE';

/**
 * The delivery sub-state the screens show (never a new order status):
 *   awaiting_retry  - DELIVERY_FAILED after a first attempt, a new time may be chosen
 *   return_pending  - DELIVERY_FAILED waiting for the parcel to come back
 *   parcel_returned - the parcel is back; an online order waits for the owner
 *   handover_missed - READY but not sent when its window started (store only)
 */
export type DeliveryState =
  | 'awaiting_retry'
  | 'return_pending'
  | 'parcel_returned'
  | 'handover_missed'
  | null;

export function deliveryStateOf(o: {
  status: string;
  fulfilmentMethod: string;
  returnPendingAt: Date | null;
  parcelReturnedAt: Date | null;
  handoverMissedAt: Date | null;
  readyAt: Date | null;
}): DeliveryState {
  if (o.fulfilmentMethod !== 'DELIVERY') return null;
  if (o.status === 'DELIVERY_FAILED') {
    if (o.parcelReturnedAt) return 'parcel_returned';
    if (o.returnPendingAt) return 'return_pending';
    return 'awaiting_retry';
  }
  if (o.status === 'PREPARING' && o.readyAt && o.handoverMissedAt) {
    return 'handover_missed';
  }
  return null;
}
