import {
  computeEffectivePrice,
  isEffectivelyDiscounted,
  PriceConfig,
  toDecimal,
} from './effective-price.util';

/**
 * «قواعد الخصم الصادق» (2026-12-03): the ONE read-side rule for showing a
 * reduction to shoppers - a crossed-out price, a percentage, the «خصم» mark,
 * a place in a «تخفيضات» / discounts list. A pure function (no Prisma): the
 * caller loads the version's latest price record with LATEST_PRICE_RECORD.
 *
 * A reduction is shown only when ALL of these hold:
 *  - the live price (effective-price.util.ts) is below the base price;
 *  - the version's latest record IS that live state (same price, same
 *    reference = the base price) - a record still missing (a scheduled
 *    discount that started seconds ago, before the sweep wrote it) fails
 *    closed: the shopper sees the current price only, never a guess;
 *  - that record is `discountVerified`: when the reduction started, the
 *    reference price had been this same version's recorded regular price
 *    for 30 continuous days (offers/pricing/price-records.ts).
 * Otherwise the shopper sees the current price alone - the price itself is
 * NEVER changed by this rule (cart and checkout keep computeEffectivePrice).
 */

export const LATEST_PRICE_RECORD = {
  orderBy: { effectiveFrom: 'desc' as const },
  take: 1,
  select: {
    effectivePrice: true,
    referencePrice: true,
    discountVerified: true,
  },
};

export interface LatestPriceRecord {
  effectivePrice: unknown;
  referencePrice: unknown;
  discountVerified: boolean;
}

export type HonestPriceInput = PriceConfig & {
  priceRecords: LatestPriceRecord[];
};

export function isHonestlyDiscounted(
  v: HonestPriceInput,
  now: Date = new Date(),
): boolean {
  if (!isEffectivelyDiscounted(v, now)) return false;
  const r = v.priceRecords[0];
  if (!r || !r.discountVerified || r.referencePrice == null) return false;
  return (
    toDecimal(r.effectivePrice).equals(computeEffectivePrice(v, now)) &&
    toDecimal(r.referencePrice).equals(toDecimal(v.basePrice))
  );
}

/**
 * What a shopper is shown for one version: the price she pays and, only for
 * an honest reduction, the regular price it was reduced from.
 */
export function shopperPrice(
  v: HonestPriceInput,
  now: Date = new Date(),
): { price: number; original: number | null; discounted: boolean } {
  const price = computeEffectivePrice(v, now);
  const discounted = isHonestlyDiscounted(v, now);
  return {
    price,
    original: discounted ? toDecimal(v.basePrice).toNumber() : null,
    discounted,
  };
}
