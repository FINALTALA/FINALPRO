import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, ProductAudience } from '../../generated/prisma/client';
import { SalesRankReadService } from '../sales-rank/sales-rank-read.service';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { PrismaService } from '../prisma/prisma.service';
import { ComparisonCard, ComparisonService } from './comparison.service';
import { comparisonCardDto } from './dto/comparison-card.dto';
import {
  isOfferKey,
  StoreOfferCardsService,
} from './store-offer-cards.service';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';

export type BrowseSort =
  | 'newest'
  | 'price-asc'
  | 'price-desc'
  | 'discounts'
  // PD-5.3: qualified bestsellers first (only while the flag is on).
  | 'bestseller';
export type BrowseFilter = 'trend' | 'discounts';

export const BROWSE_SORTS: BrowseSort[] = [
  'newest',
  'price-asc',
  'price-desc',
  'discounts',
  'bestseller',
];
export const BROWSE_FILTERS: BrowseFilter[] = ['trend', 'discounts'];

export interface BrowseParams {
  /** Every filter applied (eligibility, segment, q, taxonomy). */
  where: Prisma.CanonicalProductWhereInput;
  /** «توحيد بطاقات المنتجات»: the same filters for the stores' products
   *  NOT linked to a canonical product (one store's card each). */
  offerWhere?: Prisma.VendorOfferWhereInput;
  /**
   * The same filters WITHOUT the category one, plus the confirmed
   * offer-variant condition those other filters put on one offer - what
   * the category counts are computed against (a facet never narrows
   * itself). Absent when no counts were requested.
   */
  facets?: {
    whereWithoutCategory: Prisma.CanonicalProductWhereInput;
    offerWhereWithoutCategory: Prisma.OfferVariantWhereInput;
    /** The unlinked products' where without the category filter. */
    unlinkedWithoutCategory?: Prisma.VendorOfferWhereInput;
    /** Only these codes are counted (the page's audience categories). */
    categoryCodes: string[];
  };
  /** Identifies the whole query, so a cursor is never reused across it. */
  queryKey: string;
  pageSize: number;
  sort: BrowseSort;
  filter: BrowseFilter | null;
  minPrice: number | null;
  maxPrice: number | null;
  availableOnly: boolean;
  cursor: string | null;
  /** PD-5.3: the listing's scope for Bestseller marks (its audiences and,
   * when filtered, categories). */
  bestsellerScope: { audiences: ProductAudience[]; categories: string[] };
}

/** Per-product facts the listing sorts and filters on, computed in one
 * aggregate query with exactly the card's own rules (see factsFor()). */
export interface ProductFacts {
  id: string;
  /** When the product's newest eligible store offer was added. */
  addedAt: number;
  /** The card's lowest_price: cheapest in-stock offer, else cheapest. */
  sortPrice: number;
  storeCount: number;
  discountedStoreCount: number;
  /** «صحة بطاقة المنتج v1»: the card's own «خصم» rule - the offer the card
   *  prices (cheapest in stock, same tie-break as ComparisonService) is
   *  itself discounted. The home «العروض» tab lists exactly these. */
  lowestDiscounted: boolean;
  /** Eligible offers with live stock (branch stock minus live holds). */
  availableOfferCount: number;
}

export type SortKey = (number | string)[];

export interface CursorPayload {
  /** The query the cursor belongs to - a cursor is never applied to a
   * different filter set, so pages can't mix result sets. */
  q: string;
  k: SortKey;
}

/**
 * Cursor-paginated browsing for the women/men/kids listings
 * (/discovery/all with sort/filter/price/availability/cursor/facets).
 * Which products match is decided by the caller's `where` - the same
 * eligibleProductWhere() predicate, with the product-taxonomy filters on
 * one confirmed offer variant - and cards come from
 * ComparisonService.listCards() unchanged. This service adds price,
 * availability and tab filtering, the order, the cursor and the
 * taxonomy category counts.
 *
 * The cursor is the last item's full sort key (ending in its id), so the
 * order is total and a page boundary never repeats or skips a product.
 */
