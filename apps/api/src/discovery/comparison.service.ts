import { PUBLIC_CANONICAL_PRODUCT } from '../matching/public-canonical-product';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  AvailabilityBucket,
  bucketForStock,
} from '../common/availability.util';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { nameOrArabic } from '../common/text/optional-name';
import { PrismaService } from '../prisma/prisma.service';
import {
  computeEffectivePrice,
  isEffectivelyDiscounted,
} from '../offers/pricing/effective-price.util';
import { MIN_REVIEWS_TO_DISPLAY } from '../reviews/rating-aggregate.util';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';
import { STANDALONE_OFFER } from '../matching/shared-identity';

export interface EligibleOffer {
  offerVariantId: string;
  offerId: string;
  /** Phase 5: null = linked to the model only (no confirmed exact
   * colour/size) - shown, but never compared as the same option. */
  canonicalVariantId: string | null;
  structuralAttributes: Prisma.JsonValue | null;
  vendorId: string;
  vendorSlug: string;
  vendorDisplayName: string;
  vendorLogoUrl: string | null;
  vendorCreatedAt: Date;
  price: number;
  isDiscounted?: boolean;
  availability: AvailabilityBucket;
  imageUrl: string | null;
  /// Sprint 24 (FR-COMP-003).
  condition: string;
  /// TB-25.2: the offer variant's taxonomy colour code (null for an
  /// unclassified variant; optional so older callers need not set it).
  colorCode?: string | null;
  /// Sprint 24 (FR-COMP-006, BR-004/NFR-STALE-002): the proxy for
  /// "when was this price last confirmed" - the latest PriceHistory
  /// row's own changedAt for this variant, or (if the price has never
  /// changed since the listing was created) the variant's own
  /// createdAt. There is no separate "reconfirmed without changing"
  /// action anywhere in this schema - this is the most honest
  /// available signal, not a new default invented for this sprint.
  priceLastConfirmedAt: Date;
}

export interface ComparisonCard {
  /** Phase 5: 'offer' = a standalone offer's own card (no shared
   * product; canonicalProductId then carries the OFFER id internally and
   * the DTO answers canonical_product_id: null). */
  kind?: 'product' | 'offer';
  offerId?: string;
  canonicalProductId: string;
  canonicalNameAr: string;
  canonicalNameEn: string;
  lowestPrice: number;
  lowestPriceAvailability: AvailabilityBucket;
  imageUrl: string | null;
  brandName: string | null;
  categoryName: string | null;
  /** TB-25.2: the catalogue category's English name (additive). */
  categoryNameEn: string | null;
  storeCount: number;
  discountedStoreCount: number;
  hasDiscount: boolean;
  rating: number | null;
  ratingCount: number;
  colors: string[];
  /** TB-25.2: the eligible offers' distinct taxonomy colour codes (additive). */
  colorCodes: string[];
  sizes: string[];
  cheapestOffer: {
    vendorId: string;
    vendorSlug: string;
    offerId: string;
    offerVariantId: string;
  };
  storeLogos: {
    vendorId: string;
    vendorSlug: string;
    displayName: string;
    logoUrl: string | null;
    offerId: string;
    offerVariantId: string;
    price: number;
    isDiscounted: boolean;
  }[];
}

const MAX_CARD_LOGOS = 5;

/** PRIMARY media first, else the earliest additional one, else null. */
export function primaryMediaUrl(
  media: { url: string; kind: string }[],
): string | null {
  const primary = media.find((m) => m.kind === 'PRIMARY');
  return (primary ?? media[0])?.url ?? null;
}

/**
 * Sprint 13: colour/size option values shown on cards, read from the
 * canonical variants' own structural attributes (never invented - a
 * product whose variants carry neither key simply shows none).
 */
