import { ApiError, apiFetch, authHeadersFor } from "./api";
import { reelScopeParams, type HomeScope } from "./homeDiscoveryScope";
import type { StoreOfferCardDto } from "@/components/StoreOfferCard";

// «ريلز المتجر» / «قصص المتجر» (2026-11-26). The API reads every file itself
// (mp4box for videos, the bytes for images); the checks here only give the
// owner an instant message before a long upload.

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001/api/v1";

export const MB = 1024 * 1024;
export const VIDEO_ACCEPT = "video/mp4";
export const STILL_ACCEPT = "image/jpeg,image/png,image/webp";
export const REEL_LIMITS = { maxBytes: 25 * MB, maxMs: 30_000 };
export const STORY_VIDEO_LIMITS = { maxBytes: 15 * MB, maxMs: 15_000 };
export const STILL_MAX_BYTES = 5 * MB;
/** A store reel shows 2..10 products (one product's video is added with the product). */
export const REEL_MIN_PRODUCTS = 2;
export const REEL_MAX_PRODUCTS = 10;

/** A product as a reel / story shows it (the store page's own card fields, or the owner's view). */
export interface MediaProduct {
  id: string;
  title_ar: string;
  title_en: string;
  image_url: string | null;
  min_price?: string | null;
  /** «صحة بطاقة المنتج v1»: the dearest variant in stock («₪X – ₪Y»). */
  max_price?: string | null;
  availability?: StoreOfferCardDto["availability"];
  /** Owner view only: OfferStatus. */
  status?: string;
}

export interface PublicReel {
  id: string;
  video_url: string;
  poster_url: string | null;
  width: number;
  height: number;
  duration_ms: number;
  published_at: string;
  products: (StoreOfferCardDto & MediaProduct)[];
}

export type ReelStatus = "DRAFT" | "PUBLISHED" | "HIDDEN";
export type ReelHiddenReason = "draft" | "hidden" | "no_published_product" | "store_unavailable";

export interface ReactionTotals {
  HEART: number;
  SPARKLES: number;
  FIRE: number;
  HEART_EYES: number;
}

export interface OwnerReel {
  id: string;
  video_url: string;
  poster_url: string | null;
  has_poster: boolean;
  width: number;
  height: number;
  duration_ms: number;
  status: ReelStatus;
  created_at: string;
  published_at: string | null;
  hidden_at: string | null;
  view_count: number;
  reactions?: ReactionTotals;
  shown_now: boolean;
  hidden_reason: ReelHiddenReason | null;
  /** «ريل قديم يحتاج ربطًا بالمنتج»: an older store reel with one product (link 2+, or convert). */
  needs_products?: boolean;
  products: MediaProduct[];
}

export function fetchPublicReels(slug: string) {
  return apiFetch<{ items: PublicReel[] }>(`/storefronts/${encodeURIComponent(slug)}/reels`, { auth: false });
}

/** After 2 s of playing. Signed in or not - the API keeps no name, only a total. */
export function recordReelView(slug: string, reelId: string) {
  return apiFetch<{ counted: boolean }>(`/storefronts/${encodeURIComponent(slug)}/reels/${reelId}/views`, { method: "POST" }).catch(() => null);
}

export function listOwnerReels(vendorId: string) {
  return apiFetch<{ items: OwnerReel[] }>(`/vendors/${vendorId}/reels`);
}

