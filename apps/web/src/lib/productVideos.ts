"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { captureVideoPoster, precheckVideo, REEL_LIMITS, uploadMedia } from "@/lib/storeMedia";

/**
 * «فيديوهات المنتج والريل الإعلاني الموحّد» (2026-12-03): a product video is
 * uploaded once (the same checks as a reel: MP4 / H.264, portrait, <= 30 s,
 * <= 25 MB), referenced by id in the product's draft next to its images, and
 * one of them may be the product's «الريل الإعلاني الأساسي».
 */

export const MAX_VIDEOS_PER_COLOR = 5;
export const MAX_SHARED_VIDEOS = 5;

/** Uploads one product video (pre-checked here, decided by the API) and its still. */
export async function uploadProductVideo(vendorId: string, file: File): Promise<{ id: string; duration_ms: number }> {
  const pre = await precheckVideo(file, REEL_LIMITS);
  if (pre) throw Object.assign(new Error(pre), { code: pre });
  const created = await uploadMedia<{ id: string; duration_ms: number }>(`/vendors/${vendorId}/product-videos`, file, file.name || "video.mp4");
  // the still - optional: a failure only leaves the video's first frame
  const still = await captureVideoPoster(file);
  if (still) await uploadMedia(`/vendors/${vendorId}/product-videos/${created.id}/poster`, still, "poster.jpg").catch(() => null);
  return created;
}

export interface OwnerProductVideo {
  id: string;
  color_id: string | null;
  color_name_ar: string | null;
  sort_order: number;
  is_primary: boolean;
  status: "DRAFT" | "PUBLISHED" | "HIDDEN";
  view_count: number;
  has_poster: boolean;
  duration_ms: number;
}

export function listOfferVideos(vendorId: string, offerId: string) {
  return apiFetch<{ items: OwnerProductVideo[] }>(`/vendors/${vendorId}/product-videos?offer_id=${encodeURIComponent(offerId)}`);
}
export function hideProductVideo(vendorId: string, id: string) {
  return apiFetch(`/vendors/${vendorId}/product-videos/${id}/hide`, { method: "POST" });
}
export function showProductVideo(vendorId: string, id: string) {
  return apiFetch(`/vendors/${vendorId}/product-videos/${id}/show`, { method: "POST" });
}
export function deleteProductVideo(vendorId: string, id: string) {
  return apiFetch(`/vendors/${vendorId}/product-videos/${id}`, { method: "DELETE" });
}

export interface ProductPageVideo {
  id: string;
  color_id: string | null;
  sort_order: number;
  video_url: string;
  poster_url: string | null;
  width: number;
  height: number;
  duration_ms: number;
  is_primary_reel: boolean;
}

export interface ProductPageVideos {
  videos: ProductPageVideo[];
  primary_reel_id: string | null;
  /** public store reels (2+ products) that show this product */
  store_reels: { id: string; poster_url: string | null; duration_ms: number }[];
}

export function fetchProductPageVideos(slug: string, offerId: string) {
  return apiFetch<ProductPageVideos>(`/storefronts/${encodeURIComponent(slug)}/offers/${offerId}/videos`);
}

// ----------------------------------------------------- cards' hover preview

/** Desktop with a real pointer, and no «reduce motion»: only then a card previews. */
export function canHoverPreview(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

type Preview = { video_url: string; poster_url: string | null } | null;
const known = new Map<string, Preview>();
const waiting = new Map<string, ((p: Preview) => void)[]>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** One request for every card of a page (collected for a moment). */
function flush() {
  timer = null;
  const ids = [...waiting.keys()].filter((id) => !known.has(id)).slice(0, 60);
  if (ids.length === 0) return;
  apiFetch<{ items: { offer_id: string; video_url: string; poster_url: string | null }[] }>(`/product-videos/previews?offer_ids=${ids.join(",")}`)
    .then((r) => {
      const got = new Map(r.items.map((i) => [i.offer_id, { video_url: i.video_url, poster_url: i.poster_url }]));
      for (const id of ids) known.set(id, got.get(id) ?? null);
    })
    .catch(() => ids.forEach((id) => known.set(id, null)))
    .finally(() => {
      for (const id of ids) {
        const cbs = waiting.get(id) ?? [];
        waiting.delete(id);
        cbs.forEach((cb) => cb(known.get(id) ?? null));
      }
      if (waiting.size) timer = setTimeout(flush, 30);
    });
}

/** The product's primary reel for a silent hover preview, or null (none / not a desktop). */
export function usePrimaryReelPreview(offerId: string | null | undefined): Preview {
  // the shared cache is read during render; an answer only re-renders the card
  const [, answered] = useState(0);
  useEffect(() => {
    if (!offerId || known.has(offerId) || !canHoverPreview()) return;
    let live = true;
    waiting.set(offerId, [...(waiting.get(offerId) ?? []), () => live && answered((n) => n + 1)]);
    if (!timer) timer = setTimeout(flush, 30);
    return () => {
      live = false;
    };
  }, [offerId]);
  return offerId ? (known.get(offerId) ?? null) : null;
}