function distinctAttributeValues(
  offers: { structuralAttributes: Prisma.JsonValue }[],
  keys: string[],
): string[] {
  const values = new Set<string>();
  for (const offer of offers) {
    const attrs = offer.structuralAttributes;
    if (attrs === null || typeof attrs !== 'object' || Array.isArray(attrs)) {
      continue;
    }
    for (const key of keys) {
      const value = (attrs as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim() !== '') {
        values.add(value.trim());
      }
    }
  }
  return Array.from(values);
}

/**
 * Sprint 13: the one definition of "an eligible offer's vendor" used by
 * every public listing (discovery, search, following feed). A product is
 * listed only if at least one CONFIRMED, ACTIVE offer belongs to a
 * published, ACTIVE store that also satisfies `vendorFilter`. Sprint 27:
 * `offerFilter` narrows the SAME confirmed offer variant further (the
 * taxonomy filters of /discovery/all) - never a second, looser offer.
 */
export function eligibleProductWhere(
  vendorFilter: Prisma.VendorWhereInput = {},
  offerFilter: Prisma.OfferVariantWhereInput = {},
): Prisma.CanonicalProductWhereInput {
  // Phase 5: the offer's MODEL link (VendorOffer.canonicalProductId) is
  // what puts it on a product - exact variant links are optional.
  return {
    ...PUBLIC_CANONICAL_PRODUCT,
    vendorOffers: {
      some: {
        AND: [
          {
            ...PUBLIC_OFFER,
            vendor: {
              AND: [
                { storefrontPublished: true, status: 'ACTIVE' },
                vendorFilter,
              ],
            },
          },
          { variants: { some: offerFilter } },
        ],
      },
    },
  };
}

/**
 * Sprint 8 (RB-COMP-001, PDR-015/016/017): the single source of truth
 * for "what counts as a real, buyable offer" across every public
 * surface that needs it (discovery cards, the standalone comparison
 * card, the full comparison page) - kept in one service so the
 * definition can never drift between them.
 *
 * ELIGIBLE = (Phase 5) a variant of an offer whose CONFIRMED model link
 * (VendorOffer.canonicalProductId - never a proposal) is this PUBLISHED
 * canonical product, whose parent VendorOffer is ACTIVE
 * and whose vendor has a published, ACTIVE storefront (the same
 * predicate StorefrontPublicController already uses as the single
 * source of truth for store-level availability - reused here, not
 * duplicated as a second competing definition). Eligibility does NOT
 * depend on stock: a sold-out eligible offer still appears in the full
 * comparison list (PDR-016's "every eligible store offer"), it is only
 * excluded from the *lowest available price* figure (see buildCard()).
 */
@Injectable()
export class ComparisonService {
  private readonly logger = new Logger(ComparisonService.name);
  private ratingSchemaWarningLogged = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  /**
   * `vendorFilter` narrows WHICH stores' offers count (default: every
   * published, ACTIVE store). Only the Following feed passes one - so a
   * followed-store card is built from followed stores' offers alone;
   * discovery and comparison never pass it and stay global.
   */
  async findEligibleOffers(
    canonicalProductId: string,
    vendorFilter: Prisma.VendorWhereInput = {},
  ): Promise<EligibleOffer[]> {
    return this.eligibleOffersWhere(
      // Phase 5: every variant of an offer LINKED to this model; the
      // exact variant link (canonicalVariantId) is optional.
      {
        ...PUBLIC_OFFER,
        canonicalProductId,
        canonicalProduct: PUBLIC_CANONICAL_PRODUCT,
      },
      vendorFilter,
    );
  }

