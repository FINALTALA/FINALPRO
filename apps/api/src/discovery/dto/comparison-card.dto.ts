import { ComparisonCard } from '../comparison.service';

// Shared response shape for the standalone comparison-card endpoint and
// every card embedded in the discovery listing - one place so the two
// can never drift apart in field naming.
export function comparisonCardDto(card: ComparisonCard) {
  const standalone = card.kind === 'offer';
  return {
    // Phase 5: 'product' = a shared product (compare between stores);
    // 'offer' = one store's standalone offer - never shown as "the same
    // product", no comparison link (canonical_product_id is null).
    kind: standalone ? ('offer' as const) : ('product' as const),
    canonical_product_id: standalone ? null : card.canonicalProductId,
    offer_id: standalone ? (card.offerId ?? null) : null,
    canonical_name_ar: card.canonicalNameAr,
    canonical_name_en: card.canonicalNameEn,
    lowest_price: card.lowestPrice.toFixed(2),
    lowest_price_availability: card.lowestPriceAvailability,
    image_url: card.imageUrl,
    brand_name: card.brandName,
    category_name: card.categoryName,
    // TB-25.2 (additive): the category's English name and the colour codes,
    // so the web can show both in the interface language.
    category_name_en: card.categoryNameEn,
    store_count: card.storeCount,
    has_discount: card.hasDiscount,
    discounted_store_count: card.discountedStoreCount,
    rating: card.rating,
    rating_count: card.ratingCount,
    colors: card.colors,
    color_codes: card.colorCodes,
    sizes: card.sizes,
    cheapest_offer: {
      vendor_id: card.cheapestOffer.vendorId,
      vendor_slug: card.cheapestOffer.vendorSlug,
      offer_id: card.cheapestOffer.offerId,
      offer_variant_id: card.cheapestOffer.offerVariantId,
    },
    store_logos: card.storeLogos.map((logo) => ({
      vendor_id: logo.vendorId,
      vendor_slug: logo.vendorSlug,
      display_name: logo.displayName,
      logo_url: logo.logoUrl,
      offer_id: logo.offerId,
      offer_variant_id: logo.offerVariantId,
      price: logo.price.toFixed(2),
      is_discounted: logo.isDiscounted,
    })),
  };
}
