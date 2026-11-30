import { apiFetch } from "./api";
import { registerTranslations } from "./i18n";
import type { Availability } from "./types";

/**
 * «الحفظ وأحببته» (2026-11-30): 🔖 «حفظ» - a product from its own page, a
 * reel from the reel viewer - private to the shopper, listed in
 * «المحفوظات» (products / reels). ❤️ «أحببته» on a reel stays the existing
 * reaction (lib/storeMedia).
 */
registerTranslations({
  ar: {
    "save.save": "حفظ",
    "save.saved": "محفوظ",
    "save.add_aria": "حفظ",
    "save.remove_aria": "إلغاء الحفظ",
    "save.err": "تعذّر تحديث المحفوظات",
    "save.sign_in": "سجّلي الدخول للحفظ",
    "saves.title": "المحفوظات",
    "saves.subtitle": "المنتجات والريلز التي حفظتِها للعودة إليها.",
    "saves.tab.products": "المنتجات المحفوظة",
    "saves.tab.reels": "الريلز المحفوظة",
    "saves.empty_products": "لم تحفظي أي منتج بعد",
    "saves.empty_products_hint": "احفظي منتجاً من صفحته بزر 🔖 «حفظ».",
    "saves.empty_reels": "لم تحفظي أي ريل بعد",
    "saves.empty_reels_hint": "احفظي ريلاً أثناء مشاهدته بزر 🔖 «حفظ».",
    "saves.discover": "اكتشفي المنتجات",
    "saves.remove": "إلغاء الحفظ",
    "saves.sold_out": "نفدت الكمية",
    "saves.sold_out_hint": "افتحيه لطلب تنبيه عند عودة التوفر",
    "saves.in_n_stores": "لدى {n} متاجر",
    "saves.watch": "مشاهدة الريل",
    "saves.reel_of": "ريل من {store}",
    "saves.unavailable_reels": "{n} من الريلز المحفوظة لم تعد متاحة للمشاهدة.",
    "saves.alerts": "تنبيهات المحفوظات",
    "saves.sets": "مجموعات المقارنة المحفوظة",
  },
  en: {
    "save.save": "Save",
    "save.saved": "Saved",
    "save.add_aria": "Save",
    "save.remove_aria": "Remove from saved",
    "save.err": "Couldn't update your saved items",
    "save.sign_in": "Sign in to save",
    "saves.title": "Saved",
    "saves.subtitle": "The products and reels you saved to come back to.",
    "saves.tab.products": "Saved products",
    "saves.tab.reels": "Saved reels",
    "saves.empty_products": "You haven't saved any product yet",
    "saves.empty_products_hint": "Save a product from its page with 🔖 «Save».",
    "saves.empty_reels": "You haven't saved any reel yet",
    "saves.empty_reels_hint": "Save a reel while watching it with 🔖 «Save».",
    "saves.discover": "Discover products",
    "saves.remove": "Remove",
    "saves.sold_out": "Sold out",
    "saves.sold_out_hint": "Open it to ask for a back-in-stock alert",
    "saves.in_n_stores": "at {n} stores",
    "saves.watch": "Watch the reel",
    "saves.reel_of": "Reel from {store}",
    "saves.unavailable_reels": "{n} of your saved reels are no longer available to watch.",
    "saves.alerts": "Saved-item alerts",
    "saves.sets": "Saved comparison sets",
  },
});

export interface SavedProductDto {
  save_id: string;
  kind: "STORE_PRODUCT" | "PRODUCT";
  name_ar: string;
  name_en: string;
  image_url: string | null;
  min_price: string | null;
  max_price: string | null;
  availability: Availability;
  discounted: boolean;
  href: string;
  vendor_name: string | null;
  store_count: number;
  saved_at: string;
}

export interface SavedReelDto {
  save_id: string;
  reel_id: string;
  vendor_slug: string;
  vendor_name: string;
  vendor_logo_url: string | null;
  poster_url: string | null;
  duration_ms: number;
  width: number;
  height: number;
  saved_at: string;
}

export const savedProducts = () => apiFetch<{ items: SavedProductDto[] }>("/customers/me/saved-products");
export const unsaveProduct = (saveId: string) => apiFetch(`/customers/me/saved-products/${saveId}`, { method: "DELETE" });
export const offerSaveState = (offerId: string) => apiFetch<{ saved: boolean }>(`/customers/me/saved-products/offers/${offerId}`);
export const setOfferSaved = (offerId: string, saved: boolean) =>
  apiFetch<{ saved: boolean }>(`/customers/me/saved-products/offers/${offerId}`, { method: saved ? "PUT" : "DELETE" });

export const savedReels = () => apiFetch<{ items: SavedReelDto[]; unavailable_count: number }>("/customers/me/saved-reels");
export const setReelSaved = (reelId: string, saved: boolean) =>
  apiFetch<{ saved: boolean }>(`/customers/me/reels/${reelId}/save`, { method: saved ? "PUT" : "DELETE" });
export async function reelSaveState(reelId: string): Promise<boolean> {
  const res = await apiFetch<{ saved_reels?: string[] }>(`/customers/me/content-reactions?reels=${reelId}`);
  return (res.saved_reels ?? []).includes(reelId);
}

/** The address that opens one reel of a store again (after sign-in, from «الريلز المحفوظة»). */
export const reelHref = (slug: string, reelId: string) => `/store/${slug}?reel=${encodeURIComponent(reelId)}`;
/** The home page with its discovery reel panel opened on this reel (a visitor's way back after sign-in). */
export const homeReelHref = (reelId: string) => `/?reel=${encodeURIComponent(reelId)}`;