  /** The eligible rows of the offers matching `offerWhere` (the store
   * rules are added here, the same for shared and standalone cards). */
  private async eligibleOffersWhere(
    offerWhere: Prisma.VendorOfferWhereInput,
    vendorFilter: Prisma.VendorWhereInput = {},
  ): Promise<EligibleOffer[]> {
    const variants = await this.prisma.offerVariant.findMany({
      where: {
        vendorOffer: offerWhere,
        vendor: {
          AND: [{ storefrontPublished: true, status: 'ACTIVE' }, vendorFilter],
        },
      },
      include: {
        vendor: {
          select: {
            id: true,
            slug: true,
            displayName: true,
            legalName: true,
            logoUrl: true,
            createdAt: true,
          },
        },
        canonicalVariant: { select: { id: true, structuralAttributes: true } },
        media: {
          select: { url: true, kind: true },
          orderBy: { createdAt: 'asc' },
        },
        priceHistory: {
          select: { changedAt: true },
          orderBy: { changedAt: 'desc' },
          take: 1,
        },
      },
    });

    // PD-2: availability from the shared read side - sellable branches
    // only (approved, not archived, not closed), live holds subtracted,
    // 0 for a vendor that can't sell right now.
    const available = await this.fulfilment.availableByVariant(
      variants.map((v) => ({ id: v.id, vendorId: v.vendor.id })),
    );

    return variants.map((v) => {
      const totalStock = available.get(v.id)?.total ?? 0;
      return {
        offerVariantId: v.id,
        offerId: v.vendorOfferId,
        canonicalVariantId: v.canonicalVariantId,
        structuralAttributes: v.canonicalVariant?.structuralAttributes ?? null,
        vendorId: v.vendor.id,
        vendorSlug: v.vendor.slug,
        vendorDisplayName: v.vendor.displayName ?? v.vendor.legalName,
        vendorLogoUrl: v.vendor.logoUrl,
        vendorCreatedAt: v.vendor.createdAt,
        // Sprint 17 (blocker 1): shared, read-only computation.
        price: computeEffectivePrice(v),
        isDiscounted: isEffectivelyDiscounted(v),
        availability: bucketForStock(totalStock),
        imageUrl: primaryMediaUrl(v.media),
        condition: v.condition,
        colorCode: v.colorCode,
        priceLastConfirmedAt: v.priceHistory[0]?.changedAt ?? v.createdAt,
      };
    });
  }

  /**
   * Deterministic cheapest-first ordering. PDR-015 calls for ties to
   * break by "higher rating, then permitted location proximity." Product
   * review aggregates shown on cards are not per-offer tie-break data,
   * and this query has no permitted location signal, so retain the
   * deterministic fallback: the longer-established store wins, then
   * offerVariantId as a final total-order tiebreak.
   */
  compareOffersByPrice = (a: EligibleOffer, b: EligibleOffer): number => {
    if (a.price !== b.price) return a.price - b.price;
    const createdDiff =
      a.vendorCreatedAt.getTime() - b.vendorCreatedAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    return a.offerVariantId < b.offerVariantId ? -1 : 1;
  };

