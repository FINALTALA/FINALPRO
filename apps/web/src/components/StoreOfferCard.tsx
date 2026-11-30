"use client";

import type { Availability } from "@/lib/types";
import { useLang } from "@/lib/useLang";
import { translate } from "@/lib/i18n";
import { useTaxonomy } from "@/lib/taxonomy";
import { pickText, sizeName } from "@/lib/localized";
import { fmt, priceRangeLabel } from "@/lib/shopText";
import { cardColors } from "@/components/ProductCard";
import UnifiedProductCard from "@/components/product-card/UnifiedProductCard";

/** The store's own product card fields (store page catalogue, its home blocks, «نسّقي معه»). */
export interface StoreOfferCardDto {
  id: string;
  title_ar: string;
  title_en: string;
  /** «صحة بطاقة المنتج v1»: min / max over the variants IN STOCK (both null when all sold out). */
  min_price: string | null;
  max_price?: string | null;
  availability: Availability;
  image_url: string | null;
  favorite_variant_id: string | null;
  original_price: string | null;
  discount_percent: number | null;
  /** «توحيد بطاقات المنتجات»: the colours / sizes in stock (absent from an older API). */
  color_codes?: string[];
  size_codes?: string[];
}

/**
 * A store's own product card, inside that store (its page, its home blocks,
 * the product page's «نسّقي معه»): «توحيد بطاقات المنتجات» - the same card
 * as every shopping list (UnifiedProductCard), opening this store's own
 * product page. The discount keeps the existing store rule: one price - its
 * percentage and old price; a range - the plain «خصم» mark. The heart shows
 * only where favourites are wired (`onToggleFavorite`).
 */
export default function StoreOfferCard<T extends StoreOfferCardDto>({
  slug,
  offer,
  favorited = false,
  busy = false,
  onToggleFavorite,
  reelAction,
}: {
  slug: string;
  offer: T;
  favorited?: boolean;
  busy?: boolean;
  onToggleFavorite?: (offer: T) => void;
  /** «ريلز المتجر»: only when this product is in a public reel. */
  reelAction?: { label: string; onOpen: () => void };
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy().data;
  const soldOut = offer.availability === "sold_out";
  const isRange = !!offer.max_price && !!offer.min_price && Number.parseFloat(offer.max_price) > Number.parseFloat(offer.min_price);
  const discounted = !soldOut && offer.discount_percent !== null;
  return (
    <UnifiedProductCard
      view={{
        dataId: offer.id,
        name: pickText(lang, offer.title_en, offer.title_ar),
        imageUrl: offer.image_url,
        href: `/store/${slug}/products/${offer.id}`,
        priceText: offer.min_price && !soldOut ? priceRangeLabel(lang, offer.min_price, offer.max_price) : null,
        oldPriceText: offer.original_price && !isRange && !soldOut ? priceRangeLabel(lang, offer.original_price) : null,
        availability: offer.availability,
        discountLabel: discounted ? (isRange ? t("shop.discount") : `-${offer.discount_percent}%`) : null,
        discountTitle: offer.original_price && !isRange ? fmt(t("shop.was"), { price: offer.original_price }) : undefined,
        colors: cardColors({ color_codes: offer.color_codes ?? [], colors: [] }, taxonomy, lang),
        sizes: (offer.size_codes ?? []).map((code) =>
          sizeName(code, taxonomy?.sizes.find((s) => s.code === code)?.label ?? code, lang) ?? code),
      }}
      favorite={offer.favorite_variant_id && onToggleFavorite ? { on: favorited, pending: busy, toggle: () => onToggleFavorite(offer) } : null}
      reelAction={reelAction}
    />
  );
}
