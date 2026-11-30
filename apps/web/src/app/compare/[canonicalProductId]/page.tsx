"use client";

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import BackToOrigin from "@/components/BackToOrigin";
import SafeImage from "@/components/SafeImage";
import ProductReviews from "@/components/ProductReviews";
import { ClipboardIcon, HeartIcon, StarIcon, StoreManageIcon } from "@/components/Icons";
import { EmptyState, ErrorBanner, SkeletonGrid } from "@/components/States";
import { apiFetch, ApiError } from "@/lib/api";
import { Availability } from "@/lib/types";
import { useProductFavorites } from "@/lib/useProductFavorites";
import { useSessionToken } from "@/lib/useSession";
import { EarliestSlot, formatSlotDay, slotHours } from "@/lib/deliveryPromise";
import { registerTranslations, translate, type Lang } from "@/lib/i18n";
import { useLang } from "@/lib/useLang";
import { useTaxonomy } from "@/lib/taxonomy";
import { colorName, pickText, sizeName } from "@/lib/localized";
import { colorDisplayName, swatchBackground } from "@/lib/colorName";
import { availabilityLabel, fmt, priceRangeLabel } from "@/lib/shopText";
import "@/lib/pdpText";
import "@/lib/listText";
import "./compare.css";

// «تجربة المقارنة بين المتاجر للمتسوقة»: the comparison's own words (zone
// names are zone.* from lib/pdpText; store, branch and colour names are data).
registerTranslations({
  ar: {
    "cmp.ret.REFUND_ONLY": "استرجاع",
    "cmp.ret.EXCHANGE_ONLY": "استبدال",
    "cmp.ret.BOTH": "استرجاع واستبدال",
    "cmp.ret.available": "متاح",
    "cmp.err.load": "تعذّر تحميل صفحة المقارنة",
    "cmp.no_offers": "لا توجد عروض مؤهلة لهذا المنتج حالياً",
    "cmp.back_to_discovery": "العودة للاكتشاف",
    "cmp.actions": "إجراءات المقارنة",
    "cmp.added_to_set": "أُضيف إلى مجموعة مقارنة جديدة",
    "cmp.add_to_set": "إضافة لمجموعة مقارنة جديدة",
    "cmp.my_sets": "مجموعاتي المحفوظة",
    "cmp.available_at": "متوفر لدى {stores}",
    "cmp.available_none": "غير متوفر الآن لدى أي متجر",
    "cmp.sold_out_at": "نفد لدى {stores}",
    "cmp.closed_at": "لا يستقبل طلبات حالياً: {stores}",
    "cmp.n_store_one": "متجر واحد",
    "cmp.n_store_two": "متجرين",
    "cmp.n_store_few": "{n} متاجر",
    "cmp.n_store_many": "{n} متجراً",
    "cmp.stores_filter": "اختاري متجراً",
    "cmp.all_stores": "كل المتاجر",
    "cmp.sold_out_short": "نفد",
    "cmp.filter_count": "الفلتر ({n})",
    "cmp.your_zone": "منطقتك: {zone}",
    "cmp.your_zone_default": "منطقتك: {zone} (عنوانك الافتراضي)",
    "cmp.no_zone": "لم تحددي منطقة التوصيل - اختاريها من الفلتر لمعرفة من يوصل إليكِ",
    "cmp.delivers_to_me": "يوصل لمنطقتي",
    "cmp.reach.DELIVERS": "يوصل لمنطقتك",
    "cmp.reach.PICKUP_ONLY": "استلام من فرع فقط",
    "cmp.reach.NOT_IN_ZONE": "لا يوصل لمنطقتك",
    "cmp.reach.no_delivery": "لا توصيل حالياً",
    "cmp.delivers_to": "يوصل إلى: {zones}",
    "cmp.free": "مجاني",
    "cmp.fee": "{fee} ₪",
    "cmp.zone_fee": "{zone} ({fee})",
    "cmp.earliest": "أقرب موعد: {day}، ",
    "cmp.estimate": "(تقديري)",
    "cmp.no_slots": "لا مواعيد توصيل خلال الأيام القادمة",
    "cmp.pickup_from": "استلام من: {branches}",
    "cmp.returns": "الإرجاع: {mode}{days}",
    "cmp.no_returns": "لا إرجاع لدى هذا المتجر",
    "cmp.within_days": " خلال {n} يومًا",
    "cmp.return_fee": "رسوم الإرجاع: {fee} ₪",
    "cmp.exchange_fee": "رسوم التبديل: {fee} ₪",
    "cmp.warranty": "الضمان: {w}",
    "cmp.store_rating": "تقييم المتجر",
    "cmp.store_rating_value": "{v} ({n})",
    "cmp.store_rating_few": "تقييمات قليلة ({n})",
    "cmp.store_rating_none": "لا تقييمات بعد",
    "cmp.product_rating": "تقييم المنتج",
    "cmp.verified": "متجر موثّق",
    "cmp.cheapest": "الأرخص",
    "cmp.stale": "بيانات السعر قديمة",
    "cmp.condition": "الحالة: {c}",
    "cmp.view_product": "عرض المنتج",
    "cmp.sold_out_store": "نفدت الكمية لدى هذا المتجر",
    "cmp.sold_out_choice": "نفد الاختيار المحدد لدى هذا المتجر",
    "cmp.closed_store": "المتجر لا يستقبل طلبات حالياً",
    "cmp.alert_hint": "يمكنك طلب تنبيه عند توفّر النسخة من صفحة المنتج في هذا المتجر.",
    "cmp.unavailable_section": "غير متوفر الآن",
    "cmp.no_match": "لا يوجد متجر يطابق هذه الفلاتر الآن.",
    "cmp.not_in_results": "المتجر المختار لا يطابق الفلاتر الحالية.",
    "cmp.clear_filters": "مسح الفلاتر",
    "cmp.colors": "الألوان المتاحة",
    "cmp.sizes": "المقاسات المتاحة",
    "cmp.in_n_stores": "لدى {stores}",
    "cmp.store_images": "صور المتاجر",
    "cmp.store_images_note": "كل صورة منسوبة لمتجرها.",
    "cmp.photo_from": "الصورة من {store}",
    "cmp.open_store_details": "تفاصيل {store}",
    "cmp.store_lacks_color": "هذا المتجر لا يوفر اللون المختار ({color}). اختاري لوناً آخر من ألوانه.",
    "cmp.image_of": "صورة من {store}",
    "cmp.color": "اللون",
    "cmp.size": "المقاس",
    "cmp.pick_color": "اختاري اللون",
    "cmp.pick_size": "اختاري المقاس",
    "cmp.store_details": "تفاصيل {store}",
    "cmp.store_page": "صفحة متجر {store}",
    "cmp.price_of_choice": "سعر اختيارك",
    "cmp.prev_image": "الصورة السابقة",
    "cmp.next_image": "الصورة التالية",
    "cmp.back_all": "كل المتاجر",
    "cmp.close_filter": "إغلاق الفلتر",
    "cmp.filter_stores": "فلترة المتاجر التي تبيع هذا المنتج",
    "cmp.compare_stores": "قارني بين المتاجر",
    "cmp.price": "السعر",
    "cmp.price_range": "من {min} ₪ — حتى {max} ₪",
    "cmp.price_min": "أقل سعر",
    "cmp.price_max": "أعلى سعر",
    "cmp.zone": "منطقة التوصيل",
    "cmp.my_default_address": "عنواني الافتراضي ({zone})",
    "cmp.no_zone_option": "بدون منطقة",
    "cmp.fulfilment": "طريقة الاستلام",
    "cmp.ful.ALL": "الكل",
    "cmp.ful.DELIVERY": "توصيل",
    "cmp.ful.PICKUP": "استلام من المحل",
    "cmp.store_and_offer": "المتجر والعرض",
    "cmp.discounted_only": "عروض مخفّضة فقط",
    "cmp.free_delivery_only": "توصيل مجاني فقط",
    "cmp.verified_only": "متجر موثّق فقط",
    "cmp.returns_only": "يدعم الإرجاع",
    "cmp.clear_all": "مسح الكل",
    "cmp.show_results": "عرض النتائج",
    "cmp.list_sep": "، ",
  },
  en: {
    "cmp.ret.REFUND_ONLY": "Returns",
    "cmp.ret.EXCHANGE_ONLY": "Exchanges",
    "cmp.ret.BOTH": "Returns and exchanges",
    "cmp.ret.available": "Available",
    "cmp.err.load": "Couldn't load the comparison page",
    "cmp.no_offers": "No eligible offers for this product right now",
    "cmp.back_to_discovery": "Back to discovery",
    "cmp.actions": "Comparison actions",
    "cmp.added_to_set": "Added to a new comparison set",
    "cmp.add_to_set": "Add to a new comparison set",
    "cmp.my_sets": "My saved sets",
    "cmp.available_at": "Available at {stores}",
    "cmp.available_none": "Not available at any store right now",
    "cmp.sold_out_at": "Sold out at {stores}",
    "cmp.closed_at": "Not taking orders now: {stores}",
    "cmp.n_store_one": "1 store",
    "cmp.n_store_two": "2 stores",
    "cmp.n_store_few": "{n} stores",
    "cmp.n_store_many": "{n} stores",
    "cmp.stores_filter": "Choose a store",
    "cmp.all_stores": "All stores",
    "cmp.sold_out_short": "Sold out",
    "cmp.filter_count": "Filter ({n})",
    "cmp.your_zone": "Your area: {zone}",
    "cmp.your_zone_default": "Your area: {zone} (your default address)",
    "cmp.no_zone": "No delivery area chosen - pick one in the filter to see who delivers to you",
    "cmp.delivers_to_me": "Delivers to my area",
    "cmp.reach.DELIVERS": "Delivers to your area",
    "cmp.reach.PICKUP_ONLY": "Pickup from a branch only",
    "cmp.reach.NOT_IN_ZONE": "Doesn't deliver to your area",
    "cmp.reach.no_delivery": "No delivery right now",
    "cmp.delivers_to": "Delivers to: {zones}",
    "cmp.free": "free",
    "cmp.fee": "₪{fee}",
    "cmp.zone_fee": "{zone} ({fee})",
    "cmp.earliest": "Earliest: {day}, ",
    "cmp.estimate": "(estimate)",
    "cmp.no_slots": "No delivery times in the coming days",
    "cmp.pickup_from": "Pickup from: {branches}",
    "cmp.returns": "Returns: {mode}{days}",
    "cmp.no_returns": "This store doesn't accept returns",
    "cmp.within_days": " within {n} days",
    "cmp.return_fee": "Return fee: ₪{fee}",
    "cmp.exchange_fee": "Exchange fee: ₪{fee}",
    "cmp.warranty": "Warranty: {w}",
    "cmp.store_rating": "Store rating",
    "cmp.store_rating_value": "{v} ({n})",
    "cmp.store_rating_few": "Few ratings ({n})",
    "cmp.store_rating_none": "No ratings yet",
    "cmp.product_rating": "Product rating",
    "cmp.verified": "Verified store",
    "cmp.cheapest": "Cheapest",
    "cmp.stale": "Price data is out of date",
    "cmp.condition": "Condition: {c}",
    "cmp.view_product": "View the product",
    "cmp.sold_out_store": "Sold out at this store",
    "cmp.sold_out_choice": "Your choice is sold out at this store",
    "cmp.closed_store": "This store isn't taking orders right now",
    "cmp.alert_hint": "You can ask to be notified when the version is back, on the product page in this store.",
    "cmp.unavailable_section": "Not available now",
    "cmp.no_match": "No store matches these filters right now.",
    "cmp.not_in_results": "The chosen store doesn't match the current filters.",
    "cmp.clear_filters": "Clear filters",
    "cmp.colors": "Available colours",
    "cmp.sizes": "Available sizes",
    "cmp.in_n_stores": "at {stores}",
    "cmp.store_images": "Store photos",
    "cmp.store_images_note": "Each photo is credited to its own store.",
    "cmp.photo_from": "Photo from {store}",
    "cmp.open_store_details": "{store} details",
    "cmp.store_lacks_color": "This store doesn't offer the chosen colour ({color}). Pick another of its colours.",
    "cmp.image_of": "Photo from {store}",
    "cmp.color": "Colour",
    "cmp.size": "Size",
    "cmp.pick_color": "Choose the colour",
    "cmp.pick_size": "Choose the size",
    "cmp.store_details": "{store} details",
    "cmp.store_page": "{store} store page",
    "cmp.price_of_choice": "Your choice's price",
    "cmp.prev_image": "Previous photo",
    "cmp.next_image": "Next photo",
    "cmp.back_all": "All stores",
    "cmp.close_filter": "Close filter",
    "cmp.filter_stores": "Filter the stores selling this product",
    "cmp.compare_stores": "Compare stores",
    "cmp.price": "Price",
    "cmp.price_range": "From ₪{min} — up to ₪{max}",
    "cmp.price_min": "Minimum price",
    "cmp.price_max": "Maximum price",
    "cmp.zone": "Delivery area",
    "cmp.my_default_address": "My default address ({zone})",
    "cmp.no_zone_option": "No area",
    "cmp.fulfilment": "How you receive it",
    "cmp.ful.ALL": "All",
    "cmp.ful.DELIVERY": "Delivery",
    "cmp.ful.PICKUP": "Pickup from the shop",
    "cmp.store_and_offer": "Store and offer",
    "cmp.discounted_only": "Discounted offers only",
    "cmp.free_delivery_only": "Free delivery only",
    "cmp.verified_only": "Verified stores only",
    "cmp.returns_only": "Accepts returns",
    "cmp.clear_all": "Clear all",
    "cmp.show_results": "Show results",
    "cmp.list_sep": ", ",
  },
});

