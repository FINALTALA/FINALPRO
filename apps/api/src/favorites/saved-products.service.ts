import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AvailabilityBucket,
  bucketForStock,
} from '../common/availability.util';
import { nameOrArabic } from '../common/text/optional-name';
import {
  ComparisonService,
  eligibleProductWhere,
  primaryMediaUrl,
} from '../discovery/comparison.service';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { computeEffectivePrice } from '../offers/pricing/effective-price.util';
import {
  isHonestlyDiscounted,
  LATEST_PRICE_RECORD,
} from '../offers/pricing/honest-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';

/** A store product a shopper may see (and so save): ACTIVE, not under a
 *  platform hold (VIA phase 2C), its store published and active. */
const PUBLIC_OFFER = {
  status: 'ACTIVE' as const,
  ...OFFER_NOT_HELD,
  vendor: { storefrontPublished: true, status: 'ACTIVE' as const },
};

/** One saved product as «المحفوظات» shows it - never another shopper's, never a store's view. */
export interface SavedProductDto {
  save_id: string;
  /** STORE_PRODUCT: saved from a store's product page (linked or not).
   *  PRODUCT: an older favourite of a canonical product (kept, shown as saved). */
  kind: 'STORE_PRODUCT' | 'PRODUCT';
  name_ar: string;
  name_en: string;
  image_url: string | null;
  /** In-stock prices only; both null when sold out. */
  min_price: string | null;
  max_price: string | null;
  availability: AvailabilityBucket;
  discounted: boolean;
  /** Where the saved item leads: the store's product page (one store), else the comparison. */
  href: string;
  vendor_name: string | null;
  store_count: number;
  saved_at: string;
}

/**
 * «الحفظ وأحببته» (2026-11-30): «حفظ» of a product, from its product page
 * only. The existing `favorites` rows ARE the saves - nothing is migrated or
 * lost:
 *  - a save from a store's product page = an OFFER row on the product's
 *    first version (one row per product; any older OFFER row on another
 *    version of the same product counts as that product saved too, and an
 *    unsave removes them all). A product NOT linked to a canonical product
 *    can be saved too (the old OFFER rule required a link);
 *  - an older PRODUCT row (a canonical product) stays saved and is shown
 *    with its card's own rule: one store -> its product page, several ->
 *    the comparison.
 * One card per product (owner decision): an older canonical favourite and
 * this shopper's store-product saves of offers linked to the SAME canonical
 * product are ONE card - it leads to the comparison (no store is chosen for
 * her); unsaving it removes every equivalent row of hers (never another
 * shopper's, never automatically - only when she unsaves).
 * A saved item that is no longer public (archived, store unpublished or
 * suspended) is simply not listed (never purged, never revealed) - the
 * Sprint 24 rule. A sold-out one stays, «نفدت الكمية», leading to its page
 * (the restock alert lives there).
 */