@Injectable()
export class DiscoveryBrowseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly comparison: ComparisonService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly salesRank: SalesRankReadService,
    private readonly offerCards: StoreOfferCardsService,
  ) {}

  /** Canonical facts + the unlinked products' facts, one list. */
  private async allFacts(
    where: Prisma.CanonicalProductWhereInput,
    offerWhere: Prisma.VendorOfferWhereInput | undefined,
  ): Promise<ProductFacts[]> {
    const [canonical, offers] = await Promise.all([
      this.ids(where).then((ids) => this.factsFor(ids)),
      offerWhere
        ? this.offerCards.keys(offerWhere).then((k) => this.offerCards.facts(k))
        : Promise.resolve([]),
    ]);
    return [...canonical, ...offers];
  }

  /**
   * The cards of a page of listing keys, in that order: canonical cards
   * (with their Bestseller mark) and unlinked store cards.
   */
  async cardsFor(
    pageIds: string[],
    marks: Map<string, { mark: unknown }> = new Map(),
    /** Only these stores' offers build the canonical cards (the following feed). */
    vendorFilter: Prisma.VendorWhereInput = {},
  ) {
    const canonicalIds = pageIds.filter((id) => !isOfferKey(id));
    const offerKeys = pageIds.filter(isOfferKey);
    const [cards, offerCards] = await Promise.all([
      canonicalIds.length
        ? this.comparison
            .listCards(
              { id: { in: canonicalIds } },
              1,
              canonicalIds.length,
              vendorFilter,
            )
            .then((r) => r.cards)
        : Promise.resolve([] as ComparisonCard[]),
      this.offerCards.cards(offerKeys),
    ]);
    const byId = new Map(cards.map((card) => [card.canonicalProductId, card]));
    return pageIds
      .map((id) => {
        if (isOfferKey(id)) return offerCards.get(id) ?? null;
        const card = byId.get(id);
        return card
          ? {
              ...comparisonCardDto(card),
              // PD-5.3: the scope of a Bestseller mark, or null - nothing else.
              bestseller: marks.get(id)?.mark ?? null,
            }
          : null;
      })
      .filter((card) => card !== null);
  }

  /**
   * The classic page/page_size listing (newest first) WITH the unlinked
   * products - null when there are none, so the caller keeps its exact
   * canonical-only path.
   */
  async classicPage(
    where: Prisma.CanonicalProductWhereInput,
    offerWhere: Prisma.VendorOfferWhereInput,
    page: number,
    pageSize: number,
    /** The following feed: only these stores' offers build the canonical cards and facts. */
    scope?: { vendorFilter: Prisma.VendorWhereInput; vendorIds: string[] },
  ) {
    const offerKeys = await this.offerCards.keys(offerWhere);
    if (offerKeys.length === 0) return null;
    const facts = [
      ...(await this.factsFor(await this.ids(where), scope?.vendorIds)),
      ...(await this.offerCards.facts(offerKeys)),
    ];
    const ordered = facts
      .map((f) => ({ f, key: sortKey(f, 'newest', null) }))
      .sort((a, b) => compareKeys(a.key, b.key));
    const pageIds = ordered
      .slice((page - 1) * pageSize, page * pageSize)
      .map((row) => row.f.id);
    return {
      page,
      page_size: pageSize,
      total: facts.length,
      items: await this.cardsFor(pageIds, new Map(), scope?.vendorFilter),
    };
  }

  async browse(params: BrowseParams) {
    // PD-5.3: the Bestseller mark and sort exist only while the flag is on.
    const bestsellerEnabled = await this.salesRank.enabled();
    if (params.sort === 'bestseller')
      await this.salesRank.assertSortAvailable();
    const after = params.cursor
      ? decodeCursor(params.cursor, params.queryKey)
      : null;

    // The facet base set: every filter except the category one - the
    // canonical products and the unlinked store products together.
    const baseFacts = this.applyFactFilters(
      await this.allFacts(
        params.facets?.whereWithoutCategory ?? params.where,
        params.offerWhere
          ? (params.facets?.unlinkedWithoutCategory ?? params.offerWhere)
          : undefined,
      ),
      params,
    );

    let matching = baseFacts;
    if (params.facets) {
      const inCategory = new Set([
        ...(await this.ids(params.where)),
        ...(params.offerWhere
          ? await this.offerCards.keys(params.offerWhere)
          : []),
      ]);
      matching = baseFacts.filter((f) => inCategory.has(f.id));
    }

    // «الأكثر مبيعاً»: qualified products first, in their best qualified
    // position; the rest keep the newest order. The cursor only ever
    // carries the visible order (an ordinal), never a rank.
    const ordinal = new Map<string, number>();
    if (params.sort === 'bestseller') {
      const marks = await this.salesRank.canonicalOrder(
        matching.filter((f) => !isOfferKey(f.id)).map((f) => f.id),
        params.bestsellerScope,
      );
      matching
        .filter((f) => marks.has(f.id))
        .sort(
          (a, b) =>
            marks.get(a.id)!.position - marks.get(b.id)!.position ||
            b.addedAt - a.addedAt ||
            compareKeys([a.id], [b.id]),
        )
        .forEach((f, i) => ordinal.set(f.id, i + 1));
    }
    const keyOf = (f: ProductFacts) =>
      sortKey(f, params.sort, params.filter, ordinal);
    const ordered = matching
      .map((f) => ({ f, key: keyOf(f) }))
      .sort((a, b) => compareKeys(a.key, b.key));
    const start = after
      ? ordered.findIndex((row) => compareKeys(row.key, after) > 0)
      : 0;
    const remaining = start === -1 ? [] : ordered.slice(start);
    const page = remaining.slice(0, params.pageSize);
    const hasMore = remaining.length > page.length;

    const pageIds = page.map((row) => row.f.id);
    const marks = bestsellerEnabled
      ? await this.salesRank.canonicalOrder(
          pageIds.filter((id) => !isOfferKey(id)),
          params.bestsellerScope,
        )
      : new Map<string, { mark: unknown }>();
    const items = await this.cardsFor(pageIds, marks);

    const last = page[page.length - 1];
    return {
      page_size: params.pageSize,
      total: matching.length,
      bestseller_enabled: bestsellerEnabled,
      items,
      next_cursor:
        hasMore && last
          ? encodeCursor({ q: params.queryKey, k: last.key })
          : null,
      ...(params.facets
        ? {
            category_counts: await this.categoryCounts(
              baseFacts.map((f) => f.id),
              params.facets,
            ),
            all_count: baseFacts.length,
          }
        : {}),
    };
  }

  /** The ids of the products matching `where`. */
  async ids(where: Prisma.CanonicalProductWhereInput) {
    const rows = await this.prisma.canonicalProduct.findMany({
      where,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  private applyFactFilters(facts: ProductFacts[], params: BrowseParams) {
    return facts.filter(
      (f) =>
        (params.minPrice === null || f.sortPrice >= params.minPrice) &&
        (params.maxPrice === null || f.sortPrice <= params.maxPrice) &&
        (!params.availableOnly || f.availableOfferCount > 0) &&
        (params.filter !== 'discounts' || f.lowestDiscounted) &&
        (params.filter !== 'trend' || f.storeCount > 1),
    );
  }

  /**
   * Products per taxonomy category among `productIds`: a product counts
   * under a category when one of its confirmed, eligible offer variants
   * satisfies the other filters AND that variant's offer is classified
   * in the category - the same one-offer rule the listing filter uses.
   */
  async categoryCounts(
    productIds: string[],
    facets: NonNullable<BrowseParams['facets']>,
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = Object.fromEntries(
      facets.categoryCodes.map((code) => [code, 0]),
    );
    // «توحيد بطاقات المنتجات»: an unlinked store product counts under its own categories.
    const offerCounts = await this.offerCards.categoryCounts(
      productIds.filter(isOfferKey),
      facets.categoryCodes,
    );
    for (const [code, n] of offerCounts) counts[code] = (counts[code] ?? 0) + n;
    productIds = productIds.filter((id) => !isOfferKey(id));
    if (productIds.length === 0) return counts;
    const rows = await this.prisma.offerVariant.findMany({
      where: {
        AND: [
          {
            canonicalVariant: { canonicalProductId: { in: productIds } },
            vendorOffer: {
              ...PUBLIC_OFFER,
              categories: {
                some: { categoryCode: { in: facets.categoryCodes } },
              },
            },
            vendor: { storefrontPublished: true, status: 'ACTIVE' },
          },
          facets.offerWhereWithoutCategory,
        ],
      },
      select: {
        canonicalVariant: { select: { canonicalProductId: true } },
        vendorOffer: {
          select: { categories: { select: { categoryCode: true } } },
        },
      },
    });
    const productsByCode = new Map<string, Set<string>>();
    for (const row of rows) {
      const productId = row.canonicalVariant?.canonicalProductId;
      if (!productId) continue;
      for (const { categoryCode } of row.vendorOffer.categories) {
        if (!(categoryCode in counts)) continue;
        const set = productsByCode.get(categoryCode) ?? new Set<string>();
        set.add(productId);
        productsByCode.set(categoryCode, set);
      }
    }
    for (const [code, set] of productsByCode) counts[code] += set.size;
    return counts;
  }

  /**
   * The candidates' eligible offers, one row per offer variant: the price
   * is computeEffectivePrice() in SQL (active scheduled discount, else
   * manual sale price, else base price - rounded to 2 dp half-up, which
   * Postgres round(numeric) matches for positive values). PD-2: what is
   * "available" comes from FulfilmentEligibilityService - sellable
   * branches only, live holds subtracted, 0 for a vendor that can't sell
   * now - the same figure every card and checkout use.
   */
  async factsFor(
    ids: string[],
    /** Only these stores' offers count (the following feed); all eligible stores when absent. */
    vendorIds?: string[],
  ): Promise<ProductFacts[]> {
    if (ids.length === 0) return [];
    const now = new Date();
    const rows = await this.prisma.$queryRaw<
      {
        variant_id: string;
        product_id: string;
        vendor_id: string;
        offer_created_at: Date;
        vendor_created_at: Date;
        base_price: number;
        price: number;
        record_price: number | null;
        record_reference: number | null;
        record_verified: boolean | null;
      }[]
    >(Prisma.sql`
      SELECT ov.id AS variant_id,
             cpv."canonicalProductId" AS product_id,
             ov."vendorId" AS vendor_id,
             vo."createdAt" AS offer_created_at,
             v."createdAt" AS vendor_created_at,
             ov."basePrice"::float8 AS base_price,
             (CASE
               WHEN ov."discountPercent" IS NOT NULL
                AND ov."discountStartAt" IS NOT NULL
                AND ov."discountEndAt" IS NOT NULL
                AND ${now} >= ov."discountStartAt"
                AND ${now} < ov."discountEndAt"
                 THEN round(ov."basePrice" * (1 - ov."discountPercent" / 100), 2)
               WHEN ov."salePrice" IS NOT NULL THEN round(ov."salePrice", 2)
               ELSE round(ov."basePrice", 2)
             END)::float8 AS price,
             pr."effectivePrice"::float8 AS record_price,
             pr."referencePrice"::float8 AS record_reference,
             pr."discountVerified" AS record_verified
      FROM offer_variants ov
      JOIN canonical_product_variants cpv ON cpv.id = ov."canonicalVariantId"
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      JOIN vendors v ON v.id = ov."vendorId"
      -- «قواعد الخصم الصادق»: the version's latest price record (honest-price.util.ts)
      LEFT JOIN LATERAL (
        SELECT r."effectivePrice", r."referencePrice", r."discountVerified"
        FROM variant_price_records r
        WHERE r."offerVariantId" = ov.id
        ORDER BY r."effectiveFrom" DESC
        LIMIT 1
      ) pr ON true
      WHERE cpv."canonicalProductId" = ANY(${ids}::text[])
        AND vo.status = 'ACTIVE'
        -- VIA phase 2C: never an offer under a platform hold (PUBLIC_OFFER)
        AND NOT EXISTS (SELECT 1 FROM offer_platform_holds h
                         WHERE h."vendorOfferId" = vo.id AND h."releasedAt" IS NULL)
        AND v."storefrontPublished" = true
        AND v.status = 'ACTIVE'
        AND (${vendorIds === undefined} OR ov."vendorId" = ANY(${vendorIds ?? []}::text[]))
    `);
    const available = await this.fulfilment.availableByVariant(
      rows.map((r) => ({ id: r.variant_id, vendorId: r.vendor_id })),
    );

    // isHonestlyDiscounted() on these rows: below the base price AND the
    // latest record is that same reduced state, verified (30 days at the
    // regular price before it). Both sides are numeric(10,2) -> float8.
    const honest = (o: (typeof rows)[number]) =>
      o.price < o.base_price &&
      o.record_verified === true &&
      o.record_price === o.price &&
      o.record_reference === o.base_price;
    const byProduct = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byProduct.get(r.product_id) ?? [];
      list.push(r);
      byProduct.set(r.product_id, list);
    }
    return [...byProduct].map(([id, offers]) => {
      const inStock = offers.filter(
        (o) => (available.get(o.variant_id)?.total ?? 0) > 0,
      );
      const prices = (inStock.length ? inStock : offers).map((o) => o.price);
      // the offer the card shows: cheapest in stock, then the longer-
      // established store, then the variant id (ComparisonService order)
      const shown = inStock
        .slice()
        .sort(
          (a, b) =>
            a.price - b.price ||
            a.vendor_created_at.getTime() - b.vendor_created_at.getTime() ||
            (a.variant_id < b.variant_id ? -1 : 1),
        )[0];
      return {
        id,
        addedAt: Math.max(...offers.map((o) => o.offer_created_at.getTime())),
        // The card's lowest_price: cheapest in-stock offer, else cheapest.
        sortPrice: Math.min(...prices),
        storeCount: new Set(offers.map((o) => o.vendor_id)).size,
        discountedStoreCount: new Set(
          inStock.filter(honest).map((o) => o.vendor_id),
        ).size,
        lowestDiscounted: shown !== undefined && honest(shown),
        availableOfferCount: inStock.length,
      };
    });
  }
}

/** Ascending-compare sort key; every key ends with the product id, so the
 * order is total. Descending fields are negated. */
function sortKey(
  f: ProductFacts,
  sort: BrowseSort,
  filter: BrowseFilter | null,
  bestsellerOrdinal: Map<string, number> = new Map(),
): SortKey {
  const newest: SortKey = [-f.addedAt];
  const bySort: SortKey =
    sort === 'bestseller'
      ? [bestsellerOrdinal.get(f.id) ?? Number.MAX_SAFE_INTEGER, ...newest]
      : sort === 'price-asc'
        ? [f.sortPrice, ...newest]
        : sort === 'price-desc'
          ? [-f.sortPrice, ...newest]
          : sort === 'discounts'
            ? [-f.discountedStoreCount, f.sortPrice, ...newest]
            : newest;
  // "Trend" ranks by store count first and keeps the chosen sort within
  // each tier.
  const primary: SortKey = filter === 'trend' ? [-f.storeCount] : [];
  return [...primary, ...bySort, f.id];
}

export function compareKeys(a: SortKey, b: SortKey): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    // Ids compare descending (plain code-unit order, locale-independent),
    // matching the classic path's id-desc tiebreak.
    return String(x) < String(y) ? 1 : -1;
  }
  return 0;
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string, queryKey: string): SortKey {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as CursorPayload;
    const validKey =
      Array.isArray(parsed.k) &&
      parsed.k.length > 0 &&
      parsed.k.every((v) => typeof v === 'number' || typeof v === 'string');
    if (parsed.q === queryKey && validKey) return parsed.k;
  } catch {
    // fall through
  }
  throw new BadRequestException({
    code: 'INVALID_CURSOR',
    message: 'cursor does not belong to this query',
  });
}
