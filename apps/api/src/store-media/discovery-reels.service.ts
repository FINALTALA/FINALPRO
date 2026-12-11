import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  BrowseFilter,
  BROWSE_FILTERS,
} from '../discovery/discovery-browse.service';
import { taxonomyOfferFilter } from '../discovery/discovery-filters';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import {
  isHonestlyDiscounted,
  LATEST_PRICE_RECORD,
} from '../offers/pricing/honest-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { reelMediaUrl } from './reels.service';
import {
  publicReelWhere,
  reelHasProduct,
  reelProductIds,
  REEL_PRODUCTS_INCLUDE,
} from './reels.rules';
import { StoreMediaProducts } from './store-media-products';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';

/** The home panel draws at random from at most this many matching reels. */
export const DISCOVERY_REELS_LIMIT = 100;

export interface DiscoveryReelsQuery {
  audience?: string;
  category?: string;
  filter?: string;
  following: boolean;
  userId: string | null;
}

/**
 * «ريلز المتجر» in the home discovery section (2026-11-26): the PUBLIC reels
 * (publicReelWhere - published, not deleted, store available, >= 1 product
 * published) that match the section's own filters. A reel is returned if and
 * only if one of ITS OWN linked products - published (ACTIVE) in its available
 * store - matches the filter (never the store's departments / segment):
 * - `audience` WOMEN|MEN|KIDS and `category` (e.g. ACCESSORIES, SHOES, BAGS)
 *   = the product taxonomy, the same parsing and filter as /discovery/all
 *   (TaxonomyService.parseFilterCodes + taxonomyOfferFilter, the same 400
 *   UNKNOWN_AUDIENCE / UNKNOWN_CATEGORY for an unknown code);
 * - `filter=discounts` = an honestly discounted product - honest-price.util.ts
 *   (its own store's price - the reel shows that store's product);
 * - `filter=trend` = a product whose canonical product is offered by more
 *   than one published store (discovery's storeCount > 1);
 * - `following` = stores the signed-in shopper follows (none for a visitor).
 * A reel matches when at least one of its published products matches. No
 * order is personal: newest first, the web picks at random; nothing about
 * the viewer is read or kept.
 */
