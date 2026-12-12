import { CanonicalProductStatus, Prisma } from '../../generated/prisma/client';

export const PUBLIC_CANONICAL_PRODUCT = {
  status: CanonicalProductStatus.PUBLISHED,
};

/**
 * The store product page's canonical rule: the product is unlinked, or its
 * canonical product is public - and so is the one of every version of it.
 */
export const OFFER_OF_PUBLIC_CANONICALS: Prisma.VendorOfferWhereInput = {
  OR: [
    { canonicalProductId: null },
    { canonicalProduct: PUBLIC_CANONICAL_PRODUCT },
  ],
  variants: {
    none: {
      canonicalVariant: {
        canonicalProduct: { NOT: PUBLIC_CANONICAL_PRODUCT },
      },
    },
  },
};