  /**
   * Builds one canonical-product comparison card, or null if the
   * product has no eligible offer at all (nothing to compare - it must
   * not appear on discovery or be linkable as a card).
   */
  buildCard(
    canonicalProduct: {
      id: string;
      canonicalNameAr: string | null;
      canonicalNameEn: string | null;
      modelName?: string;
      brand?: { name: string } | null;
      category?: { nameAr: string; nameEn?: string | null } | null;
    },
    eligibleOffers: EligibleOffer[],
  ): ComparisonCard | null {
    if (eligibleOffers.length === 0) return null;
    // Guaranteed non-null: CanonicalNamingService sets both the moment
    // the FIRST confirmed match happens (Sprint 7), and eligibility
    // above requires a confirmed match to exist.
    // Phase 5: an admin-made link does not run the naming step, so fall
    // back to the admin-authored model name rather than ever crash.
    const nameAr =
      canonicalProduct.canonicalNameAr ?? canonicalProduct.modelName ?? '';
    // Phase A+: a product named only in Arabic shows its Arabic name.
    const nameEn = nameOrArabic(canonicalProduct.canonicalNameEn, nameAr);

    const cheapestPerVendor = new Map<string, EligibleOffer>();
    for (const offer of eligibleOffers) {
      const current = cheapestPerVendor.get(offer.vendorId);
      if (!current || this.compareOffersByPrice(offer, current) < 0) {
        cheapestPerVendor.set(offer.vendorId, offer);
      }
    }
    const rankedStores = Array.from(cheapestPerVendor.values()).sort(
      this.compareOffersByPrice,
    );
    const logos = rankedStores.slice(0, MAX_CARD_LOGOS);

    // PDR-015: "shows the lowest AVAILABLE ILS price." Prefer offers
    // that are not sold out; if every eligible offer happens to be sold
    // out, fall back to the lowest price among all of them anyway
    // (informational - PDR-015 does not define this edge case
    // explicitly, so this fallback is documented here and called out in
    // the PR rather than left as an unstated guess).
    const availableOffers = eligibleOffers.filter(
      (o) => o.availability !== 'sold_out',
    );
    const pool = availableOffers.length > 0 ? availableOffers : eligibleOffers;
    const cheapest = pool.slice().sort(this.compareOffersByPrice)[0];
    const discountedStoreCount = new Set(
      eligibleOffers
        .filter(
          (offer) => offer.availability !== 'sold_out' && offer.isDiscounted,
        )
        .map((offer) => offer.vendorId),
    ).size;

    return {
      kind: 'product',
      canonicalProductId: canonicalProduct.id,
      canonicalNameAr: nameAr,
      canonicalNameEn: nameEn,
      lowestPrice: cheapest.price,
      lowestPriceAvailability: cheapest.availability,
      imageUrl:
        cheapest.imageUrl ??
        rankedStores.find((o) => o.imageUrl !== null)?.imageUrl ??
        null,
      brandName: canonicalProduct.brand?.name ?? null,
      categoryName: canonicalProduct.category?.nameAr ?? null,
      categoryNameEn: canonicalProduct.category?.nameEn ?? null,
      storeCount: cheapestPerVendor.size,
      discountedStoreCount,
      hasDiscount: discountedStoreCount > 0,
      rating: null,
      ratingCount: 0,
      colors: distinctAttributeValues(eligibleOffers, ['color', 'colour']),
      colorCodes: [
        ...new Set(
          eligibleOffers
            .map((o) => o.colorCode)
            .filter(
              (code): code is string => typeof code === 'string' && code !== '',
            ),
        ),
      ],
      sizes: distinctAttributeValues(eligibleOffers, ['size']),
      cheapestOffer: {
        vendorId: cheapest.vendorId,
        vendorSlug: cheapest.vendorSlug,
        offerId: cheapest.offerId,
        offerVariantId: cheapest.offerVariantId,
      },
      storeLogos: logos.map((o) => ({
        vendorId: o.vendorId,
        vendorSlug: o.vendorSlug,
        displayName: o.vendorDisplayName,
        logoUrl: o.vendorLogoUrl,
        offerId: o.offerId,
        offerVariantId: o.offerVariantId,
        price: o.price,
        isDiscounted: o.isDiscounted === true,
      })),
    };
  }

  /**
   * Phase 5: the cards of STANDALONE offers (no shared product, or one
   * that is not public) - each offer its own card, one store, never a
   * "same product" comparison. Same eligibility, price and availability
   * rules as a product card. Order follows `offerIds`.
   */
  async listOfferCards(offerIds: string[]): Promise<ComparisonCard[]> {
    if (offerIds.length === 0) return [];
    const offers = await this.prisma.vendorOffer.findMany({
      where: {
        AND: [{ id: { in: offerIds } }, PUBLIC_OFFER, STANDALONE_OFFER],
      },
      select: {
        id: true,
        titleAr: true,
        titleEn: true,
        brand: { select: { name: true, isNoBrandSentinel: true } },
        // the offer's own classification - its first category is the
        // card's category line, like a product's
        categories: {
          select: {
            category: {
              select: { nameAr: true, nameEn: true, sortOrder: true },
            },
          },
        },
      },
    });
    const eligible = await this.eligibleOffersWhere({
      AND: [{ id: { in: offers.map((o) => o.id) } }, PUBLIC_OFFER],
    });
    const byOffer = new Map<string, EligibleOffer[]>();
    for (const row of eligible) {
      // A standalone card never claims an exact shared variant.
      const list = byOffer.get(row.offerId) ?? [];
      list.push({
        ...row,
        canonicalVariantId: null,
        structuralAttributes: null,
      });
      byOffer.set(row.offerId, list);
    }
    const byId = new Map(offers.map((o) => [o.id, o]));
    return offerIds.flatMap((id) => {
      const offer = byId.get(id);
      if (!offer) return [];
      const card = this.buildCard(
        {
          id: offer.id,
          canonicalNameAr: offer.titleAr,
          canonicalNameEn: offer.titleEn,
          brand:
            offer.brand && !offer.brand.isNoBrandSentinel ? offer.brand : null,
          category:
            offer.categories
              .map((c) => c.category)
              .sort((a, b) => a.sortOrder - b.sortOrder)
              .map((c) => ({ nameAr: c.nameAr, nameEn: c.nameEn }))[0] ?? null,
        },
        byOffer.get(id) ?? [],
      );
      return card
        ? [{ ...card, kind: 'offer' as const, offerId: offer.id }]
        : [];
    });
  }