@Injectable()
export class DiscoveryReelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: FeatureFlagsService,
    private readonly taxonomy: TaxonomyService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly products: StoreMediaProducts,
  ) {}

  async list(q: DiscoveryReelsQuery) {
    let filter: BrowseFilter | null = null;
    if (q.filter !== undefined && q.filter !== '') {
      if (!BROWSE_FILTERS.includes(q.filter as BrowseFilter)) {
        throw new BadRequestException({
          code: 'INVALID_FILTER',
          message: `filter must be one of ${BROWSE_FILTERS.join(', ')}`,
        });
      }
      filter = q.filter as BrowseFilter;
    }
    const codes = await this.taxonomy.parseFilterCodes({
      audience: q.audience,
      category: q.category,
    });
    if (!(await this.flags.isEnabled('store_reels_stories_enabled'))) {
      return { items: [] };
    }
    if (q.following && !q.userId) return { items: [] };

    // the product itself (its taxonomy) - no store-level condition
    const variantFilter = await taxonomyOfferFilter(
      this.prisma,
      this.fulfilment,
      codes,
      {},
    );
    const offerMatch: Prisma.VendorOfferWhereInput = {
      status: 'ACTIVE',
      ...OFFER_NOT_HELD,
      vendor: { storefrontPublished: true, status: 'ACTIVE' },
      ...(Object.keys(variantFilter).length
        ? { variants: { some: variantFilter } }
        : {}),
    };

    const reels = await this.prisma.reel.findMany({
      where: {
        AND: [
          publicReelWhere(),
          // a store reel through its products, a product reel through its own product
          reelHasProduct(offerMatch),
          ...(q.following
            ? [{ vendor: { followers: { some: { userId: q.userId! } } } }]
            : []),
        ],
      },
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      take: DISCOVERY_REELS_LIMIT,
      include: {
        ...REEL_PRODUCTS_INCLUDE,
        vendor: {
          select: {
            id: true,
            slug: true,
            displayName: true,
            legalName: true,
            logoUrl: true,
          },
        },
      },
    });
    if (reels.length === 0) return { items: [] };

    const offerIds = [...new Set(reels.flatMap((r) => reelProductIds(r)))];
    const matching = await this.prisma.vendorOffer.findMany({
      where: { AND: [{ id: { in: offerIds } }, offerMatch] },
      select: {
        id: true,
        canonicalProductId: true,
        variants: { include: { priceRecords: LATEST_PRICE_RECORD } },
      },
    });
    let qualifying = matching;
    if (filter === 'discounts') {
      qualifying = matching.filter((o) =>
        o.variants.some((v) => isHonestlyDiscounted(v)),
      );
    } else if (filter === 'trend') {
      const canon = [
        ...new Set(
          matching
            .map((o) => o.canonicalProductId)
            .filter((c): c is string => c !== null),
        ),
      ];
      const rows = canon.length
        ? await this.prisma.vendorOffer.findMany({
            where: {
              canonicalProductId: { in: canon },
              status: 'ACTIVE',
              ...OFFER_NOT_HELD,
              vendor: { storefrontPublished: true, status: 'ACTIVE' },
              variants: { some: { canonicalVariantId: { not: null } } },
            },
            select: { canonicalProductId: true, vendorId: true },
          })
        : [];
      const stores = new Map<string, Set<string>>();
      for (const r of rows) {
        const set = stores.get(r.canonicalProductId!) ?? new Set<string>();
        set.add(r.vendorId);
        stores.set(r.canonicalProductId!, set);
      }
      qualifying = matching.filter(
        (o) =>
          o.canonicalProductId !== null &&
          (stores.get(o.canonicalProductId)?.size ?? 0) > 1,
      );
    }
    const ok = new Set(qualifying.map((o) => o.id));
    const kept = reels.filter((r) =>
      reelProductIds(r).some((id) => ok.has(id)),
    );

    // Every published product of a kept reel, as the store page shows it.
    const canonicalOf = new Map(
      (
        await this.prisma.vendorOffer.findMany({
          where: { id: { in: offerIds } },
          select: { id: true, canonicalProductId: true },
        })
      ).map((o) => [o.id, o.canonicalProductId]),
    );
    const byVendor = new Map<string, string[]>();
    for (const r of kept) {
      const list = byVendor.get(r.vendorId) ?? [];
      list.push(...reelProductIds(r));
      byVendor.set(r.vendorId, list);
    }
    const summaries = new Map<
      string,
      Awaited<ReturnType<StoreMediaProducts['publicSummaries']>>
    >();
    await Promise.all(
      [...byVendor.entries()].map(async ([vendorId, ids]) =>
        summaries.set(
          vendorId,
          await this.products.publicSummaries(vendorId, ids),
        ),
      ),
    );

    return {
      items: kept
        .map((r) => ({
          id: r.id,
          video_url: reelMediaUrl(r, 'video'),
          poster_url: reelMediaUrl(r, 'poster'),
          width: r.widthPx,
          height: r.heightPx,
          duration_ms: r.durationMs,
          published_at: r.publishedAt!.toISOString(),
          store: {
            slug: r.vendor.slug,
            name: r.vendor.displayName ?? r.vendor.legalName,
            logo_url: r.vendor.logoUrl,
          },
          kind: r.kind,
          products: reelProductIds(r)
            .map((offerId) => {
              const s = summaries.get(r.vendorId)?.get(offerId);
              return s
                ? {
                    ...s,
                    canonical_product_id: canonicalOf.get(offerId) ?? null,
                  }
                : null;
            })
            .filter((p) => p !== null),
        }))
        .filter((r) => r.products.length > 0),
    };
  }
}
