"use client";

import Link from "next/link";
import { Fragment, useState, type ReactNode } from "react";
import SafeImage from "@/components/SafeImage";
import SizeLabel from "@/components/SizeLabel";
import StoreCircle from "@/components/StoreCircle";
import BestsellerBadge from "@/components/BestsellerBadge";
import type { BestsellerMark } from "@/lib/types";
import { useLang } from "@/lib/useLang";
import { translate } from "@/lib/i18n";
import { availabilityLabel, compareStoresLabel, fmt, moreSizesLabel, storeCountLabel } from "@/lib/shopText";
import { usePrimaryReelPreview } from "@/lib/productVideos";
import { isAgeLabel, sortSizeLabels } from "@/lib/sizeOrder";
import "./productCard.css";

/**
 * «توحيد بطاقات المنتجات»: the ONE product card of every public shopping
 * list - home, discovery, search, the audience pages, collections, the
 * following feed, similar products, one store's page, its home blocks and
 * «نسّقي معه». Only the size changes with the place (the grid around it).
 *
 * What it shows is decided by the caller's data (ProductCard for a
 * canonical / unlinked product card, StoreOfferCard for a store's own card):
 * image, name, price or price range (in stock), availability, colours and
 * sizes in stock, the discount mark of the existing rule, the store or the
 * number of stores, the product rating only when one exists. Several
 * stores: «قارني N متاجر»; one store: the card opens that product page.
 * No cart, no quick add.
 */
export interface UnifiedCardView {
  /** data-product-id: the canonical id, or the store offer's own id. */
  dataId: string;
  name: string;
  imageUrl: string | null;
  /** Where the image and the name lead; null = plain text (a piece not in VIA yet). */
  href: string | null;
  /** «₪X» / «₪X – ₪Y» over the versions in stock; null when sold out. */
  priceText: string | null;
  /** A struck-through old price (one price only - never with a range). */
  oldPriceText?: string | null;
  availability: "available" | "low_stock" | "sold_out";
  /** The discount badge text («خصم» or «-20%»); null = no discount mark. */
  discountLabel: string | null;
  discountTitle?: string;
  colors: { key: string; label: string; hex: string | null }[];
  sizes: string[];
  /** The stores pill: several stores (to the comparison) or the one store. */
  stores?: {
    count: number;
    logos: { vendor_id: string; display_name: string; logo_url: string | null }[];
    href: string;
    label: string;
  } | null;
  /** «قارني N متاجر» - only for 2+ stores. */
  compare?: { href: string; count: number } | null;
  /** The product's own aggregated rating; undefined = the card has none to show. */
  rating?: { value: number | null; count: number };
  bestseller?: BestsellerMark | null;
  /**
   * «فيديوهات المنتج»: the store product whose «الريل الإعلاني الأساسي» the
   * card previews silently on hover (desktop only; none = no preview).
   */
  previewOfferId?: string | null;
}

