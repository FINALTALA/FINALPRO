import { Injectable, NotFoundException } from '@nestjs/common';
import { ProductAudience, ProductSeason } from '../../generated/prisma/client';
import {
  compareKeys,
  DiscoveryBrowseService,
  SortKey,
} from '../discovery/discovery-browse.service';
import {
  isOfferKey,
  offerKey,
  StoreOfferCardsService,
} from '../discovery/store-offer-cards.service';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { computeEffectivePrice } from '../offers/pricing/effective-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';

/** At most this many cards. */
export const MAX_RECOMMENDATIONS = 30;
/** At most this many cards of one store, unless too few candidates remain. */
export const MAX_PER_STORE = 3;

/**
 * Price closeness bands (relative distance from the current product's
 * price): within 10%, 25%, 50%, then the rest. Colour and season only
 * order the cards INSIDE a band - they are boosts, never conditions, and
 * never outweigh a closer price.
 */
const PRICE_BANDS = [0.1, 0.25, 0.5];

interface Candidate {
  key: string;
  /** The store the card is priced at (its cheapest in-stock offer here). */
  vendorId: string;
  brandIds: Set<string>;
  colors: Set<string>;
  seasons: Set<ProductSeason>;
}

/**
 * «قد يعجبك أيضًا» on the product page: ALTERNATIVES to the current piece,
 * by public rules alone - no shopper data of any kind (saves, follows,
 * reactions, orders, views), nothing recorded, the same answer for a
 * visitor and a signed-in shopper. Not «نسّقي معه» (the store's own
 * pairings), not personal, not an ad.
 *
 * Candidates: public store products (ACTIVE, classified, of a published
 * ACTIVE store whose subscription is active) of the SAME audience and the
 * SAME category as the current one - no other category, ever - with at
 * least one version sellable now. Never the current product; never the
 * other offers of its canonical product (those belong to the comparison).
 * A linked candidate shows as its canonical (comparison) card, an unlinked
 * one as its one-store card - the listings' own cards and facts.
 *
 * Order: the same real brand first; then the closest price (the card's own
 * public price against the current product's own card price, in bands);
 * inside a band a shared colour and a shared season come first; then the
 * newest. Variety: at most MAX_PER_STORE cards of one store among the
 * MAX_RECOMMENDATIONS, unless too few others remain. Fewer candidates ->
 * fewer cards; nothing to show -> no items.
 */
