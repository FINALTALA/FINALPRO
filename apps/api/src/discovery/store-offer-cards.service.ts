import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  AvailabilityBucket,
  bucketForStock,
} from '../common/availability.util';
import { nameOrArabic } from '../common/text/optional-name';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { normalizeColorName } from '../offers/color-name';
import { computeEffectivePrice } from '../offers/pricing/effective-price.util';
import {
  isHonestlyDiscounted,
  LATEST_PRICE_RECORD,
} from '../offers/pricing/honest-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { primaryMediaUrl } from './comparison.service';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';

/**
 * «توحيد بطاقات المنتجات وإظهار المنتجات غير الموحّدة»: a store's ACTIVE
 * product that is NOT linked to a canonical product is listed on the public
 * shopping lists (home, discovery, search, the audience pages, the following
 * feed) as ONE store's card - next to the canonical cards, never merged with
 * another store's product, never offered for comparison.
 *
 * A linked offer is never listed here: its versions already count in its
 * canonical card (VendorOffer.canonicalProductId is set the moment one of
 * its versions is confirmed), so nothing ever shows twice.
 *
 * Listing keys: a canonical card's key is its product id; a store card's
 * key is `offer:<offerId>` - so the two share one order, one cursor and
 * one set of counts without ever colliding.
 */
export const OFFER_CARD_PREFIX = 'offer:';
export const isOfferKey = (key: string) => key.startsWith(OFFER_CARD_PREFIX);
export const offerKey = (offerId: string) => `${OFFER_CARD_PREFIX}${offerId}`;
export const offerIdOf = (key: string) => key.slice(OFFER_CARD_PREFIX.length);

/** The facts a listing sorts and filters on (DiscoveryBrowseService's ProductFacts). */
export interface OfferFacts {
  id: string;
  addedAt: number;
  sortPrice: number;
  storeCount: number;
  discountedStoreCount: number;
  lowestDiscounted: boolean;
  availableOfferCount: number;
}