export default function UnifiedProductCard({
  view,
  favorite,
  overlay,
  unavailableLabel,
  reelAction,
}: {
  view: UnifiedCardView;
  favorite?: { on: boolean; pending: boolean; toggle: () => void } | null;
  overlay?: ReactNode;
  unavailableLabel?: string;
  reelAction?: { label: string; onOpen: () => void };
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const soldOut = view.availability === "sold_out";
  const lowStock = view.availability === "low_stock";
  const sizes = sortSizeLabels(view.sizes);
  // ages are long words: the first two, then how many more - never a cut list
  const ages = sizes.some(isAgeLabel);
  const shownSizes = sizes.slice(0, ages ? 2 : 5);
  const moreSizes = sizes.length - shownSizes.length;
  // a silent preview of the primary reel on hover - desktop, no «reduce motion», only if one exists
  const preview = usePrimaryReelPreview(view.previewOfferId);
  const [hovered, setHovered] = useState(false);
  const open = (className: string, children: ReactNode, label?: string) =>
    view.href ? (
      <Link href={view.href} className={className} aria-label={label}>{children}</Link>
    ) : (
      <span className={className}>{children}</span>
    );

  return (
    <article className={`product-card women-product-card${soldOut ? " is-sold-out" : ""}`} data-card="unified"
      data-testid="product-card" data-product-id={view.dataId}>
      <div className="product-card-media women-product-card-media" onMouseEnter={() => preview && setHovered(true)} onMouseLeave={() => setHovered(false)}>
        {open(
          "women-product-card-image",
          view.imageUrl ? <SafeImage src={view.imageUrl} alt={view.name} loading="lazy" /> : <span className="product-card-noimage">{t("shop.no_image")}</span>,
          view.name,
        )}
        {preview && hovered && (
          <video className="product-card-preview" src={preview.video_url} poster={preview.poster_url ?? undefined} muted autoPlay loop playsInline aria-hidden="true" data-testid="product-card-preview" />
        )}
        {view.bestseller && <BestsellerBadge mark={view.bestseller} />}

        {view.stores && view.stores.count > 0 && (
          <Link href={view.stores.href} className="women-product-card-stores" aria-label={view.stores.label} title={view.stores.label}>
            {view.stores.count > 1 && <span className="women-product-card-store-count" aria-hidden="true">{view.stores.count}+</span>}
            {view.stores.logos.slice(0, 3).map((logo) => (
              <StoreCircle key={logo.vendor_id} name={logo.display_name} logoUrl={logo.logo_url} size={22} />
            ))}
          </Link>
        )}

        <span className="women-product-card-ai" title={t("shop.style_look")} role="img" aria-label={t("shop.style_look")}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m10 1.8 1.65 5.05L16.7 8.5l-5.05 1.65L10 15.2l-1.65-5.05L3.3 8.5l5.05-1.65L10 1.8Z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
            <path d="m16 12.5.8 2.2 2.2.8-2.2.8L16 18.5l-.8-2.2-2.2-.8 2.2-.8.8-2.2Z" fill="currentColor" />
          </svg>
        </span>

        {favorite && (
          <button
            className={`women-product-card-favorite${favorite.on ? " is-favorited" : ""}`}
            type="button"
            aria-label={favorite.on ? t("shop.fav_remove") : t("shop.fav_add")}
            aria-pressed={favorite.on}
            disabled={favorite.pending}
            onClick={favorite.toggle}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20.8 4.7a5.5 5.5 0 0 0-7.8 0L12 5.8l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.4 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z" />
            </svg>
          </button>
        )}

        {soldOut ? (
          <span className="product-card-soldout" data-testid="product-card-soldout">{t("shop.sold_out_card")}</span>
        ) : view.discountLabel && (
          <span className="women-product-card-discount" title={view.discountTitle} data-testid="product-card-discount">
            <bdi dir="ltr">{view.discountLabel}</bdi>
          </span>
        )}

        {view.colors.length > 0 && (
          <div className="women-product-card-swatches" aria-label={t("shop.colors_available")}>
            {view.colors.slice(0, 3).map((color) =>
              color.hex ? (
                <span key={color.key} className="women-product-card-swatch" style={{ backgroundColor: color.hex }} role="img" aria-label={color.label} title={color.label} />
              ) : (
                <span key={color.key} className="women-product-card-swatch-label" title={color.label}>{color.label}</span>
              ),
            )}
            {view.colors.length > 3 && <span className="women-product-card-swatch-more">+{view.colors.length - 3}</span>}
          </div>
        )}
        {overlay}
      </div>

      <div className="product-card-body women-product-card-body">
        {open("product-card-name women-product-card-name", view.name)}
        <div className="women-product-card-price-row">
          {view.priceText ? (
            <span className="product-card-price women-product-card-price" data-testid="product-card-price">
              {view.priceText}
              {view.oldPriceText && <s className="women-product-card-old-price">{view.oldPriceText}</s>}
              {lowStock && <small className="product-card-lowstock">{availabilityLabel(lang, "low_stock")}</small>}
            </span>
          ) : <span />}
          {view.rating && (
            <span
              className="women-product-card-rating"
              aria-label={view.rating.value === null ? t("shop.no_rating") : fmt(t("shop.rating_of"), { r: view.rating.value.toFixed(1) })}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m8 1.3 2.05 4.16 4.6.67-3.32 3.24.78 4.58L8 11.78l-4.11 2.17.78-4.58L1.35 6.13l4.6-.67L8 1.3Z" />
              </svg>
              {view.rating.value === null ? "—" : view.rating.value.toFixed(1)}
              {view.rating.value !== null && view.rating.count ? <span className="women-product-card-rating-count">({view.rating.count})</span> : null}
            </span>
          )}
        </div>
        <div className="women-product-card-actions" data-ages={ages || undefined}>
          {/* Arabic labels (ages) are read from the right, the youngest first; letters and numbers as before */}
          <span
            className="women-product-card-sizes"
            dir={sizes.some((s) => /[\u0600-\u06FF]/.test(s)) ? "rtl" : undefined}
            aria-label={t("shop.sizes_available")}
          >
            {shownSizes.map((s, i) => (
              <Fragment key={s}>{i > 0 && " · "}<SizeLabel label={s} /></Fragment>
            ))}
            {moreSizes > 0 && (ages
              ? <> <bdi>{moreSizesLabel(lang, moreSizes)}</bdi></>
              : <> <bdi dir="ltr">+{moreSizes}</bdi></>)}
          </span>
          {reelAction && (
            <button type="button" className="women-product-card-reel" dir="auto"
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); reelAction.onOpen(); }}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" /></svg>
              <span>{reelAction.label}</span>
            </button>
          )}
          {unavailableLabel ? (
            <span className="women-product-card-unavailable">{unavailableLabel}</span>
          ) : view.compare && view.compare.count > 1 ? (
            <Link href={view.compare.href} className="product-card-compare" data-testid="product-card-compare">
              {compareStoresLabel(lang, view.compare.count)}
            </Link>
          ) : null}
        </div>
      </div>
    </article>
  );
}

/** The stores pill's label: «قارني بين N متاجر» or the one store's name. */
export function storesLabel(lang: "ar" | "en", count: number, oneName: string | null): string {
  return count > 1
    ? fmt(translate(lang, "shop.compare_between"), { stores: storeCountLabel(lang, count) })
    : (oneName ?? storeCountLabel(lang, count));
}
