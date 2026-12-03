import { Prisma } from '../../generated/prisma/client';
import { PUBLIC_CANONICAL_PRODUCT } from './public-canonical-product';

/**
 * VIA Phase 5 (simplified identity): the ONE place that decides whether an
 * offer is shown inside a shared product or on its own.
 *
 *  - SHARED: its confirmed model link (VendorOffer.canonicalProductId)
 *    points at a PUBLISHED product. It appears on that product's card and
 *    comparison page; exact colour/size price comparison additionally
 *    needs OfferVariant.canonicalVariantId.
 *  - STANDALONE: no model link, or the linked product is not public
 *    (draft, archived, merged). It appears as its own card - an offer never
 *    disappears because of identity work: rejecting a proposal, unlinking,
 *    or a product leaving the catalogue only moves it back here.
 *
 * Proposals (PENDING / REJECTED) never count: they are not links.
 * Publishing rules (PUBLIC_OFFER, store published and ACTIVE) are applied
 * by each caller exactly as before.
 */
export const SHARED_OFFER_LINK = {
  canonicalProductId: { not: null },
  canonicalProduct: PUBLIC_CANONICAL_PRODUCT,
} satisfies Prisma.VendorOfferWhereInput;

export const STANDALONE_OFFER = {
  OR: [
    { canonicalProductId: null },
    {
      canonicalProduct: {
        status: { not: PUBLIC_CANONICAL_PRODUCT.status },
      },
    },
  ],
} satisfies Prisma.VendorOfferWhereInput;

/** The shared product an offer is shown under, or null (standalone). */
export function sharedProductIdOf(offer: {
  canonicalProductId: string | null;
  canonicalProduct?: { status: string } | null;
}): string | null {
  return offer.canonicalProductId &&
    offer.canonicalProduct?.status === PUBLIC_CANONICAL_PRODUCT.status
    ? offer.canonicalProductId
    : null;
}