type Zone = "WEST_BANK" | "JERUSALEM" | "INSIDE";
type Fulfilment = "ALL" | "DELIVERY" | "PICKUP";
type Reach = "DELIVERS" | "PICKUP_ONLY" | "NOT_IN_ZONE" | "NO_ZONE";

interface RatingDto { average: number | null; count: number }
interface ReturnsDto { mode: string; window_days: number | null; return_fee_ils: number | null; exchange_fee_ils: number | null }
interface ChoiceDto { color_id: string | null; size_code: string | null }

interface StoreBase {
  vendor_id: string;
  vendor_slug: string;
  display_name: string;
  logo_url: string | null;
  is_verified: boolean;
  store_rating: RatingDto;
  returns: ReturnsDto | null;
  delivery_zones: { region: Zone; fee: number }[];
  offer_id: string;
  image_url: string | null;
  reach: Reach;
  open_with: ChoiceDto | null;
}

interface StoreVariantDto {
  id: string;
  offer_id: string;
  color_id: string | null;
  color_code: string | null;
  color_name_ar: string | null;
  color_name_en: string | null;
  color_hex: string | null;
  color_swatch_url: string | null;
  size_code: string | null;
  size_label: string | null;
  price: string;
  availability: Availability;
  matches: boolean;
}

interface StoreImageDto { url: string; alt_ar: string | null; alt_en: string | null; color_id: string | null; offer_id: string }
/** One gallery photo, always with the store it comes from. */
interface GalleryItem { img: StoreImageDto; store: AvailableStoreDto }

