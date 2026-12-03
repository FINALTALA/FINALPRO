/**
 * Phase 5: a discovery listing mixes shared products and standalone
 * offers. Both share one id space in the sort/cursor code: a product is
 * its canonical product id, a standalone offer is "o:" + its offer id.
 */
const OFFER_UNIT_PREFIX = 'o:';

export function offerUnitId(offerId: string): string {
  return `${OFFER_UNIT_PREFIX}${offerId}`;
}

export function isOfferUnit(id: string): boolean {
  return id.startsWith(OFFER_UNIT_PREFIX);
}

export function offerIdOfUnit(id: string): string {
  return id.slice(OFFER_UNIT_PREFIX.length);
}