export function reelPickerProducts(vendorId: string, q: string) {
  return apiFetch<{ items: MediaProduct[] }>(`/vendors/${vendorId}/reels/products${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
}

export function setReelProducts(vendorId: string, reelId: string, offerIds: string[]) {
  return apiFetch(`/vendors/${vendorId}/reels/${reelId}/products`, { method: "PUT", body: { offer_ids: offerIds } });
}

export function publishReel(vendorId: string, reelId: string) {
  return apiFetch(`/vendors/${vendorId}/reels/${reelId}/publish`, { method: "POST" });
}

export function hideReel(vendorId: string, reelId: string) {
  return apiFetch(`/vendors/${vendorId}/reels/${reelId}/hide`, { method: "POST" });
}

/** «تحويله إلى فيديو للمنتج»: an older one-product store reel becomes that product's video. */
export function convertReelToProductVideo(vendorId: string, reelId: string) {
  return apiFetch<{ id: string; offer_id: string; is_primary: boolean }>(`/vendors/${vendorId}/reels/${reelId}/convert-to-product-video`, { method: "POST" });
}

export function deleteReel(vendorId: string, reelId: string) {
  return apiFetch(`/vendors/${vendorId}/reels/${reelId}`, { method: "DELETE" });
}

/** One multipart upload (field "file") to a workspace path; the API's error shape. */
export async function uploadMedia<T>(path: string, file: Blob, fileName = "file"): Promise<T> {
  const form = new FormData();
  form.append("file", file, fileName);
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, { method: "POST", headers: authHeadersFor(path), body: form });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "Network error");
  }
  const text = await res.text();
  let parsed: { error?: { code?: string; message?: string; details?: unknown[] } } = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // not JSON (a proxy page) - the status decides
  }
  if (!res.ok) {
    const code = parsed?.error?.code ?? (res.status === 413 ? "PAYLOAD_TOO_LARGE" : "UNKNOWN_ERROR");
    throw new ApiError(res.status, code, parsed?.error?.message ?? "Upload failed", parsed?.error?.details ?? []);
  }
  return parsed as T;
}

/**
 * The owner's own file of a draft / hidden item: the API needs her session
 * and workspace headers, which a <video src> cannot send - so it is read
 * once into a local object URL (revoke it when done).
 */
export async function ownerMediaObjectUrl(path: string): Promise<string> {
  const res = await fetch(`${API_BASE_URL}${path}`, { headers: authHeadersFor(path) });
  if (!res.ok) throw new ApiError(res.status, "MEDIA_NOT_AVAILABLE", "The file could not be read");
  return URL.createObjectURL(await res.blob());
}

export interface VideoMeta {
  durationMs: number;
  width: number;
  height: number;
}

/** What the browser can tell about a local video before uploading (null = it cannot play it). */
export function readVideoMeta(file: File): Promise<VideoMeta | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const done = (meta: VideoMeta | null) => {
      URL.revokeObjectURL(url);
      resolve(meta);
    };
    v.onloadedmetadata = () =>
      done(Number.isFinite(v.duration) ? { durationMs: Math.round(v.duration * 1000), width: v.videoWidth, height: v.videoHeight } : null);
    v.onerror = () => done(null);
    v.src = url;
  });
}

/**
 * A still for the card, taken by the owner's own browser from her local
 * file (no server video processing): the frame at ~0.5 s as a JPEG.
 */
export function captureVideoPoster(file: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "auto";
    v.muted = true;
    v.playsInline = true;
    const finish = (blob: Blob | null) => {
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    v.onloadeddata = () => {
      v.currentTime = Math.min(0.5, (v.duration || 1) / 2);
    };
    v.onseeked = () => {
      try {
        const scale = Math.min(1, 1080 / Math.max(v.videoWidth, v.videoHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(v.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(v.videoHeight * scale));
        canvas.getContext("2d")?.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => finish(b), "image/jpeg", 0.85);
      } catch {
        finish(null);
      }
    };
    v.onerror = () => finish(null);
    v.src = url;
  });
}

/**
 * An instant check of a local video against one use's limits: "VIDEO_NOT_SUPPORTED"
 * (one message for every refusal, as the API), or null. A video this browser
 * cannot read is left to the API, which decides by the file itself.
 */
export async function precheckVideo(file: File, limits: { maxBytes: number; maxMs: number }): Promise<string | null> {
  if (file.type && file.type !== "video/mp4") return "VIDEO_NOT_SUPPORTED";
  if (file.size > limits.maxBytes) return "VIDEO_NOT_SUPPORTED";
  const meta = await readVideoMeta(file);
  if (!meta) return null;
  if (meta.durationMs > limits.maxMs + 250 || meta.height <= meta.width) return "VIDEO_NOT_SUPPORTED";
  return null;
}

export function errorCode(err: unknown): string {
  return err instanceof ApiError ? err.code : "UNKNOWN_ERROR";
}

/** Seconds as «0:12». */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ------------------------------------------------------------ «قصص المتجر»

export interface PublicStory {
  id: string;
  media_type: "IMAGE" | "VIDEO";
  media_url: string;
  poster_url: string | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  published_at: string;
  expires_at: string;
  product: (StoreOfferCardDto & MediaProduct) | null;
}

export interface OwnerStory {
  id: string;
  media_type: "IMAGE" | "VIDEO";
  media_url: string;
  poster_url: string | null;
  status: "DRAFT" | "PUBLISHED" | "REMOVED";
  active: boolean;
  published_at: string | null;
  expires_at: string | null;
  view_count: number;
  reactions: ReactionTotals;
  product: { id: string; title_ar: string; title_en: string } | null;
}

export function fetchPublicStories(slug: string) {
  return apiFetch<{ items: PublicStory[] }>(`/storefronts/${encodeURIComponent(slug)}/stories`, { auth: false });
}

/** An image when opened, a video after 2 s. No name is kept - only a total. */
export function recordStoryView(slug: string, storyId: string) {
  return apiFetch<{ counted: boolean }>(`/storefronts/${encodeURIComponent(slug)}/stories/${storyId}/views`, { method: "POST" }).catch(() => null);
}

export function listOwnerStories(vendorId: string) {
  return apiFetch<{ items: OwnerStory[] }>(`/vendors/${vendorId}/stories`);
}

export function setStoryProduct(vendorId: string, storyId: string, offerId: string | null) {
  return apiFetch(`/vendors/${vendorId}/stories/${storyId}/product`, { method: "PUT", body: { offer_id: offerId } });
}

export function publishStory(vendorId: string, storyId: string) {
  return apiFetch(`/vendors/${vendorId}/stories/${storyId}/publish`, { method: "POST" });
}

/** A published story ends now (private 30 days); a draft is discarded. */
export function removeStory(vendorId: string, storyId: string) {
  return apiFetch(`/vendors/${vendorId}/stories/${storyId}/remove`, { method: "POST" });
}

// -------------------------------------------------- reactions and reports

export type ReactionEmoji = "HEART" | "SPARKLES" | "FIRE" | "HEART_EYES";
export const REACTIONS: { emoji: ReactionEmoji; glyph: string }[] = [
  { emoji: "HEART", glyph: "❤️" },
  { emoji: "SPARKLES", glyph: "✨" },
  { emoji: "FIRE", glyph: "🔥" },
  { emoji: "HEART_EYES", glyph: "😍" },
];

export type MediaKind = "reel" | "story";

export async function myReaction(kind: MediaKind, id: string): Promise<ReactionEmoji | null> {
  const r = await apiFetch<{ reels: Record<string, ReactionEmoji>; stories: Record<string, ReactionEmoji> }>(
    `/customers/me/content-reactions?${kind === "reel" ? "reels" : "stories"}=${id}`,
  );
  return (kind === "reel" ? r.reels[id] : r.stories[id]) ?? null;
}

export function setReaction(kind: MediaKind, id: string, emoji: ReactionEmoji | null) {
  const path = `/customers/me/${kind === "reel" ? "reels" : "stories"}/${id}/reaction`;
  return emoji ? apiFetch(path, { method: "PUT", body: { emoji } }) : apiFetch(path, { method: "DELETE" });
}

export type ReportReason = "INAPPROPRIATE" | "MISLEADING" | "COPYRIGHT" | "OTHER";
export const REPORT_REASONS: ReportReason[] = ["INAPPROPRIATE", "MISLEADING", "COPYRIGHT", "OTHER"];

export function reportContent(kind: MediaKind, id: string, reason: ReportReason, note: string) {
  return apiFetch(`/customers/me/content-reports`, {
    method: "POST",
    body: { [kind === "reel" ? "reel_id" : "story_id"]: id, reason, ...(note.trim() ? { note: note.trim() } : {}) },
  });
}

// ------------------------------------------- «ريلز المتجر» in the home discovery

export interface DiscoveryReel {
  id: string;
  video_url: string;
  poster_url: string | null;
  width: number;
  height: number;
  duration_ms: number;
  published_at: string;
  store: { slug: string; name: string; logo_url: string | null };
  products: (StoreOfferCardDto & MediaProduct & { canonical_product_id: string | null })[];
}

/**
 * The reels query for the home discovery's own filters: the scope through the
 * shared definition (lib/homeDiscoveryScope.ts) - matched on the reel's linked
 * public products -, the same discovery filter (trend / discounts) and
 * «أتابعه» (following); null when that selection has no reels (Following with
 * a scope is not supported for products either).
 */
export function discoveryReelsQuery(discovery: string, scope: HomeScope | null): string | null {
  const p = new URLSearchParams();
  // the reels' OWN linked products (audience / category), not the store segment
  reelScopeParams(scope, p);
  if (discovery === "following") {
    if (scope) return null;
    p.set("following", "1");
  }
  if (discovery === "trending" || discovery === "for-you") p.set("filter", "trend");
  if (discovery === "offers") p.set("filter", "discounts");
  return p.toString();
}

export function fetchDiscoveryReels(query: string) {
  return apiFetch<{ items: DiscoveryReel[] }>(`/discovery/reels${query ? `?${query}` : ""}`);
}