interface AvailableStoreDto extends StoreBase {
  state: "available";
  offer_variant_id: string;
  price_min: string;
  price_max: string;
  original_price: string | null;
  is_discounted: boolean;
  availability: Availability;
  images: StoreImageDto[];
  delivery: {
    zone: Zone | null;
    fee: number | null;
    status: string;
    earliest_slot: EarliestSlot | null;
  };
  pickup: { available: boolean; branches: string[] };
  colors: string[];
  sizes: string[];
  variants: StoreVariantDto[];
  condition: string;
  warranty_period: string | null;
  warranty_type: string | null;
  is_price_stale: boolean;
  is_cheapest: boolean;
}

interface UnavailableStoreDto extends StoreBase {
  state: "sold_out" | "not_purchasable";
}

type StoreDto = AvailableStoreDto | UnavailableStoreDto;

interface StoreComparisonDto {
  canonical_product_id: string;
  canonical_name_ar: string;
  canonical_name_en: string;
  available_store_count: number;
  sold_out_store_count: number;
  not_purchasable_store_count: number;
  total_store_count: number;
  lowest_price: string | null;
  highest_price: string | null;
  applied: {
    zone: Zone | null;
    zone_source: "REQUEST" | "DEFAULT_ADDRESS" | "NONE";
    default_zone: Zone | null;
  };
  filter_options: {
    colors: { code: string; label: string; hex: string | null; store_count: number }[];
    sizes: { code: string; label: string; store_count: number }[];
    price: { min: number; max: number } | null;
    zones: Zone[];
    has_discount: boolean;
    has_free_delivery: boolean;
    has_verified: boolean;
    has_returns: boolean;
    has_pickup: boolean;
  };
  stores: AvailableStoreDto[];
  unavailable_stores: UnavailableStoreDto[];
}

/** The comparison's filters. `zone` undefined = the server's default (the
 * signed-in customer's default address - information only); "ALL" = none. */
interface Filters {
  colors: string[];
  sizes: string[];
  minPrice: number | null;
  maxPrice: number | null;
  zone: Zone | "ALL" | undefined;
  fulfilment: Fulfilment;
  deliversToMe: boolean;
  discountedOnly: boolean;
  freeDeliveryOnly: boolean;
  verifiedOnly: boolean;
  returnsOnly: boolean;
}

const NO_FILTERS: Filters = {
  colors: [],
  sizes: [],
  minPrice: null,
  maxPrice: null,
  zone: undefined,
  fulfilment: "ALL",
  deliversToMe: false,
  discountedOnly: false,
  freeDeliveryOnly: false,
  verifiedOnly: false,
  returnsOnly: false,
};

function queryFor(f: Filters): string {
  const p = new URLSearchParams();
  if (f.colors.length) p.set("color", f.colors.join(","));
  if (f.sizes.length) p.set("size", f.sizes.join(","));
  if (f.minPrice !== null) p.set("min_price", String(f.minPrice));
  if (f.maxPrice !== null) p.set("max_price", String(f.maxPrice));
  if (f.zone) p.set("zone", f.zone);
  if (f.fulfilment !== "ALL") p.set("fulfilment", f.fulfilment);
  if (f.deliversToMe) p.set("delivers_to_me", "true");
  if (f.discountedOnly) p.set("discounted_only", "true");
  if (f.freeDeliveryOnly) p.set("free_delivery_only", "true");
  if (f.verifiedOnly) p.set("verified_only", "true");
  if (f.returnsOnly) p.set("returns_only", "true");
  return p.toString();
}

/** Only what narrows the list (the zone alone is information, not a filter). */
function filterCount(f: Filters): number {
  return (
    f.colors.length +
    f.sizes.length +
    Number(f.minPrice !== null || f.maxPrice !== null) +
    Number(f.fulfilment !== "ALL") +
    Number(f.deliversToMe) +
    Number(f.discountedOnly) +
    Number(f.freeDeliveryOnly) +
    Number(f.verifiedOnly) +
    Number(f.returnsOnly)
  );
}

const toggle = (list: string[], value: string) =>
  list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/** «متجر واحد / متجرين / 3 متاجر / 11 متجراً». */
function nStores(lang: Lang, n: number): string {
  const key = n === 1 ? "cmp.n_store_one" : n === 2 ? "cmp.n_store_two" : n <= 10 ? "cmp.n_store_few" : "cmp.n_store_many";
  return fmt(translate(lang, key), { n });
}

/** The store's product page, opened on the shopper's OWN choice only. */
function productHref(slug: string, offerId: string, choice: { color_id?: string | null; size_code?: string | null } | null): string {
  const p = new URLSearchParams();
  if (choice?.color_id) p.set("color", choice.color_id);
  if (choice?.size_code) p.set("size", choice.size_code);
  if (p.size) p.set("from", "compare");
  const qs = p.toString();
  return `/store/${slug}/products/${offerId}${qs ? `?${qs}` : ""}`;
}

/** One store colour (a product colour, else its family) from its versions. */
interface StoreColour {
  key: string;
  colorId: string | null;
  code: string | null;
  nameAr: string;
  nameEn: string | null;
  hex: string | null;
  swatchUrl: string | null;
}
function storeColours(variants: StoreVariantDto[]): StoreColour[] {
  const out = new Map<string, StoreColour>();
  for (const v of variants) {
    const key = v.color_id ?? v.color_code;
    if (!key || out.has(key)) continue;
    out.set(key, {
      key,
      colorId: v.color_id,
      code: v.color_code,
      nameAr: v.color_name_ar ?? v.color_code ?? key,
      nameEn: v.color_name_en,
      hex: v.color_hex,
      swatchUrl: v.color_swatch_url,
    });
  }
  return [...out.values()];
}
const variantColour = (v: StoreVariantDto) => v.color_id ?? v.color_code;

