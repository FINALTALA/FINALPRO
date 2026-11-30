"use client";

import type { ReactNode } from "react";
import { ComparisonCardDto } from "@/lib/types";
import { swatchFor } from "@/lib/colors";
import { useLang } from "@/lib/useLang";
import { translate, type Lang } from "@/lib/i18n";
import { useTaxonomy, type TaxonomyDto } from "@/lib/taxonomy";
import { colorName, pickText } from "@/lib/localized";
import { fmt, priceRangeLabel } from "@/lib/shopText";
import UnifiedProductCard, { storesLabel } from "@/components/product-card/UnifiedProductCard";

/** TB-25: a card's colours - by taxonomy code (named in the interface
 * language, with the taxonomy swatch) when the API sends codes, otherwise
 * the catalogue's own colour text as before. */
export function cardColors(
  card: Pick<ComparisonCardDto, "color_codes" | "colors">,
  taxonomy: TaxonomyDto | null,
  lang: Lang,
): { key: string; label: string; hex: string | null }[] {
  if (card.color_codes && card.color_codes.length > 0) {
    return card.color_codes.map((code) => ({
      key: code,
      label: colorName(taxonomy, code, lang) ?? code,
      hex: taxonomy?.colors.find((c) => c.code === code)?.hex ?? null,
    }));
  }
  return card.colors.map((c) => ({ key: c, label: c, hex: swatchFor(c) }));
}

/** A listing card's own key: a canonical product's id, or `offer:<id>` for one store's unlinked product. */
export function cardKey(card: ComparisonCardDto): string {
  return card.card_id ?? card.canonical_product_id ?? `offer:${card.cheapest_offer.offer_id}`;
}

interface ProductCardProps {
  card: ComparisonCardDto;
  /** @deprecated «توحيد بطاقات المنتجات»: every list shows the one card (kept so callers compile). */
  editorial?: boolean;
  /** @deprecated the same - the one card in every list. */
  presentation?: "default" | "women";
  favorited?: boolean;
  favoritePending?: boolean;
  onToggleFavorite?: (card: ComparisonCardDto) => void;
  /**
   * Where opening the card leads. "compare" (default): one store - its
   * product page; several stores - the product's comparison. "offer":
   * straight to the cheapest offer's page (a card inside one store's page).
   */
  navigationMode?: "compare" | "offer";
  /** Link for the image and the name instead of the place navigationMode picks. */
  href?: string;
  /** Extra badges drawn over the image. */
  overlay?: ReactNode;
  /** A piece with no VIA product behind it yet: the card links nowhere and
   *  shows this label where the compare action goes. */
  unavailableLabel?: string;
  /** Optional «شاهديه بالريل» action for a product that has its own reel. */
  reelAction?: { label: string; onOpen: () => void };
}

/**
 * The public product card of every shopping list - a canonical product
 * (one or several stores) or, «توحيد بطاقات المنتجات», one store's product
 * that is not linked to a canonical product (card_kind STORE_OFFER: its own
 * price, photos, colours and sizes, never «قارني», no product rating).
 * Drawn by UnifiedProductCard, the same card as a store page's own cards.
 */
export default function ProductCard({
  card,
  favorited = false,
  favoritePending = false,
  onToggleFavorite,
  navigationMode = "compare",
  href,
  overlay,
  unavailableLabel,
  reelAction,
}: ProductCardProps) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy().data;
  const name = pickText(lang, card.canonical_name_en, card.canonical_name_ar);
  const canonicalId = card.canonical_product_id;
  const storeOffer = card.card_kind === "STORE_OFFER" || !canonicalId;
  const compareHref = canonicalId ? `/compare/${canonicalId}` : null;
  const multiStore = !storeOffer && card.store_count > 1;
  const soldOut = !unavailableLabel && card.lowest_price_availability === "sold_out";
  // the «خصم» mark only when the shown offer itself is discounted, never on a sold-out card
  const discounted = !soldOut && card.lowest_price_discounted === true;
  const offerHref = `/store/${card.cheapest_offer.vendor_slug}/products/${card.cheapest_offer.offer_id}`;
  // one store (or a store's own product) -> its product page; several -> the comparison
  const openHref = unavailableLabel
    ? null
    : (href ?? (navigationMode === "offer" || !multiStore ? offerHref : (compareHref ?? offerHref)));
  const oneStore = card.store_logos[0] ?? null;
  const discountStores = card.discounted_store_count ?? 1;
  return (
    <UnifiedProductCard
      view={{
        dataId: canonicalId ?? card.cheapest_offer.offer_id,
        name,
        imageUrl: card.image_url,
        href: openHref,
        // «₪X» or «₪X – ₪Y» over the IN-STOCK offers; none when sold out
        priceText: card.lowest_price && !soldOut ? priceRangeLabel(lang, card.lowest_price, card.highest_price) : null,
        availability: unavailableLabel ? "available" : card.lowest_price_availability,
        discountLabel: discounted ? t("shop.discount") : null,
        discountTitle: fmt(t("shop.discount_at"), {
          n: discountStores,
          stores: t(discountStores === 1 ? "shop.store_word_one" : "shop.store_word_many"),
        }),
        colors: cardColors(card, taxonomy, lang),
        sizes: card.sizes,
        stores: card.store_count > 0 && !unavailableLabel
          ? {
              count: card.store_count,
              logos: card.store_logos,
              // several stores: to the comparison; one store: its product page
              href: multiStore && compareHref ? compareHref : offerHref,
              label: storesLabel(lang, card.store_count, oneStore?.display_name ?? null),
            }
          : null,
        compare: multiStore && !href && compareHref ? { href: compareHref, count: card.store_count } : null,
        // a canonical product's own aggregated rating; a store's unlinked product has none
        rating: storeOffer ? undefined : { value: typeof card.rating === "number" ? card.rating : null, count: card.rating_count ?? 0 },
        bestseller: card.bestseller ?? null,
      }}
      favorite={onToggleFavorite && canonicalId ? { on: favorited, pending: favoritePending, toggle: () => onToggleFavorite(card) } : null}
      overlay={overlay}
      unavailableLabel={unavailableLabel}
      reelAction={reelAction}
    />
  );
}
