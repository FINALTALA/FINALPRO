import { Prisma, ReelKind, ReelStatus } from '../../generated/prisma/client';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';

const STORE_AVAILABLE: Prisma.VendorWhereInput = {
  storefrontPublished: true,
  status: 'ACTIVE',
};

/**
 * The one definition of a PUBLIC reel (list, files, views, reactions, saves,
 * reports): PUBLISHED, not deleted, its store available, and (VIA phase 2C:
 * "published" = PUBLIC_OFFER, ACTIVE and not under a platform hold)
 *  - a store reel (kind STORE): at least one of its products published now;
 *  - a product reel (kind PRODUCT): it is its product's «الريل الإعلاني
 *    الأساسي» and that product is published now. Any other product video is
 *    a gallery video only - never a reel.
 */
export function publicReelWhere(
  extra: Prisma.ReelWhereInput = {},
): Prisma.ReelWhereInput {
  return {
    AND: [
      {
        status: ReelStatus.PUBLISHED,
        deletedAt: null,
        vendor: STORE_AVAILABLE,
        OR: [
          {
            kind: ReelKind.STORE,
            products: { some: { vendorOffer: PUBLIC_OFFER } },
          },
          {
            kind: ReelKind.PRODUCT,
            productVideo: {
              is: { isPrimary: true, vendorOffer: PUBLIC_OFFER },
            },
          },
        ],
      },
      extra,
    ],
  };
}

/**
 * A product video shown in its product's gallery (any of them, the primary
 * one too): attached, PUBLISHED (not hidden), not deleted, the product
 * published and its store available. Its file is served to anyone then.
 */
export function galleryVideoWhere(
  extra: Prisma.ReelWhereInput = {},
): Prisma.ReelWhereInput {
  return {
    AND: [
      {
        kind: ReelKind.PRODUCT,
        status: ReelStatus.PUBLISHED,
        deletedAt: null,
        vendor: STORE_AVAILABLE,
        productVideo: { is: { vendorOffer: PUBLIC_OFFER } },
      },
      extra,
    ],
  };
}

/** What to include to know a reel's products, whatever its kind. */
export const REEL_PRODUCTS_INCLUDE = {
  products: {
    orderBy: { sortOrder: 'asc' as const },
    select: { vendorOfferId: true },
  },
  productVideo: { select: { vendorOfferId: true } },
};

/** A reel's products in order: a product reel shows its own product only. */
export function reelProductIds(r: {
  kind: ReelKind;
  products: { vendorOfferId: string }[];
  productVideo: { vendorOfferId: string } | null;
}): string[] {
  if (r.kind === ReelKind.PRODUCT) {
    return r.productVideo ? [r.productVideo.vendorOfferId] : [];
  }
  return r.products.map((p) => p.vendorOfferId);
}

/** The reels showing a product that matches `offer` (either kind). */
export function reelHasProduct(
  offer: Prisma.VendorOfferWhereInput,
): Prisma.ReelWhereInput {
  return {
    OR: [
      { kind: ReelKind.STORE, products: { some: { vendorOffer: offer } } },
      { kind: ReelKind.PRODUCT, productVideo: { is: { vendorOffer: offer } } },
    ],
  };
}
