/**
 * «التوصيل v2»: when may the SHOPPER choose a new delivery time herself?
 * One rule for her order DTO (`can_reschedule`), the slot list she picks from
 * and the reschedule endpoint itself:
 *   - a PLACED / PREPARING delivery order whose slot started without the
 *     order being prepared (slotMissedAt set - she was told);
 *   - a DELIVERY_FAILED order after its FIRST failed attempt, while it is
 *     not waiting for the parcel to come back to the branch.
 */
export interface RescheduleFacts {
  fulfilmentMethod: string;
  status: string;
  slotMissedAt: Date | null;
  deliveryAttemptCount: number;
  returnPendingAt?: Date | null;
}

export function customerMayReschedule(o: RescheduleFacts): boolean {
  if (o.fulfilmentMethod !== 'DELIVERY') return false;
  if (o.status === 'PLACED' || o.status === 'PREPARING') {
    return o.slotMissedAt !== null;
  }
  if (o.status === 'DELIVERY_FAILED') {
    return o.deliveryAttemptCount < 2 && !o.returnPendingAt;
  }
  return false;
}