  /**
   * Builds the public global cards for a page of canonical products
   * matching `where` (already restricted to eligible products by the
   * caller via eligibleProductWhere()).
   */
  async listCards(
    where: Prisma.CanonicalProductWhereInput,
    page: number,
    pageSize: number,
    vendorFilter: Prisma.VendorWhereInput = {},
  ) {
    const [total, products] = await Promise.all([
      this.prisma.canonicalProduct.count({ where }),
      this.prisma.canonicalProduct.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          brand: { select: { name: true } },
          category: { select: { nameAr: true, nameEn: true } },
        },
      }),
    ]);
    const cards = (
      await Promise.all(
        products.map(async (product) => {
          const eligible = await this.findEligibleOffers(
            product.id,
            vendorFilter,
          );
          return this.buildCard(product, eligible);
        }),
      )
    ).filter((c): c is ComparisonCard => c !== null);
    const productIds = cards.map((card) => card.canonicalProductId);
    const reviewTable = productIds.length
      ? await this.prisma.$queryRaw<{ available: boolean }[]>(Prisma.sql`
          SELECT to_regclass('reviews') IS NOT NULL AS available
        `)
      : [];
    const ratingsAvailable = reviewTable[0]?.available === true;
    if (
      productIds.length > 0 &&
      !ratingsAvailable &&
      !this.ratingSchemaWarningLogged
    ) {
      this.logger.warn(
        'Product ratings are unavailable because the reviews table is missing; apply pending Prisma migrations.',
      );
      this.ratingSchemaWarningLogged = true;
    }
    const ratings = ratingsAvailable
      ? await this.prisma.$queryRaw<
          {
            canonicalProductId: string;
            average: number | null;
            count: number;
          }[]
        >(Prisma.sql`
          SELECT "canonicalProductId",
                 AVG(rating)::float8 AS average,
                 COUNT(*)::int4 AS count
          FROM reviews
          WHERE "canonicalProductId" IN (${Prisma.join(productIds)})
            AND "targetType"::text = 'PRODUCT'
            AND "moderationStatus"::text = 'VISIBLE'
            -- Phase 5 batch 3: the same reviews the product page summary
            -- counts (a review its author deleted is not counted anywhere)
            AND "deletedAt" IS NULL
          GROUP BY "canonicalProductId"
        `)
      : [];
    const ratingsByProductId = new Map(
      ratings.map((summary) => [
        summary.canonicalProductId,
        {
          rating:
            summary.count >= MIN_REVIEWS_TO_DISPLAY && summary.average !== null
              ? Math.round(summary.average * 100) / 100
              : null,
          count: summary.count,
        },
      ]),
    );
    return {
      total,
      cards: cards.map((card) => {
        const summary = ratingsByProductId.get(card.canonicalProductId);
        return {
          ...card,
          rating: summary?.rating ?? null,
          ratingCount: summary?.count ?? 0,
        };
      }),
    };
  }
}
