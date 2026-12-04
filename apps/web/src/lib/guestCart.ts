"use client";

import { useSyncExternalStore } from "react";

/**
 * «سلة الزائرة» (2026-12-04): a visitor's cart, kept ONLY in this browser
 * (localStorage) - never on the server, never tied to an account, never on
 * another device. It holds nothing personal: the version id, its store id
 * (to group lines), the quantity she chose, and a copy of what the product
 * page showed (title, colour, size, price, picture, link) for display only.
 *
 * Nothing here is trusted: it holds no stock, and the price is only an
 * approximate total for her. Once she signs in, the lines are offered to
 * POST /cart/merge-guest, which sends ONLY the version id and quantity and
 * rebuilds everything on the server. Lines it refuses stay here, marked with
 * the reason, for her to see (never silently changed or dropped).
 */

export const GUEST_LINE_LIMIT = 10;
export const GUEST_CART_MAX_LINES = 20;
const KEY = "finalpro.guestCart.v1";
const CHANGED = "finalpro:guest-cart";

export type GuestRefusal = "NOT_AVAILABLE" | "SOLD_OUT" | "QUANTITY_NOT_AVAILABLE" | "LINE_LIMIT_EXCEEDED";

export interface GuestCartLine {
  offer_variant_id: string;
  vendor_id: string;
  quantity: number;
  added_at: string;
  /** what the product page showed when she added it - display only */
  display: {
    title_ar: string;
    title_en: string;
    store_name: string;
    color_name: string | null;
    size_label: string | null;
    unit_price: number | null;
    image_url: string | null;
    href: string;
  };
  /** set after a sign-in merge refused it (kept for her to see) */
  refused?: GuestRefusal | null;
}

interface Stored {
  v: 1;
  lines: GuestCartLine[];
}

const EMPTY: GuestCartLine[] = [];
let cache: { raw: string | null; lines: GuestCartLine[] } = { raw: null, lines: EMPTY };

function isLine(x: unknown): x is GuestCartLine {
  if (!x || typeof x !== "object") return false;
  const l = x as GuestCartLine;
  return (
    typeof l.offer_variant_id === "string" &&
    typeof l.vendor_id === "string" &&
    Number.isInteger(l.quantity) &&
    l.quantity >= 1 &&
    !!l.display &&
    typeof l.display.title_ar === "string"
  );
}

/** The lines in this browser (a malformed store reads as empty). */
export function readGuestCart(): GuestCartLine[] {
  if (typeof window === "undefined") return EMPTY;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    return EMPTY;
  }
  if (raw === cache.raw) return cache.lines;
  let lines: GuestCartLine[] = EMPTY;
  try {
    const parsed = raw ? (JSON.parse(raw) as Stored) : null;
    if (parsed && parsed.v === 1 && Array.isArray(parsed.lines)) lines = parsed.lines.filter(isLine).slice(0, GUEST_CART_MAX_LINES);
  } catch {
    lines = EMPTY;
  }
  cache = { raw, lines };
  return lines;
}

function write(lines: GuestCartLine[]) {
  try {
    if (lines.length === 0) window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, JSON.stringify({ v: 1, lines } satisfies Stored));
  } catch {
    /* storage full / blocked: nothing kept */
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGED, onChange);
  };
}

/** The visitor's cart, live (this tab and other tabs of this browser). */
export function useGuestCart(): GuestCartLine[] {
  return useSyncExternalStore(subscribe, readGuestCart, () => EMPTY);
}

export type GuestAddResult = "added" | "limit" | "full";

/**
 * Adds to the visitor's cart: the same version grows its one line, never
 * past 10 (a public limit, checked again by the server at sign-in).
 */
export function addGuestLine(line: Omit<GuestCartLine, "added_at" | "refused">): GuestAddResult {
  const lines = [...readGuestCart()];
  const i = lines.findIndex((l) => l.offer_variant_id === line.offer_variant_id);
  if (i >= 0) {
    const quantity = lines[i].quantity + line.quantity;
    if (quantity > GUEST_LINE_LIMIT) return "limit";
    lines[i] = { ...lines[i], quantity, display: line.display, refused: null };
  } else {
    if (line.quantity > GUEST_LINE_LIMIT) return "limit";
    if (lines.length >= GUEST_CART_MAX_LINES) return "full";
    lines.unshift({ ...line, added_at: new Date().toISOString(), refused: null });
  }
  write(lines);
  return "added";
}

/** A new quantity (1..10). A refused line keeps its mark until she asks to
 * try again (`keepRefused`); otherwise the change clears it. */
export function setGuestQuantity(offerVariantId: string, quantity: number, keepRefused = false) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > GUEST_LINE_LIMIT) return;
  write(readGuestCart().map((l) => (l.offer_variant_id === offerVariantId ? { ...l, quantity, refused: keepRefused ? l.refused : null } : l)));
}

export function removeGuestLine(offerVariantId: string) {
  write(readGuestCart().filter((l) => l.offer_variant_id !== offerVariantId));
}

/** Lines still to offer to the server (a refused one waits for her). */
export function pendingGuestLines(): GuestCartLine[] {
  return readGuestCart().filter((l) => !l.refused);
}

export function hasPendingGuestLines(): boolean {
  return pendingGuestLines().length > 0;
}

/** She asks to try a refused line again (e.g. after changing its quantity). */
export function retryGuestLine(offerVariantId: string) {
  write(readGuestCart().map((l) => (l.offer_variant_id === offerVariantId ? { ...l, refused: null } : l)));
}

export interface MergeAnswer {
  merged: { offer_variant_id: string; quantity: number; cart_item_id: string }[];
  not_added: { offer_variant_id: string; quantity: number; reason: GuestRefusal }[];
}

/**
 * After a CLEAR answer from the server: the merged lines leave this browser;
 * the refused ones stay, marked with their reason. Lines not in the answer
 * (added meanwhile in another tab) are left as they are.
 */
export function applyMergeAnswer(sent: GuestCartLine[], answer: MergeAnswer) {
  const sentQty = new Map(sent.map((l) => [l.offer_variant_id, l.quantity]));
  const merged = new Set(answer.merged.map((m) => m.offer_variant_id));
  const refused = new Map(answer.not_added.map((n) => [n.offer_variant_id, n.reason]));
  const next: GuestCartLine[] = [];
  for (const l of readGuestCart()) {
    if (merged.has(l.offer_variant_id)) {
      // more was added in another tab after this was sent: keep the extra
      const extra = l.quantity - (sentQty.get(l.offer_variant_id) ?? l.quantity);
      if (extra > 0) next.push({ ...l, quantity: extra });
      continue;
    }
    const reason = refused.get(l.offer_variant_id);
    next.push(reason ? { ...l, refused: reason } : l);
  }
  write(next);
}