@Injectable()
export class ProductRecommendationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly browse: DiscoveryBrowseService,
    private readonly offerCards: StoreOfferCardsService,
  ) {}

  async forOffer(slug: string, offerId: string) {
    // The current product: public on the store page (the product page's
    // own rule); anything else is "not found", never a different answer.
    const current = await this.prisma.vendorOffer.findFirst({
      where: {
        id: offerId,
        status: 'ACTIVE',
        // VIA phase 2C: a held product's page is "not found" to the public.
        ...OFFER_NOT_HELD,
        vendor: { slug, storefrontPublished: true, status: 'ACTIVE' },
      },
      select: {
        id: true,
        canonicalProductId: true,
        taxonomyVersion: true,
        season: true,
        brand: { select: { id: true, isNoBrandSentinel: true } },
        canonicalProduct: {
          select: { brand: { select: { id: true, isNoBrandSentinel: true } } },
        },
        audiences: { select: { audience: true } },
        categories: { select: { categoryCode: true } },
        variants: { select: { colorCode: true } },
      },
    });
    if (!current) {
      throw new NotFoundException({
        code: 'OFFER_NOT_FOUND',
        message: 'Offer not found',
      });
    }
    const empty = { items: [] as unknown[] };
    const audiences = current.audiences.map((a) => a.audience);
    const categories = current.categories.map((c) => c.categoryCode);
    // An unclassified product has no audience / category to match.
    if (
      current.taxonomyVersion === null ||
      audiences.length === 0 ||
      categories.length === 0
    ) {
      return empty;
    }
    const brand =
      realBrand(current.brand) ?? realBrand(current.canonicalProduct?.brand);
    const colors = new Set(
      current.variants.map((v) => v.colorCode).filter((c): c is string => !!c),
    );

    const candidates = await this.candidates(
      current.id,
      current.canonicalProductId,
      audiences,
      categories,
    );
    if (candidates.length === 0) return empty;

    // The cards' own public price (the listing facts), and the current
    // product's own card price as the reference.
    const keys = candidates.map((c) => c.key);
    const [canonicalFacts, offerFacts, ownFacts] = await Promise.all([
      this.browse.factsFor(keys.filter((k) => !isOfferKey(k))),
      this.offerCards.facts(keys.filter(isOfferKey)),
      this.offerCards.facts([offerKey(current.id)]),
    ]);
    const facts = new Map(
      [...canonicalFacts, ...offerFacts].map((f) => [f.id, f]),
    );
    const reference = ownFacts[0]?.sortPrice ?? null;

    const ranked = candidates
      .filter((c) => (facts.get(c.key)?.availableOfferCount ?? 0) > 0)
      .map((c) => {
        const f = facts.get(c.key)!;
        const sameBrand = brand !== null && c.brandIds.has(brand);
        const boost =
          ([...c.colors].some((x) => colors.has(x)) ? 1 : 0) +
          (current.season !== null && c.seasons.has(current.season) ? 1 : 0);
        const order: SortKey = [
          sameBrand ? 0 : 1,
          priceBand(f.sortPrice, reference),
          -boost,
          -f.addedAt,
          c.key,
        ];
        return { c, order };
      })
      .sort((a, b) => compareKeys(a.order, b.order))
      .map((x) => x.c);

    const chosen = diversify(ranked, MAX_RECOMMENDATIONS, MAX_PER_STORE);
    return { items: await this.browse.cardsFor(chosen.map((c) => c.key)) };
  }

  /**
   * The public offers of the same audience and category, grouped by their
   * listing key, each keeping only what is sellable now: a linked offer's
   * CONFIRMED versions (the comparison card's own), an unlinked offer's
   * versions - with stock in a sellable branch of a store that can sell
   * (availableByVariant: published, ACTIVE, active subscription).
   */
  private async candidates(
    currentOfferId: string,
    currentCanonicalId: string | null,
    audiences: ProductAudience[],
    categories: string[],
  ): Promise<Candidate[]> {
    const offers = await this.prisma.vendorOffer.findMany({
      where: {
        id: { not: currentOfferId },
        status: 'ACTIVE',
        ...OFFER_NOT_HELD,
        taxonomyVersion: { not: null },
        audiences: { some: { audience: { in: audiences } } },
        categories: { some: { categoryCode: { in: categories } } },
        vendor: { storefrontPublished: true, status: 'ACTIVE' },
        ...(currentCanonicalId
          ? {
              OR: [
                { canonicalProductId: null },
                { canonicalProductId: { not: currentCanonicalId } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        vendorId: true,
        canonicalProductId: true,
        season: true,
        brand: { select: { id: true, isNoBrandSentinel: true } },
        canonicalProduct: {
          select: { brand: { select: { id: true, isNoBrandSentinel: true } } },
        },
        variants: {
          select: {
            id: true,
            colorCode: true,
            canonicalVariantId: true,
            basePrice: true,
            salePrice: true,
            discountPercent: true,
            discountStartAt: true,
            discountEndAt: true,
          },
        },
      },
    });
    const variants = offers.flatMap((o) =>
      o.variants
        .filter((v) => !o.canonicalProductId || v.canonicalVariantId !== null)
        .map((v) => ({ o, v })),
    );
    const available = await this.fulfilment.availableByVariant(
      variants.map(({ o, v }) => ({ id: v.id, vendorId: o.vendorId })),
    );
    const now = new Date();

    const byKey = new Map<
      string,
      Candidate & { pricedAt: number; pricedVariant: string }
    >();
    for (const { o, v } of variants) {
      if ((available.get(v.id)?.total ?? 0) <= 0) continue;
      const key = o.canonicalProductId ?? offerKey(o.id);
      const price = computeEffectivePrice(v, now);
      let c = byKey.get(key);
      if (!c) {
        c = {
          key,
          vendorId: o.vendorId,
          brandIds: new Set(),
          colors: new Set(),
          seasons: new Set(),
          pricedAt: price,
          pricedVariant: v.id,
        };
        byKey.set(key, c);
      } else if (
        price < c.pricedAt ||
        (price === c.pricedAt && v.id < c.pricedVariant)
      ) {
        c.vendorId = o.vendorId;
        c.pricedAt = price;
        c.pricedVariant = v.id;
      }
      for (const b of [
        realBrand(o.brand),
        realBrand(o.canonicalProduct?.brand),
      ]) {
        if (b) c.brandIds.add(b);
      }
      if (v.colorCode) c.colors.add(v.colorCode);
      if (o.season) c.seasons.add(o.season);
    }
    return [...byKey.values()];
  }
}

/** A brand that is a real brand (never the "no brand" sentinel). */
function realBrand(
  b: { id: string; isNoBrandSentinel: boolean } | null | undefined,
): string | null {
  return b && !b.isNoBrandSentinel ? b.id : null;
}

/** 0 = within 10% of the reference price, 1 = 25%, 2 = 50%, 3 = farther. */
export function priceBand(price: number, reference: number | null): number {
  if (reference === null || reference <= 0) return 0;
  const distance = Math.abs(price - reference) / reference;
  const band = PRICE_BANDS.findIndex((limit) => distance <= limit);
  return band === -1 ? PRICE_BANDS.length : band;
}

/**
 * The first `limit` of `ranked` with at most `perStore` of one store; only
 * when too few others remain are the held-back ones added, in their order.
 */
export function diversify<T extends { vendorId: string }>(
  ranked: T[],
  limit: number,
  perStore: number,
): T[] {
  const chosen: T[] = [];
  const held: T[] = [];
  const perVendor = new Map<string, number>();
  for (const item of ranked) {
    if (chosen.length >= limit) break;
    const n = perVendor.get(item.vendorId) ?? 0;
    if (n < perStore) {
      chosen.push(item);
      perVendor.set(item.vendorId, n + 1);
    } else {
      held.push(item);
    }
  }
  for (const item of held) {
    if (chosen.length >= limit) break;
    chosen.push(item);
  }
  return chosen;
}