// «تجربة المقارنة بين المتاجر للمتسوقة»: this product compared BETWEEN STORES.
// Store cards on the reading-start side, the product's details on the other;
// the logo circles choose one store («كل المتاجر» = every store). Prices,
// colours, sizes and photos come from versions in stock only; stores where
// it is sold out stay listed (folded), never priced. The shopper's area only
// labels each store unless she asks «يوصل لمنطقتي». Never "add to cart" here:
// the store's product page opens on her own choice.
export default function ComparisonPage() {
  const params = useParams<{ canonicalProductId: string }>();
  const searchParams = useSearchParams();
  const token = useSessionToken();
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy().data;
  const zoneName = (z: Zone) => t(`zone.${z}`);
  const { favoriteIds, favoritePendingIds, favoritesLoading, favoriteError, onToggleFavorite } =
    useProductFavorites(`/compare/${params.canonicalProductId}`);
  const favorited = favoriteIds.has(params.canonicalProductId);
  const favoriteBusy = favoritesLoading || favoritePendingIds.has(params.canonicalProductId);
  const [addedToSet, setAddedToSet] = useState(false);

  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [draft, setDraft] = useState<Filters | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => searchParams.get("store"));
  // The shopper's own colour / size in the chosen store's details.
  const [pick, setPick] = useState<{ slug: string; color: string | null; size: string | null } | null>(null);
  // The gallery's large image: its index within the gallery shown (keyed, so a
  // new set of photos - another store or colour - starts at its first one).
  const [imageView, setImageView] = useState<{ key: string; index: number }>({ key: "", index: 0 });
  const [unavailableOpen, setUnavailableOpen] = useState(false);
  const [productRating, setProductRating] = useState<RatingDto | null>(null);
  const [result, setResult] = useState<{ key: string; data: StoreComparisonDto } | null>(null);
  const [error, setError] = useState<{ key: string; status: number } | null>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const detailRef = useRef<HTMLElement>(null);

  const query = queryFor(filters);
  // The token is part of the key: signing in brings the default zone.
  const key = `${token ?? ""}|${params.canonicalProductId}|${query}`;

  useEffect(() => {
    let cancelled = false;
    apiFetch<StoreComparisonDto>(`/canonical-products/${params.canonicalProductId}/store-comparison${query ? `?${query}` : ""}`)
      .then((data) => {
        if (!cancelled) setResult({ key, data });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError({ key, status: err instanceof ApiError ? err.status : 0 });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` covers token, product and query
  }, [key]);

  // The drawer: Escape closes it, focus moves in and back out.
  useEffect(() => {
    if (!draft) return;
    drawerRef.current?.querySelector<HTMLElement>("button, input, select")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeDrawer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft !== null]);

  function closeDrawer() {
    setDraft(null);
    toggleRef.current?.focus();
  }

  /** Choose one store (or every store): the circles, a card, a photo. */
  function chooseStore(slug: string | null, colour: string | null = null, scroll = false) {
    setSelectedSlug(slug);
    setPick(slug ? { slug, color: colour, size: null } : null);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (slug) url.searchParams.set("store", slug); else url.searchParams.delete("store");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      if (scroll && window.matchMedia("(max-width: 900px)").matches) {
        detailRef.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
    }
  }

  async function addToNewSet() {
    if (!token) return;
    try {
      await apiFetch("/customers/me/comparison-sets", {
        method: "POST",
        body: { canonical_product_ids: [params.canonicalProductId] },
      });
      setAddedToSet(true);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }

  const current = result?.key === key ? result.data : null;
  const shownError = error?.key === key ? error : null;
  // Keep the last result on screen (dimmed) while a new filter loads.
  const data = current ?? result?.data ?? null;

  if (shownError && !data) {
    return (
      <div className="compare-page page-shell">
        <BackToOrigin focusProductId={params.canonicalProductId} />
        <div className="wide-shell">
          {shownError.status === 404 ? (
            <EmptyState title={t("cmp.no_offers")} actionHref="/discovery" actionLabel={t("cmp.back_to_discovery")} />
          ) : (
            <ErrorBanner message={t("cmp.err.load")} />
          )}
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="compare-page page-shell">
        <BackToOrigin focusProductId={params.canonicalProductId} />
        <div className="wide-shell"><SkeletonGrid count={4} /></div>
      </div>
    );
  }

  const options = data.filter_options;
  const colorLabel = (code: string, fallback: string) => colorName(taxonomy, code, lang, fallback) ?? fallback;
  const sizeLabel = (code: string, fallback: string) => sizeName(code, fallback, lang) ?? fallback;
  const familyHex = new Map(options.colors.map((c) => [c.code, c.hex]));
  const allStores: StoreDto[] = [...data.stores, ...data.unavailable_stores];
  const selected = selectedSlug ? (allStores.find((s) => s.vendor_slug === selectedSlug) ?? null) : null;
  const count = filterCount(filters);
  const zone = data.applied.zone;
  const name = pickText(lang, data.canonical_name_en, data.canonical_name_ar);

  const zoneFeeText = (fee: number) => (fee === 0 ? t("cmp.free") : fmt(t("cmp.fee"), { fee }));
  /** «يوصل لمنطقتك / استلام من فرع فقط / لا يوصل لمنطقتك» - or, with no area chosen, the store's own zones. */
  function reachLine(s: StoreDto): { tone: "ok" | "pickup" | "no" | "info"; text: string } {
    if (s.reach === "DELIVERS") {
      const fee = s.delivery_zones.find((z) => z.region === zone)?.fee;
      return { tone: "ok", text: `${t("cmp.reach.DELIVERS")}${fee !== undefined ? ` · ${zoneFeeText(fee)}` : ""}` };
    }
    if (s.reach === "PICKUP_ONLY") return { tone: "pickup", text: t("cmp.reach.PICKUP_ONLY") };
    if (s.reach === "NOT_IN_ZONE") return { tone: "no", text: t("cmp.reach.NOT_IN_ZONE") };
    if (s.delivery_zones.length) {
      return {
        tone: "info",
        text: fmt(t("cmp.delivers_to"), {
          zones: s.delivery_zones.map((z) => fmt(t("cmp.zone_fee"), { zone: zoneName(z.region), fee: zoneFeeText(z.fee) })).join(t("cmp.list_sep")),
        }),
      };
    }
    return s.state === "available" && s.pickup.available
      ? { tone: "pickup", text: t("cmp.reach.PICKUP_ONLY") }
      : { tone: "no", text: t("cmp.reach.no_delivery") };
  }
  function returnsText(r: ReturnsDto | null): string {
    if (!r) return t("cmp.no_returns");
    const mode = t(`cmp.ret.${r.mode}`) === `cmp.ret.${r.mode}` ? t("cmp.ret.available") : t(`cmp.ret.${r.mode}`);
    return fmt(t("cmp.returns"), { mode, days: r.window_days ? fmt(t("cmp.within_days"), { n: r.window_days }) : "" });
  }
  function storeRating(rating: RatingDto) {
    return (
      <span className="cmpx-store-rating">
        <span className="cmpx-store-rating-label">{t("cmp.store_rating")}:</span>{" "}
        {rating.average !== null ? (
          <span className="cmpx-store-rating-value"><StarIcon /> {fmt(t("cmp.store_rating_value"), { v: rating.average.toFixed(1), n: rating.count })}</span>
        ) : rating.count > 0 ? (
          fmt(t("cmp.store_rating_few"), { n: rating.count })
        ) : (
          t("cmp.store_rating_none")
        )}
      </span>
    );
  }
  function storeName(s: StoreDto) {
    return (
      <span className="cmpx-store-name">
        <span className="cmpx-logo" aria-hidden="true">
          {s.logo_url ? <SafeImage src={s.logo_url} alt="" /> : s.display_name.slice(0, 1)}
        </span>
        <span>
          <b>{s.display_name}</b>
          {s.is_verified && <small className="cmpx-verified">{t("cmp.verified")}</small>}
        </span>
      </span>
    );
  }
  /** The link from a card: the shopper's own pick in this store's details, else her filter's exact choice, else nothing chosen. */
  function storeHref(s: StoreDto): string {
    if (s.state === "available" && pick?.slug === s.vendor_slug && (pick.color || pick.size)) {
      const pickedVariant = s.variants.find((v) => (!pick.color || variantColour(v) === pick.color) && (!pick.size || v.size_code === pick.size));
      const colorId = pick.color ? (s.variants.find((v) => variantColour(v) === pick.color)?.color_id ?? null) : null;
      return productHref(s.vendor_slug, pickedVariant?.offer_id ?? s.offer_id, { color_id: colorId, size_code: pick.size });
    }
    return productHref(s.vendor_slug, s.offer_id, s.open_with);
  }

  const shownCards: AvailableStoreDto[] = selected ? (selected.state === "available" ? [selected] : []) : data.stores;
  const shownUnavailable: UnavailableStoreDto[] = selected ? (selected.state !== "available" ? [selected] : []) : data.unavailable_stores;
  const reviewScope = selected ? { slug: selected.vendor_slug, name: selected.display_name } : null;

  // ---- the gallery (as the product page's: a large photo + a thumbnail rail) ----
  /** A store's photos of these colour families (none = all of them); `shared`
   *  keeps its colourless photos after them when colours are given. */
  function imagesForColours(s: AvailableStoreDto, families: string[], shared: boolean): StoreImageDto[] {
    if (families.length === 0) return s.images;
    const ids = new Set(s.variants.filter((v) => v.color_code && families.includes(v.color_code)).map((v) => v.color_id));
    return s.images.filter((img) => (img.color_id !== null && ids.has(img.color_id)) || (shared && img.color_id === null && ids.size > 0));
  }
  /** Every photo says which store it comes from - the large one and each thumbnail. */
  /** The gallery's large photo now (its key: a new set of photos starts at the first). */
  function galleryIndex(items: GalleryItem[], key: string): number {
    return imageView.key === key ? Math.min(imageView.index, items.length - 1) : 0;
  }
  function galleryView(items: GalleryItem[], key: string, allStores: boolean, under?: ReactNode, above?: ReactNode) {
    const textDir = lang === "en" ? "ltr" : "rtl";
    const index = galleryIndex(items, key);
    const main = items[index];
    const from = (store: StoreDto) => fmt(t("cmp.photo_from"), { store: store.display_name });
    const go = (i: number) => setImageView({ key, index: (i + items.length) % items.length });
    return (
      <section className="cmpx-block" aria-label={t("cmp.store_images")}>
        {allStores && <p className="cmpx-gallery-label">{t("cmp.store_images")} · {t("cmp.store_images_note")}</p>}
        <div className={`cmpx-gallery${items.length > 1 ? "" : " is-single"}`} dir="ltr">
          <div className="cmpx-main" dir={textDir}>
          {above}
          <figure className="cmpx-figure">
            <div className="cmpx-main-image">
              <SafeImage src={main.img.url} alt={(lang === "en" ? main.img.alt_en : main.img.alt_ar) ?? from(main.store)} />
              {items.length > 1 && (
                <>
                  <button type="button" className="cmpx-img-arrow is-prev" aria-label={t("cmp.prev_image")} onClick={() => go(index - 1)}>›</button>
                  <button type="button" className="cmpx-img-arrow is-next" aria-label={t("cmp.next_image")} onClick={() => go(index + 1)}>‹</button>
                </>
              )}
            </div>
            <figcaption className="cmpx-photo-from">
              <span>{main.store.display_name}</span>
              {allStores && (
                <button type="button" className="cmpx-photo-store" onClick={() => chooseStore(main.store.vendor_slug, null, true)}>
                  {fmt(t("cmp.open_store_details"), { store: main.store.display_name })}
                </button>
              )}
            </figcaption>
          </figure>
          {under}
          </div>
          {items.length > 1 && (
            <div className="cmpx-thumbs" dir={textDir}>
              {items.map(({ img, store }, i) => (
                <button key={`${store.vendor_id}-${img.url}`} type="button" className={i === index ? "is-on" : ""} aria-pressed={i === index}
                  aria-label={`${from(store)} (${i + 1} / ${items.length})`} title={from(store)} onClick={() => go(i)}>
                  <SafeImage src={img.url} alt="" />
                  <span className="cmpx-thumb-store" aria-hidden="true">
                    {store.logo_url ? <SafeImage src={store.logo_url} alt="" /> : store.display_name.slice(0, 1)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    );
  }

  // ---- the details area (the reading-end side) ----
  function allStoresDetails() {
    // Every available store's own photos, the first available store first;
    // with a colour chosen (the filter), only photos of that colour - from every
    // store offering it. A choice for the gallery and the stores only: no store,
    // version or size is chosen by it.
    const gallery: GalleryItem[] = data!.stores.flatMap((s) =>
      imagesForColours(s, filters.colors, false).map((img) => ({ img, store: s })),
    );
    const galleryKey = `all|${filters.colors.join(",")}|${data!.stores.map((x) => x.vendor_id).join(",")}`;
    return (
      <>
        {/* under the large photo, in its own width: price · available · rating, then colours and sizes */}
        {(() => {
          const under = (
            <div className="cmpx-under">
              {options.colors.length > 0 && (
                <section className="cmpx-block">
                  <h3>{t("cmp.colors")}</h3>
                  <div className="cmpx-chips">
                    {options.colors.map((c) => {
                      const on = filters.colors.includes(c.code);
                      return (
                        <button key={c.code} type="button" className={`cmpx-chip${on ? " is-on" : ""}`} aria-pressed={on}
                          onClick={() => setFilters({ ...filters, colors: toggle(filters.colors, c.code) })}>
                          <i className="cmpx-dot" style={{ background: c.hex ?? "#d9d0c8" }} aria-hidden="true" />
                          {colorLabel(c.code, c.label)}
                          <small>{fmt(t("cmp.in_n_stores"), { stores: nStores(lang, c.store_count) })}</small>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
              {options.sizes.length > 0 && (
                <section className="cmpx-block">
                  <h3>{t("cmp.sizes")}</h3>
                  <div className="cmpx-chips">
                    {options.sizes.map((s) => {
                      const on = filters.sizes.includes(s.code);
                      return (
                        <button key={s.code} type="button" className={`cmpx-chip${on ? " is-on" : ""}`} aria-pressed={on}
                          onClick={() => setFilters({ ...filters, sizes: toggle(filters.sizes, s.code) })}>
                          {sizeLabel(s.code, s.label)}
                          <small>{fmt(t("cmp.in_n_stores"), { stores: nStores(lang, s.store_count) })}</small>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          );
          const above = (
                <p className="cmpx-detail-summary">
                  {data!.available_store_count > 0 && data!.lowest_price && <b className="cmpx-price">{priceRangeLabel(lang, data!.lowest_price, data!.highest_price)}</b>}
                  <span>{data!.available_store_count > 0 ? fmt(t("cmp.available_at"), { stores: nStores(lang, data!.available_store_count) }) : t("cmp.available_none")}</span>
                  {productRating && productRating.count > 0 && (
                    <a href="#reviews" className="cmpx-product-rating">
                      {t("cmp.product_rating")}:{" "}
                      {productRating.average !== null
                        ? <><StarIcon /> {productRating.average.toFixed(1)} ({productRating.count})</>
                        : fmt(t("cmp.store_rating_few"), { n: productRating.count })}
                    </a>
                  )}
                </p>
          );
          return gallery.length > 0 ? galleryView(gallery, galleryKey, true, under, above) : <>{above}{under}</>;
        })()}
      </>
    );
  }

  function storeDetails(s: StoreDto) {
    const reach = reachLine(s);
    if (s.state !== "available") {
      return (
        <>
          <div className="cmpx-detail-head">
            {storeName(s)}
            {storeRating(s.store_rating)}
          </div>
          {s.image_url && <div className="cmpx-main-image is-dim"><SafeImage src={s.image_url} alt="" /></div>}
          <p className="cmpx-state-line">{t(s.state === "sold_out" ? (s.open_with ? "cmp.sold_out_choice" : "cmp.sold_out_store") : "cmp.closed_store")}</p>
          {s.state === "sold_out" && <p className="cmpx-muted">{t("cmp.alert_hint")}</p>}
          <ul className="cmpx-facts">
            <li className={`cmpx-reach is-${reach.tone}`}>{reach.text}</li>
            <li>{returnsText(s.returns)}</li>
          </ul>
          <Link href={productHref(s.vendor_slug, s.offer_id, s.open_with)} className="button button-block cmpx-open">{t("cmp.view_product")}</Link>
        </>
      );
    }
    const myPick = pick?.slug === s.vendor_slug ? pick : { slug: s.vendor_slug, color: null, size: null };
    const colours = storeColours(s.variants);
    const sizesHere = [...new Map(
      s.variants
        .filter((v) => v.size_code && (!myPick.color || variantColour(v) === myPick.color))
        .map((v) => [v.size_code!, v.size_label ?? v.size_code!]),
    ).entries()];
    const exact = s.variants.find((v) =>
      (colours.length === 0 || variantColour(v) === myPick.color) &&
      (!s.variants.some((x) => x.size_code) || v.size_code === myPick.size));
    const chosenExact = (colours.length === 0 || !!myPick.color) && (!s.variants.some((x) => x.size_code) || !!myPick.size) ? exact : undefined;
    // The colour the gallery follows: her own pick in this store, else the
    // filter's colour(s) - never a substitute when this store lacks them.
    const pickedColorId = myPick.color ? (s.variants.find((v) => variantColour(v) === myPick.color)?.color_id ?? null) : null;
    const storeFamilies = new Set(s.variants.map((v) => v.color_code).filter((c): c is string => !!c));
    const lacksFilterColour = !myPick.color && filters.colors.length > 0 && !filters.colors.some((c) => storeFamilies.has(c));
    const images = myPick.color
      ? s.images.filter((img) => img.color_id === null || img.color_id === pickedColorId)
      : lacksFilterColour ? s.images : imagesForColours(s, filters.colors, true);
    const shownImages = images.length ? images : s.images;
    const setChoice = (patch: Partial<{ color: string | null; size: string | null }>) => {
      const next = { ...myPick, ...patch };
      // a size stays only if this colour has it (in stock)
      if ("color" in patch && next.size && !s.variants.some((v) => variantColour(v) === next.color && v.size_code === next.size)) next.size = null;
      setPick(next);
    };
    return (
      <>
        <div className="cmpx-detail-head">
          {storeName(s)}
        </div>
        {(() => {
          const under = (
            <div className="cmpx-under">
              <div className="cmpx-price-row">
                <b className="cmpx-price">{chosenExact ? priceRangeLabel(lang, chosenExact.price) : priceRangeLabel(lang, s.price_min, s.price_max)}</b>
                {!chosenExact && s.original_price && <s className="compare-price-old">{priceRangeLabel(lang, s.original_price)}</s>}
                <span className={`availability-badge availability-${chosenExact ? chosenExact.availability : s.availability}`}>
                  {availabilityLabel(lang, chosenExact ? chosenExact.availability : s.availability)}
                </span>
              </div>
              {storeRating(s.store_rating)}
              {lacksFilterColour && (
                <p className="cmpx-lacks-color" role="status">
                  {fmt(t("cmp.store_lacks_color"), { color: filters.colors.map((c) => colorLabel(c, options.colors.find((o) => o.code === c)?.label ?? c)).join(t("cmp.list_sep")) })}
                </p>
              )}
              {colours.length > 0 && (
                <section className="cmpx-block">
                  <h3>{t("cmp.color")}: <span className="cmpx-muted">{myPick.color ? (() => { const c = colours.find((x) => x.key === myPick.color); return c ? colorDisplayName({ name_ar: c.nameAr, name_en: c.nameEn }, lang) : t("cmp.pick_color"); })() : t("cmp.pick_color")}</span></h3>
                  <div className="cmpx-swatches" role="radiogroup" aria-label={t("cmp.color")}>
                    {colours.map((c) => {
                      const label = colorDisplayName({ name_ar: c.nameAr, name_en: c.nameEn }, lang);
                      const on = myPick.color === c.key;
                      return (
                        <button key={c.key} type="button" role="radio" aria-checked={on} title={label} className={`cmpx-swatch${on ? " is-on" : ""}`}
                          onClick={() => setChoice({ color: on ? null : c.key })}>
                          <i style={{ background: swatchBackground({ swatch_url: c.swatchUrl, hex: c.hex, family_hex: c.code ? familyHex.get(c.code) ?? null : null }) || "#d9d0c8" }} aria-hidden="true" />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
              {sizesHere.length > 0 && (
                <section className="cmpx-block">
                  <h3>{t("cmp.size")}</h3>
                  <div className="cmpx-sizes" role="radiogroup" aria-label={t("cmp.size")}>
                    {sizesHere.map(([code, label]) => {
                      const on = myPick.size === code;
                      return (
                        <button key={code} type="button" role="radio" aria-checked={on} className={`cmpx-size${on ? " is-on" : ""}`}
                          onClick={() => setChoice({ size: on ? null : code })}>
                          {sizeLabel(code, label)}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
              <ul className="cmpx-facts">
                <li className={`cmpx-reach is-${reach.tone}`}>{reach.text}</li>
                {s.delivery.earliest_slot && (s.delivery.status === "AVAILABLE" || s.delivery.status === "NO_ZONE_SELECTED") && (
                  <li>{fmt(t("cmp.earliest"), { day: formatSlotDay(s.delivery.earliest_slot.date, lang) })}<bdi dir="ltr">{slotHours(s.delivery.earliest_slot)}</bdi> <small>{t("cmp.estimate")}</small></li>
                )}
                {s.delivery.status === "NO_UPCOMING_SLOTS" && <li className="cmpx-warn">{t("cmp.no_slots")}</li>}
                {s.pickup.available && <li>{fmt(t("cmp.pickup_from"), { branches: s.pickup.branches.join(t("cmp.list_sep")) })}</li>}
                <li>{returnsText(s.returns)}</li>
                {s.returns?.return_fee_ils ? <li className="cmpx-muted">{fmt(t("cmp.return_fee"), { fee: s.returns.return_fee_ils })}</li> : null}
                {s.returns?.exchange_fee_ils ? <li className="cmpx-muted">{fmt(t("cmp.exchange_fee"), { fee: s.returns.exchange_fee_ils })}</li> : null}
                {s.warranty_period && <li>{fmt(t("cmp.warranty"), { w: s.warranty_period })}</li>}
              </ul>
              <Link href={storeHref(s)} className="button button-block cmpx-open" data-testid="cmp-open-in-store">{t("cmp.view_product")}</Link>
            </div>
          );
          return shownImages.length > 0
            ? galleryView(shownImages.map((img) => ({ img, store: s })), `store|${s.vendor_id}|${myPick.color ?? ""}|${filters.colors.join(",")}`, false, under)
            : under;
        })()}
      </>
    );
  }

  return (
    <div className="compare-page page-shell cmpx">
      <BackToOrigin focusProductId={params.canonicalProductId} />
      <div className="wide-shell">
        <div className={`cmpx-layout${current ? "" : " is-stale"}`} aria-busy={!current}>
          {/* the product header, the store chooser and the filter: the reading-start column, above the cards */}
          <div className="cmpx-head">
          <header className="cmpx-top">
            <div>
              <h1 className="page-title">{name}</h1>
              <p className="cmpx-counts">
                <span>{data.available_store_count > 0 ? fmt(t("cmp.available_at"), { stores: nStores(lang, data.available_store_count) }) : t("cmp.available_none")}</span>
              </p>
            </div>
            {token && (
              <div className="compare-quick-actions" aria-label={t("cmp.actions")}>
                <button
                  className={`compare-quick-action${favorited ? " is-active" : ""}`}
                  disabled={favoriteBusy}
                  aria-pressed={favorited}
                  aria-label={favorited ? t("shop.fav_remove") : t("shop.fav_add")}
                  title={favorited ? t("shop.fav_remove") : t("shop.fav_add")}
                  onClick={() => onToggleFavorite({ canonical_product_id: params.canonicalProductId })}
                >
                  <span className="compare-quick-action-icon"><HeartIcon /></span>
                </button>
                <button
                  className={`compare-quick-action${addedToSet ? " is-active" : ""}`}
                  disabled={addedToSet}
                  aria-label={addedToSet ? t("cmp.added_to_set") : t("cmp.add_to_set")}
                  title={addedToSet ? t("cmp.added_to_set") : t("cmp.add_to_set")}
                  onClick={addToNewSet}
                >
                  <span className="compare-quick-action-icon"><StoreManageIcon /></span>
                </button>
                <Link href="/compare/sets" className="compare-quick-action" aria-label={t("cmp.my_sets")} title={t("cmp.my_sets")}>
                  <span className="compare-quick-action-icon"><ClipboardIcon /></span>
                </Link>
              </div>
            )}
          </header>
          {token && favoriteError && <ErrorBanner message={favoriteError} />}

          {/* The store chooser: «كل المتاجر», then each store (sold-out ones last, marked). */}
          <div className="cmpx-chooser" role="group" aria-label={t("cmp.stores_filter")}>
            <button type="button" className={`cmpx-circle is-all${selected ? "" : " is-on"}`} aria-pressed={!selected} onClick={() => chooseStore(null)}>
              <span className="cmpx-circle-logo" aria-hidden="true">✦</span>
              <span className="cmpx-circle-name">{t("cmp.all_stores")}</span>
            </button>
            {allStores.map((s) => {
              const on = selected?.vendor_id === s.vendor_id;
              return (
                <button key={s.vendor_id} type="button" className={`cmpx-circle${on ? " is-on" : ""}${s.state !== "available" ? " is-out" : ""}`} aria-pressed={on}
                  onClick={() => chooseStore(on ? null : s.vendor_slug, null, !on)} data-vendor={s.vendor_slug}>
                  <span className="cmpx-circle-logo" aria-hidden="true">{s.logo_url ? <SafeImage src={s.logo_url} alt="" /> : s.display_name.slice(0, 1)}</span>
                  <span className="cmpx-circle-name">{s.display_name}</span>
                  {s.state !== "available" && <span className="cmpx-circle-tag">{t("cmp.sold_out_short")}</span>}
                </button>
              );
            })}
          </div>

          <div className="cmpx-toolbar">
            <button ref={toggleRef} type="button" className="compare-filter-toggle" onClick={() => setDraft({ ...filters })}
              aria-expanded={draft !== null} aria-controls="compare-filter-drawer">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M5.5 10h9M8 15h4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
              {count > 0 ? fmt(t("cmp.filter_count"), { n: count }) : t("list.filter")}
            </button>
            {zone && (
              <button type="button" className={`cmpx-toggle${filters.deliversToMe ? " is-on" : ""}`} aria-pressed={filters.deliversToMe}
                onClick={() => setFilters({ ...filters, deliversToMe: !filters.deliversToMe })}>
                {t("cmp.delivers_to_me")}
              </button>
            )}
            <span className="compare-zone-note">
              {zone
                ? fmt(t(data.applied.zone_source === "DEFAULT_ADDRESS" ? "cmp.your_zone_default" : "cmp.your_zone"), { zone: zoneName(zone) })
                : t("cmp.no_zone")}
            </span>
            {count > 0 && <button type="button" className="button-link" onClick={() => setFilters({ ...NO_FILTERS, zone: filters.zone })}>{t("cmp.clear_filters")}</button>}
          </div>
          </div>
          <section className="cmpx-stores" aria-label={t("cmp.stores_filter")}>
            {selectedSlug && !selected && (
              <div className="compare-empty" role="status">
                <p>{t("cmp.not_in_results")}</p>
                <button type="button" className="button-link" onClick={() => chooseStore(null)}>{t("cmp.all_stores")}</button>
              </div>
            )}
            {!selected && data.stores.length === 0 && (
              <div className="compare-empty" role="status">
                <p>{t("cmp.no_match")}</p>
                {count > 0 && <button type="button" className="button-link" onClick={() => setFilters({ ...NO_FILTERS, zone: filters.zone })}>{t("cmp.clear_filters")}</button>}
              </div>
            )}
            {shownCards.length > 0 && (
              <div className="cmpx-grid">
                {shownCards.map((s) => {
                  const reach = reachLine(s);
                  const storeColorsShown = s.colors.slice(0, 6);
                  const isOn = selected?.vendor_id === s.vendor_id;
                  return (
                    <article key={s.vendor_id} className={`cmpx-card${s.is_cheapest && data.stores.length > 1 ? " is-best" : ""}${isOn ? " is-on" : ""}`} data-vendor={s.vendor_slug}>
                      {s.is_cheapest && data.stores.length > 1 && <span className="cmpx-rank">{t("cmp.cheapest")}</span>}
                      <Link href={`/store/${s.vendor_slug}`} className="cmpx-card-store" aria-label={fmt(t("cmp.store_page"), { store: s.display_name })}>
                        {storeName(s)}
                      </Link>
                      <div className="cmpx-card-price">
                        <b className="cmpx-price">{priceRangeLabel(lang, s.price_min, s.price_max)}</b>
                        {s.original_price && <s className="compare-price-old">{priceRangeLabel(lang, s.original_price)}</s>}
                        <span className={`availability-badge availability-${s.availability}`}>{availabilityLabel(lang, s.availability)}</span>
                      </div>
                      <p className={`cmpx-reach is-${reach.tone}`}>{reach.text}</p>
                      {storeColorsShown.length > 0 && (
                        <div className="cmpx-card-colors" aria-label={t("cmp.colors")}>
                          {storeColorsShown.map((code) => (
                            <i key={code} className="cmpx-dot" title={colorLabel(code, code)} style={{ background: familyHex.get(code) ?? "#d9d0c8" }} />
                          ))}
                          {s.colors.length > storeColorsShown.length && <small>+{s.colors.length - storeColorsShown.length}</small>}
                        </div>
                      )}
                      {s.sizes.length > 0 && (
                        <p className="cmpx-card-sizes">{s.sizes.slice(0, 6).map((code) => sizeLabel(code, s.variants.find((v) => v.size_code === code)?.size_label ?? code)).join(" · ")}{s.sizes.length > 6 ? ` +${s.sizes.length - 6}` : ""}</p>
                      )}
                      <ul className="cmpx-card-facts">
                        {s.delivery.earliest_slot && (s.delivery.status === "AVAILABLE" || s.delivery.status === "NO_ZONE_SELECTED") && (
                          <li>{fmt(t("cmp.earliest"), { day: formatSlotDay(s.delivery.earliest_slot.date, lang) })}<bdi dir="ltr">{slotHours(s.delivery.earliest_slot)}</bdi></li>
                        )}
                        {s.pickup.available && <li>{fmt(t("cmp.pickup_from"), { branches: s.pickup.branches.join(t("cmp.list_sep")) })}</li>}
                        <li>{returnsText(s.returns)}</li>
                        <li>{storeRating(s.store_rating)}</li>
                        {s.is_price_stale && <li className="cmpx-warn">{t("cmp.stale")}</li>}
                      </ul>
                      {/* the whole card opens this store's product page (its colour / size chosen there) */}
                      <div className="cmpx-card-actions">
                        <Link href={storeHref(s)} className="button cmpx-open-small cmpx-card-open" data-testid="cmp-card-open">{t("cmp.view_product")}</Link>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
            {shownUnavailable.length > 0 && (
              <details className="cmpx-unavailable" open={unavailableOpen || !!selected || data.stores.length === 0}
                onToggle={(e) => setUnavailableOpen((e.currentTarget as HTMLDetailsElement).open)}>
                <summary>
                  {[
                    data.sold_out_store_count > 0 ? fmt(t("cmp.sold_out_at"), { stores: nStores(lang, data.sold_out_store_count) }) : null,
                    data.not_purchasable_store_count > 0 ? fmt(t("cmp.closed_at"), { stores: nStores(lang, data.not_purchasable_store_count) }) : null,
                  ].filter(Boolean).join(" · ") || t("cmp.unavailable_section")}
                </summary>
                <div className="cmpx-grid">
                  {shownUnavailable.map((s) => {
                    const reach = reachLine(s);
                    return (
                      <article key={s.vendor_id} className="cmpx-card is-out" data-vendor={s.vendor_slug}>
                        <Link href={`/store/${s.vendor_slug}`} className="cmpx-card-store" aria-label={fmt(t("cmp.store_page"), { store: s.display_name })}>
                          {storeName(s)}
                        </Link>
                        <p className="cmpx-state-line">{t(s.state === "sold_out" ? (s.open_with ? "cmp.sold_out_choice" : "cmp.sold_out_store") : "cmp.closed_store")}</p>
                        <p className={`cmpx-reach is-${reach.tone}`}>{reach.text}</p>
                        <ul className="cmpx-card-facts">
                          <li>{storeRating(s.store_rating)}</li>
                        </ul>
                        <div className="cmpx-card-actions">
                          <Link href={productHref(s.vendor_slug, s.offer_id, s.open_with)} className="button button-secondary cmpx-open-small cmpx-card-open" data-testid="cmp-card-open">{t("cmp.view_product")}</Link>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </details>
            )}
          </section>

          <aside ref={detailRef} className="cmpx-detail" aria-label={selected ? fmt(t("cmp.store_details"), { store: selected.display_name }) : name}>
            {selected && (
              <button type="button" className="cmpx-back-all" onClick={() => chooseStore(null)}>{t("cmp.back_all")}</button>
            )}
            {selected ? storeDetails(selected) : allStoresDetails()}
          </aside>
        </div>

        <div className="cmpx-reviews">
          <ProductReviews
            canonicalId={params.canonicalProductId}
            scopeStore={reviewScope}
            onAggregate={reviewScope ? undefined : setProductRating}
          />
        </div>
      </div>

      {draft && (
        <>
          <button className="store-filter-scrim" type="button" aria-label={t("cmp.close_filter")} onClick={closeDrawer} />
          <aside
            ref={drawerRef}
            id="compare-filter-drawer"
            className="store-filter-drawer compare-filter-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={t("cmp.filter_stores")}
          >
            <div className="store-filter-head">
              <div><span>{t("cmp.compare_stores")}</span><h2>{t("list.filter")}</h2></div>
              <button type="button" className="store-filter-close" aria-label={t("cmp.close_filter")} onClick={closeDrawer}>
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
              </button>
            </div>
            <div className="store-filter-scroll">
              {options.price && options.price.max > options.price.min && (
                <fieldset className="store-filter-group"><legend>{t("cmp.price")}</legend><div className="store-filter-price">
                  <span>{fmt(t("cmp.price_range"), { min: draft.minPrice ?? options.price.min, max: draft.maxPrice ?? options.price.max })}</span>
                  <input type="range" aria-label={t("cmp.price_min")} min={options.price.min} max={options.price.max} step={1}
                    value={draft.minPrice ?? options.price.min}
                    onChange={(e) => { const p = options.price!; const v = Math.min(Number(e.target.value), draft.maxPrice ?? p.max); setDraft({ ...draft, minPrice: v <= p.min ? null : v }); }} />
                  <input type="range" aria-label={t("cmp.price_max")} min={options.price.min} max={options.price.max} step={1}
                    value={draft.maxPrice ?? options.price.max}
                    onChange={(e) => { const p = options.price!; const v = Math.max(Number(e.target.value), draft.minPrice ?? p.min); setDraft({ ...draft, maxPrice: v >= p.max ? null : v }); }} />
                </div></fieldset>
              )}
              {options.sizes.length > 0 && (
                <fieldset className="store-filter-group"><legend>{t("cmp.size")}</legend><div className="store-filter-options store-filter-options-compact">
                  {options.sizes.map((s) => (
                    <button key={s.code} type="button" data-size={s.code} aria-pressed={draft.sizes.includes(s.code)} onClick={() => setDraft({ ...draft, sizes: toggle(draft.sizes, s.code) })}>{sizeLabel(s.code, s.label)}</button>
                  ))}
                </div></fieldset>
              )}
              {options.colors.length > 0 && (
                <fieldset className="store-filter-group"><legend>{t("cmp.color")}</legend><div className="store-filter-colors">
                  {options.colors.map((c) => (
                    <label key={c.code} data-color={c.code}>
                      <input type="checkbox" checked={draft.colors.includes(c.code)} onChange={() => setDraft({ ...draft, colors: toggle(draft.colors, c.code) })} />
                      {c.hex && <i className="following-feed-swatch" style={{ background: c.hex }} aria-hidden="true" />}
                      <span>{colorLabel(c.code, c.label)}</span>
                    </label>
                  ))}
                </div></fieldset>
              )}
              <fieldset className="store-filter-group"><legend>{t("cmp.zone")}</legend>
                <select
                  className="compare-zone-select"
                  aria-label={t("cmp.zone")}
                  value={draft.zone ?? ""}
                  onChange={(e) => {
                    const z = e.target.value === "" ? undefined : (e.target.value as Zone | "ALL");
                    const hasZone = z === undefined ? !!data.applied.default_zone : z !== "ALL";
                    setDraft({ ...draft, zone: z, deliversToMe: hasZone && draft.deliversToMe });
                  }}
                >
                  <option value="">{data.applied.default_zone ? fmt(t("cmp.my_default_address"), { zone: zoneName(data.applied.default_zone) }) : t("cmp.no_zone_option")}</option>
                  {data.applied.default_zone && <option value="ALL">{t("cmp.no_zone_option")}</option>}
                  {options.zones.map((z) => <option key={z} value={z}>{zoneName(z)}</option>)}
                </select>
                {(draft.zone === undefined ? !!data.applied.default_zone : draft.zone !== "ALL") && (
                  <label className="store-filter-availability"><input type="checkbox" checked={draft.deliversToMe} onChange={(e) => setDraft({ ...draft, deliversToMe: e.target.checked })} /><span>{t("cmp.delivers_to_me")}</span></label>
                )}
              </fieldset>
              <fieldset className="store-filter-group"><legend>{t("cmp.fulfilment")}</legend><div className="store-filter-options">
                {(["ALL", "DELIVERY", "PICKUP"] as const).map((value) => (
                  <button key={value} type="button" data-fulfilment={value} aria-pressed={draft.fulfilment === value}
                    disabled={value === "PICKUP" && !options.has_pickup}
                    onClick={() => setDraft({ ...draft, fulfilment: value })}>{t(`cmp.ful.${value}`)}</button>
                ))}
              </div></fieldset>
              <fieldset className="store-filter-group compare-filter-checks"><legend>{t("cmp.store_and_offer")}</legend>
                {options.has_discount && <label className="store-filter-availability"><input type="checkbox" checked={draft.discountedOnly} onChange={(e) => setDraft({ ...draft, discountedOnly: e.target.checked })} /><span>{t("cmp.discounted_only")}</span></label>}
                {options.has_free_delivery && <label className="store-filter-availability"><input type="checkbox" checked={draft.freeDeliveryOnly} onChange={(e) => setDraft({ ...draft, freeDeliveryOnly: e.target.checked })} /><span>{t("cmp.free_delivery_only")}</span></label>}
                {options.has_verified && <label className="store-filter-availability"><input type="checkbox" checked={draft.verifiedOnly} onChange={(e) => setDraft({ ...draft, verifiedOnly: e.target.checked })} /><span>{t("cmp.verified_only")}</span></label>}
                {options.has_returns && <label className="store-filter-availability"><input type="checkbox" checked={draft.returnsOnly} onChange={(e) => setDraft({ ...draft, returnsOnly: e.target.checked })} /><span>{t("cmp.returns_only")}</span></label>}
              </fieldset>
            </div>
            <div className="store-filter-actions">
              <button type="button" onClick={() => setDraft({ ...NO_FILTERS, zone: draft.zone })}>{t("cmp.clear_all")}</button>
              <button type="button" onClick={() => { setFilters(draft); closeDrawer(); }}>{t("cmp.show_results")}</button>
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
