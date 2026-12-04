/**
 * «إدارة إشعارات المتسوقة» (2026-12-04): the shopper's switchable alerts -
 * nothing else can be switched off. Orders, pickup, returns, payment,
 * account security (password, sign-out, closing) and her own restock
 * requests are always sent: they have no switch, so there is nothing to
 * turn off. A switch is read when the recipients of an event are taken
 * (snapshot), so it changes FUTURE notifications only; old ones stay.
 */
export const SWITCHABLE_ALERT_TYPES = [
  // saved products
  'PRICE_DROP',
  'BACK_IN_STOCK',
  'NEW_OFFER',
  // stores she follows
  'FOLLOWED_NEW_PRODUCT',
  'FOLLOWED_DISCOUNT',
] as const;
export type SwitchableAlertType = (typeof SWITCHABLE_ALERT_TYPES)[number];

export const ALERT_GROUP: Record<SwitchableAlertType, 'saved' | 'followed'> = {
  PRICE_DROP: 'saved',
  BACK_IN_STOCK: 'saved',
  NEW_OFFER: 'saved',
  FOLLOWED_NEW_PRODUCT: 'followed',
  FOLLOWED_DISCOUNT: 'followed',
};