@Injectable()
export class StoreOfferCardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly taxonomy: TaxonomyService,
  ) {}

  /**
   * Which unlinked offers a listing may show: ACTIVE (never a draft or an
   * archived one), not linked, of a published ACTIVE store matching
   * `vendorFilter`, with a version meeting `variantFilter` (the taxonomy
   * filters, built for unlinked versions), and - with a search - a title,
   * brand, own colour name or taxonomy category matching it.
   */
  async where(
    vendorFilter: Prisma.VendorWhereInput,
    variantFilter: Prisma.OfferVariantWhereInput,
    q: string | null,
    extra: Prisma.VendorOfferWhereInput = {},
  ): Promise<Prisma.VendorOfferWhereInput> {
    const and: Prisma.VendorOfferWhereInput[] = [
      {
        status: 'ACTIVE',
        // VIA phase 2C: never an offer under a platform hold.
        ...OFFER_NOT_HELD,
        canonicalProductId: null,
        vendor: {
          AND: [{ storefrontPublished: true, status: 'ACTIVE' }, vendorFilter],
        },
        variants: { some: variantFilter },
      },
      extra,
    ];
    if (q) {
      const t = await this.taxonomy.get();
      const needle = q.toLowerCase();
      const categoryCodes = t.categories
        .filter(
          (c) =>
            c.nameAr.toLowerCase().includes(needle) ||
            c.nameEn.toLowerCase().includes(needle),
        )
        .map((c) => c.code);
      and.push({
        OR: [
          { titleAr: { contains: q, mode: 'insensitive' } },
          { titleEn: { contains: q, mode: 'insensitive' } },
          { brand: { name: { contains: q, mode: 'insensitive' } } },
          {
            colors: {
              some: {
                OR: [
                  { nameAr: { contains: q, mode: 'insensitive' } },
                  { nameEn: { contains: q, mode: 'insensitive' } },
                  { nameKey: { contains: normalizeColorName(q) } },
                ],
              },
            },
          },
          ...(categoryCodes.length
            ? [
                {
                  categories: { some: { categoryCode: { in: categoryCodes } } },
                },
              ]
            : []),
        ],
      });
    }
    return { AND: and };
  }

  /**
   * The listing keys (`offer:<id>`) of the offers matching `where` whose
   * store can sell now (published, active, an active subscription).
   */
  async keys(where: Prisma.VendorOfferWhereInput): Promise<string[]> {
    const rows = await this.prisma.vendorOffer.findMany({
      where,
      select: { id: true, vendorId: true },
    });
    const sellable = await this.fulfilment.purchasableVendorIds(
      rows.map((r) => r.vendorId),
    );
    return rows
      .filter((r) => sellable.has(r.vendorId))
      .map((r) => offerKey(r.id));
  }

  private async load(offerIds: string[]) {
    if (offerIds.length === 0) return [];
    const offers = await this.prisma.vendorOffer.findMany({
      where: { id: { in: offerIds } },
      include: {
        brand: { select: { name: true, isNoBrandSentinel: true } },
        categories: { select: { categoryCode: true } },
        vendor: {
          select: {
            id: true,
            slug: true,
            displayName: true,
            legalName: true,
            logoUrl: true,
          },
        },
        sharedMedia: { orderBy: { sortOrder: 'asc' }, select: { url: true } },
        variants: {
          include: {
            media: { select: { url: true, kind: true } },
            offerColor: { select: { sortOrder: true } },
            priceRecords: LATEST_PRICE_RECORD,
          },
        },
      },
    });
    const available = await this.fulfilment.availableByVariant(
      offers.flatMap((o) =>
        o.variants.map((v) => ({ id: v.id, vendorId: o.vendorId })),
      ),
    );
    const now = new Date();
    return offers.map((o) => {
      const variants = o.variants.map((v) => ({
        v,
        price: computeEffectivePrice(v, now),
        // «قواعد الخصم الصادق»: only an honest (documented) reduction
        discounted: isHonestlyDiscounted(v, now),
        available: available.get(v.id)?.total ?? 0,
      }));
      const inStock = variants.filter((x) => x.available > 0);
      // the version the card prices: the cheapest in stock (else the cheapest)
      const cheapest = (list: typeof variants) =>
        list.length
          ? list.reduce((a, b) =>
              b.price < a.price || (b.price === a.price && b.v.id < a.v.id)
                ? b
                : a,
            )
          : null;
      const shown = cheapest(inStock) ?? cheapest(variants);
      return { o, variants, inStock, shown };
    });
  }

  /** The listing facts of these offers (keys `offer:<id>`). */
  async facts(keys: string[]): Promise<OfferFacts[]> {
    const rows = await this.load(keys.map(offerIdOf));
    return rows
      .filter((r) => r.shown !== null)
      .map(({ o, inStock, shown }) => ({
        id: offerKey(o.id),
        addedAt: o.createdAt.getTime(),
        sortPrice: shown!.price,
        storeCount: 1,
        discountedStoreCount: inStock.some((x) => x.discounted) ? 1 : 0,
        lowestDiscounted: inStock.length > 0 && shown!.discounted,
        availableOfferCount: inStock.length,
      }));
  }

  /**
   * The cards of these offers, in the public card's shape (the same fields
   * as a canonical card) - one store, its own price, availability, photos,
   * colours and sizes; no comparison, no aggregated product rating.
   */
  async cards(keys: string[]) {
    const rows = await this.load(keys.map(offerIdOf));
    const t = await this.taxonomy.get();
    const sizeLabel = new Map(t.sizes.map((s) => [s.code, s.label]));
    const sizeOrder = new Map(t.sizes.map((s, i) => [s.code, i]));
    const category = new Map(t.categories.map((c) => [c.code, c]));
    const build = ({ o, inStock, shown }: (typeof rows)[number]) => {
      const availability: AvailabilityBucket = inStock.length
        ? bucketForStock(shown!.available)
        : 'sold_out';
      const highest = inStock.length
        ? Math.max(...inStock.map((x) => x.price))
        : null;
      // the card photo: the seller's first colour's main photo, else any, else a shared one
      const image =
        [...o.variants]
          .sort(
            (a, b) =>
              (a.offerColor?.sortOrder ?? 1000) -
                (b.offerColor?.sortOrder ?? 1000) ||
              a.createdAt.getTime() - b.createdAt.getTime(),
          )
          .map((v) => primaryMediaUrl(v.media))
          .find((u) => u !== null) ??
        o.sharedMedia[0]?.url ??
        null;
      const firstCategory = o.categories
        .map((c) => category.get(c.categoryCode))
        .find((c) => c !== undefined);
      const vendorName = o.vendor.displayName ?? o.vendor.legalName;
      const sizes = [
        ...new Set(
          inStock.map((x) => x.v.sizeCode).filter((s): s is string => !!s),
        ),
      ].sort((a, b) => (sizeOrder.get(a) ?? 999) - (sizeOrder.get(b) ?? 999));
      return {
        card_kind: 'STORE_OFFER' as const,
        card_id: offerKey(o.id),
        canonical_product_id: null,
        canonical_name_ar: o.titleAr,
        canonical_name_en: nameOrArabic(o.titleEn, o.titleAr),
        lowest_price: shown!.price.toFixed(2),
        lowest_price_availability: availability,
        highest_price: highest === null ? null : highest.toFixed(2),
        lowest_price_discounted: inStock.length > 0 && shown!.discounted,
        image_url: image,
        brand_name: o.brand && !o.brand.isNoBrandSentinel ? o.brand.name : null,
        category_name: firstCategory?.nameAr ?? null,
        category_name_en: firstCategory?.nameEn ?? null,
        store_count: 1,
        has_discount: inStock.some((x) => x.discounted),
        discounted_store_count: inStock.some((x) => x.discounted) ? 1 : 0,
        // no aggregated product rating exists for a store's own product
        rating: null,
        rating_count: 0,
        colors: [],
        color_codes: [
          ...new Set(
            inStock.map((x) => x.v.colorCode).filter((c): c is string => !!c),
          ),
        ],
        sizes: sizes.map((code) => sizeLabel.get(code) ?? code),
        cheapest_offer: {
          vendor_id: o.vendor.id,
          vendor_slug: o.vendor.slug,
          offer_id: o.id,
          offer_variant_id: shown!.v.id,
        },
        store_logos: [
          {
            vendor_id: o.vendor.id,
            vendor_slug: o.vendor.slug,
            display_name: vendorName,
            logo_url: o.vendor.logoUrl,
            offer_id: o.id,
            offer_variant_id: shown!.v.id,
            price: shown!.price.toFixed(2),
            is_discounted: shown!.discounted,
          },
        ],
        bestseller: null,
      };
    };
    const byKey = new Map<string, ReturnType<typeof build>>();
    for (const row of rows) {
      if (row.shown !== null) byKey.set(offerKey(row.o.id), build(row));
    }
    return byKey;
  }

  /**
   * Per taxonomy category code: how many of these offers are classified in
   * it (an offer's category is its own - one offer, one store).
   */
  async categoryCounts(
    keys: string[],
    codes: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (keys.length === 0) return counts;
    const rows = await this.prisma.vendorOfferCategory.findMany({
      where: {
        vendorOfferId: { in: keys.map(offerIdOf) },
        categoryCode: { in: codes },
      },
      select: { categoryCode: true },
    });
    for (const r of rows) {
      counts.set(r.categoryCode, (counts.get(r.categoryCode) ?? 0) + 1);
    }
    return counts;
  }
}