@Injectable()
export class SavedProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly comparison: ComparisonService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  /** The public offer, or the same 404 whether it does not exist or cannot be seen. */
  private async requireOffer(offerId: string) {
    const offer = await this.prisma.vendorOffer.findFirst({
      where: { id: offerId, ...PUBLIC_OFFER },
      select: {
        id: true,
        canonicalProductId: true,
        variants: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true },
        },
      },
    });
    if (!offer || offer.variants.length === 0) {
      throw new NotFoundException({
        code: 'SAVE_TARGET_NOT_FOUND',
        message: 'Product not found',
      });
    }
    return offer;
  }

  /** Her rows that save this product: on any of its versions, or (an older
   *  favourite) its canonical product. */
  private equivalentWhere(
    userId: string,
    offer: { variants: { id: string }[]; canonicalProductId: string | null },
  ) {
    return {
      userId,
      OR: [
        {
          targetType: 'OFFER' as const,
          offerVariantId: { in: offer.variants.map((v) => v.id) },
        },
        ...(offer.canonicalProductId
          ? [
              {
                targetType: 'PRODUCT' as const,
                canonicalProductId: offer.canonicalProductId,
              },
            ]
          : []),
      ],
    };
  }

  /** Is this store product saved by her (any equivalent save)? */
  async isOfferSaved(userId: string, offerId: string) {
    const offer = await this.requireOffer(offerId);
    const count = await this.prisma.favorite.count({
      where: this.equivalentWhere(userId, offer),
    });
    return { saved: count > 0 };
  }

  async saveOffer(userId: string, offerId: string) {
    const offer = await this.requireOffer(offerId);
    const ids = offer.variants.map((v) => v.id);
    const already = await this.prisma.favorite.count({
      where: this.equivalentWhere(userId, offer),
    });
    if (already === 0) {
      // Idempotent under concurrency: one row per (user, version) - the same
      // upsert shape the favourites always used.
      await this.prisma.favorite.upsert({
        where: { userId_offerVariantId: { userId, offerVariantId: ids[0] } },
        create: { userId, targetType: 'OFFER', offerVariantId: ids[0] },
        update: {},
      });
    }
    return { saved: true };
  }

  /** Unsave the product: every equivalent row of hers - its versions' rows
   *  and an older favourite of its canonical product (else the page would
   *  still say «محفوظ»). */
  async unsaveOffer(userId: string, offerId: string) {
    const offer = await this.prisma.vendorOffer.findUnique({
      where: { id: offerId },
      select: { canonicalProductId: true },
    });
    await this.prisma.favorite.deleteMany({
      where: {
        userId,
        OR: [
          { targetType: 'OFFER', offerVariant: { vendorOfferId: offerId } },
          ...(offer?.canonicalProductId
            ? [
                {
                  targetType: 'PRODUCT' as const,
                  canonicalProductId: offer.canonicalProductId,
                },
              ]
            : []),
        ],
      },
    });
    return { saved: false };
  }

  /**
   * Remove one saved product by its save id (from «المحفوظات»): a store
   * product -> every row of hers on that product; an older canonical
   * favourite -> that row. Another shopper's id is the same 404.
   */
  async unsave(userId: string, saveId: string) {
    const row = await this.prisma.favorite.findFirst({
      where: { id: saveId, userId, targetType: { in: ['OFFER', 'PRODUCT'] } },
      select: {
        targetType: true,
        offerVariant: { select: { vendorOfferId: true } },
      },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'SAVE_NOT_FOUND',
        message: 'Saved item not found',
      });
    }
    if (row.targetType === 'OFFER' && row.offerVariant) {
      return this.unsaveOffer(userId, row.offerVariant.vendorOfferId);
    }
    // the merged card: the older canonical favourite AND her saves of every
    // store product linked to that canonical product
    const canonicalProductId = (await this.prisma.favorite.findFirst({
      where: { id: saveId, userId },
      select: { canonicalProductId: true },
    }))!.canonicalProductId!;
    await this.prisma.favorite.deleteMany({
      where: {
        userId,
        OR: [
          { targetType: 'PRODUCT', canonicalProductId },
          {
            targetType: 'OFFER',
            offerVariant: { vendorOffer: { canonicalProductId } },
          },
        ],
      },
    });
    return { saved: false };
  }

  /** «المنتجات المحفوظة»: newest first, one entry per product. */
  async list(userId: string): Promise<{ items: SavedProductDto[] }> {
    const rows = await this.prisma.favorite.findMany({
      where: {
        userId,
        OR: [
          { targetType: 'PRODUCT', canonicalProduct: eligibleProductWhere() },
          { targetType: 'OFFER', offerVariant: { vendorOffer: PUBLIC_OFFER } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        targetType: true,
        canonicalProductId: true,
        createdAt: true,
        offerVariant: {
          select: {
            vendorOfferId: true,
            vendorOffer: { select: { canonicalProductId: true } },
          },
        },
      },
    });

    // one card per product: an older canonical favourite absorbs her saves of
    // store products linked to it (the card's date = the newest of them);
    // otherwise one entry per store product (its newest save)
    const canonicalSaved = new Set(
      rows
        .filter((r) => r.targetType === 'PRODUCT')
        .map((r) => r.canonicalProductId!),
    );
    const newestFor = new Map<string, Date>();
    const seenOffers = new Set<string>();
    const entries: (typeof rows)[number][] = [];
    for (const r of rows) {
      if (r.targetType === 'OFFER') {
        const linkedTo = r.offerVariant!.vendorOffer.canonicalProductId;
        if (linkedTo && canonicalSaved.has(linkedTo)) {
          if (!newestFor.has(linkedTo)) newestFor.set(linkedTo, r.createdAt);
          continue;
        }
        const offerId = r.offerVariant!.vendorOfferId;
        if (seenOffers.has(offerId)) continue;
        seenOffers.add(offerId);
      }
      entries.push(r);
    }

    const offerIds = [...seenOffers];
    const offers = offerIds.length
      ? await this.prisma.vendorOffer.findMany({
          where: { id: { in: offerIds } },
          include: {
            vendor: {
              select: {
                id: true,
                slug: true,
                displayName: true,
                legalName: true,
              },
            },
            sharedMedia: {
              orderBy: { sortOrder: 'asc' },
              select: { url: true },
            },
            variants: {
              include: {
                media: { select: { url: true, kind: true } },
                offerColor: { select: { sortOrder: true } },
                priceRecords: LATEST_PRICE_RECORD,
              },
            },
          },
        })
      : [];
    const available = await this.fulfilment.availableByVariant(
      offers.flatMap((o) =>
        o.variants.map((v) => ({ id: v.id, vendorId: o.vendorId })),
      ),
    );
    const now = new Date();
    const offerById = new Map(offers.map((o) => [o.id, o]));

    const items: SavedProductDto[] = [];
    for (const r of entries) {
      if (r.targetType === 'OFFER') {
        const o = offerById.get(r.offerVariant!.vendorOfferId);
        if (!o) continue;
        const priced = o.variants.map((v) => ({
          v,
          price: computeEffectivePrice(v, now),
          available: available.get(v.id)?.total ?? 0,
        }));
        const inStock = priced.filter((x) => x.available > 0);
        const cheapest = inStock.length
          ? inStock.reduce((a, b) => (b.price < a.price ? b : a))
          : null;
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
        items.push({
          save_id: r.id,
          kind: 'STORE_PRODUCT',
          name_ar: o.titleAr,
          name_en: nameOrArabic(o.titleEn, o.titleAr),
          image_url: image,
          min_price: cheapest ? cheapest.price.toFixed(2) : null,
          max_price: inStock.length
            ? Math.max(...inStock.map((x) => x.price)).toFixed(2)
            : null,
          availability: bucketForStock(
            inStock.reduce((n, x) => n + x.available, 0),
          ),
          // «قواعد الخصم الصادق»: only an honest (documented) reduction
          discounted: !!cheapest && isHonestlyDiscounted(cheapest.v, now),
          href: `/store/${o.vendor.slug}/products/${o.id}`,
          vendor_name: o.vendor.displayName ?? o.vendor.legalName,
          store_count: 1,
          saved_at: r.createdAt.toISOString(),
        });
        continue;
      }
      // an older canonical favourite: its card's own facts and destination
      const product = await this.prisma.canonicalProduct.findUnique({
        where: { id: r.canonicalProductId! },
        include: {
          brand: { select: { name: true } },
          category: { select: { nameAr: true, nameEn: true } },
        },
      });
      if (!product) continue;
      const card = this.comparison.buildCard(
        product,
        await this.comparison.findEligibleOffers(product.id),
      );
      if (!card) continue;
      const soldOut = card.highestPrice === null;
      items.push({
        save_id: r.id,
        kind: 'PRODUCT',
        name_ar: card.canonicalNameAr,
        name_en: card.canonicalNameEn,
        image_url: card.imageUrl,
        min_price: soldOut ? null : card.lowestPrice.toFixed(2),
        max_price: soldOut ? null : card.highestPrice!.toFixed(2),
        availability: soldOut ? 'sold_out' : card.lowestPriceAvailability,
        discounted: card.lowestPriceDiscounted,
        // an older canonical favourite (alone or merged with store saves): the
        // comparison - no store is chosen for her
        href: `/compare/${card.canonicalProductId}`,
        vendor_name:
          card.storeCount === 1
            ? (card.storeLogos[0]?.displayName ?? null)
            : null,
        store_count: card.storeCount,
        saved_at: new Date(
          Math.max(
            r.createdAt.getTime(),
            newestFor.get(product.id)?.getTime() ?? 0,
          ),
        ).toISOString(),
      });
    }
    // newest first (a merged card by its newest equivalent save)
    items.sort((a, b) => b.saved_at.localeCompare(a.saved_at));
    return { items };
  }
}
