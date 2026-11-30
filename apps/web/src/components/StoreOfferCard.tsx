"use client";

import Link from "next/link";
import { HeartIcon } from "@/components/Icons";
import SafeImage from "@/components/SafeImage";
import type { Availability } from "@/lib/types";
import { useLang } from "@/lib/useLang";
import { registerTranslations, translate } from "@/lib/i18n";
import { pickText } from "@/lib/localized";
import { availabilityLabel, fmt, priceRangeLabel } from "@/lib/shopText";

registerTranslations({ ar: { "shop.sold_out_badge": "نفد" }, en: { "shop.sold_out_badge": "Sold out" } });

/** The store's own product card fields (store page catalogue, «نسّقي معه»). */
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
}

/**
 * The store-offer card: links to that store's own product page. Shared by
 * the store page and the product page's «نسّقي معه» (PD-5.4), so both
 * show the same card and navigate the same way. The heart shows only
 * where favourites are wired (`onToggleFavorite`).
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
  const title = pickText(lang, offer.title_en, offer.title_ar);
  const soldOut = offer.availability === "sold_out";
  // One price or a range (in-stock variants only). A range never carries a
  // percentage or an old price - they belong to one version only; it shows
  // the plain «خصم» mark when its lowest in-stock price is discounted.
  const isRange = !!offer.max_price && !!offer.min_price && Number.parseFloat(offer.max_price) > Number.parseFloat(offer.min_price);
  const discounted = !soldOut && offer.discount_percent !== null;
  return (
    <div className={`product-card${soldOut ? " is-sold-out" : ""}`}>
      <Link href={`/store/${slug}/products/${offer.id}`} className="store-card-link">
        <div className="product-card-media">
          {offer.image_url ? (
            <SafeImage src={offer.image_url} alt={title} loading="lazy" />
          ) : (
            <span className="product-card-noimage">{t("shop.no_image")}</span>
          )}
          {soldOut ? (
            <span className="store-soldout-badge">{t("shop.sold_out_badge")}</span>
          ) : discounted && (
            isRange ? (
              <span className="store-discount-badge" data-testid="store-card-discount">{t("shop.discount")}</span>
            ) : (
              <span className="store-discount-badge" dir="ltr" data-testid="store-card-discount">-{offer.discount_percent}%</span>
            )
          )}
        </div>
        <div className="product-card-body">
          <div className="product-card-name">{title}</div>
          {offer.min_price && !soldOut && (
            <div className="product-card-price">
              {priceRangeLabel(lang, offer.min_price, offer.max_price)}
              {offer.original_price && !isRange && (
                <s className="store-price-old" aria-label={fmt(t("shop.was"), { price: offer.original_price })}>
                  {priceRangeLabel(lang, offer.original_price)}
                </s>
              )}
            </div>
          )}
          {!soldOut && (
            <span className={`availability-badge availability-${offer.availability}`}>
              {availabilityLabel(lang, offer.availability)}
            </span>
          )}
        </div>
      </Link>
      {reelAction && (
        <button type="button" className="srl-watch" onClick={reelAction.onOpen} data-testid="store-card-reel">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
          {reelAction.label}
        </button>
      )}
      {offer.favorite_variant_id && onToggleFavorite && (
        <button
          type="button"
          className={`store-heart${favorited ? " on" : ""}`}
          disabled={busy}
          aria-pressed={favorited}
          aria-label={favorited ? t("shop.fav_remove") : t("shop.fav_add")}
          onClick={() => onToggleFavorite(offer)}
        >
          <HeartIcon />
        </button>
      )}
    </div>
  );
}

