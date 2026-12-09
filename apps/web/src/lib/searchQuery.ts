"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";

// «تجربة البحث النصي وشاشة البحث الكبيرة»: the search screen's state IS the
// page URL (/search?q=...&audience=...&category=...) - a refresh, the back
// button and a shared link all show the same results. The filter parameter
// names are the listings' own (category, color, size, season, min_price,
// max_price, available, sort), so the two read the same way.
// Pure functions + a URL store; nothing here is sent to or kept on the
// server except the search request itself.

export type SearchAudience = "WOMEN" | "MEN" | "KIDS";
export type SearchSort = "relevance" | "newest" | "price-asc" | "price-desc" | "discounts";

export interface SearchState {
  q: string;
  audience: SearchAudience | "";
  category: string;
  colors: string[];
  sizes: string[];
  seasons: string[];
  minPrice: number | null;
  maxPrice: number | null;
  availableOnly: boolean;
  /** "" = the default (relevance with text, newest without). */
  sort: SearchSort | "";
}

export const EMPTY_SEARCH: SearchState = {
  q: "",
  audience: "",
  category: "",
  colors: [],
  sizes: [],
  seasons: [],
  minPrice: null,
  maxPrice: null,
  availableOnly: false,
  sort: "",
};

/** The API's own limit on the raw query (apps/api search-text.ts). */
export const MAX_QUERY_LENGTH = 100;
/** Suggestions start after this many characters. */
export const SUGGEST_MIN_CHARS = 2;

const AUDIENCES: readonly SearchAudience[] = ["WOMEN", "MEN", "KIDS"];
const SORTS: readonly SearchSort[] = ["relevance", "newest", "price-asc", "price-desc", "discounts"];
const CODE = /^[A-Z0-9_]{1,40}$/;

function codes(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((v) => v.trim()).filter((v) => CODE.test(v)))];
}

function price(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** The page URL's query string -> the search state (unknown values dropped). */
export function parseSearchState(search: string | URLSearchParams): SearchState {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  const audience = p.get("audience") ?? "";
  const sort = p.get("sort") ?? "";
  let minPrice = price(p.get("min_price"));
  let maxPrice = price(p.get("max_price"));
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) [minPrice, maxPrice] = [maxPrice, minPrice];
  return {
    q: (p.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH),
    audience: AUDIENCES.includes(audience as SearchAudience) ? (audience as SearchAudience) : "",
    category: codes(p.get("category"))[0] ?? "",
    colors: codes(p.get("color")),
    sizes: codes(p.get("size")),
    seasons: codes(p.get("season")),
    minPrice,
    maxPrice,
    availableOnly: p.get("available") === "1",
    sort: SORTS.includes(sort as SearchSort) ? (sort as SearchSort) : "",
  };
}

/** The search state -> the page URL's query string ("" when empty), stable order. */
export function searchStateToQuery(s: SearchState): string {
  const p = new URLSearchParams();
  if (s.q) p.set("q", s.q);
  if (s.audience) p.set("audience", s.audience);
  if (s.category) p.set("category", s.category);
  if (s.colors.length) p.set("color", s.colors.join(","));
  if (s.sizes.length) p.set("size", s.sizes.join(","));
  if (s.seasons.length) p.set("season", s.seasons.join(","));
  if (s.minPrice !== null) p.set("min_price", String(s.minPrice));
  if (s.maxPrice !== null) p.set("max_price", String(s.maxPrice));
  if (s.availableOnly) p.set("available", "1");
  if (s.sort) p.set("sort", s.sort);
  const text = p.toString();
  return text ? `?${text}` : "";
}

/** The search state -> GET /search/products parameters. */
export function searchStateToApi(s: SearchState, page: number, pageSize: number): string {
  const p = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (s.q) p.set("q", s.q);
  if (s.audience) p.set("audience", s.audience);
  if (s.category) p.set("category", s.category);
  if (s.colors.length) p.set("color", s.colors.join(","));
  if (s.sizes.length) p.set("size", s.sizes.join(","));
  if (s.seasons.length) p.set("season", s.seasons.join(","));
  if (s.minPrice !== null) p.set("min_price", String(s.minPrice));
  if (s.maxPrice !== null) p.set("max_price", String(s.maxPrice));
  if (s.availableOnly) p.set("available_only", "true");
  if (s.sort) p.set("sort", s.sort);
  return `/search/products?${p.toString()}`;
}

/** Whether the screen shows results (text, or a section / category chosen). */
export function showsResults(s: SearchState): boolean {
  return s.q !== "" || s.audience !== "" || s.category !== "";
}

/** How many drawer filters are set (colour / size / season / price / availability). */
export function drawerFilterCount(s: SearchState): number {
  return s.colors.length + s.sizes.length + s.seasons.length +
    (s.minPrice !== null || s.maxPrice !== null ? 1 : 0) + (s.availableOnly ? 1 : 0);
}

export function clearDrawer(s: SearchState): SearchState {
  return { ...s, colors: [], sizes: [], seasons: [], minPrice: null, maxPrice: null, availableOnly: false };
}

// --- the URL store (same pattern as useListingFilters) ---

const listeners = new Set<() => void>();
function notify() {
  listeners.forEach((l) => l());
}
if (typeof window !== "undefined") window.addEventListener("popstate", notify);

const urlStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => window.location.search,
  getServerSnapshot: () => "",
};

export function useSearchState() {
  const search = useSyncExternalStore(urlStore.subscribe, urlStore.getSnapshot, urlStore.getServerSnapshot);
  const state = useMemo(() => parseSearchState(search), [search]);
  /** A new history entry (back returns to the previous search). */
  const setState = useCallback((next: SearchState) => {
    const query = searchStateToQuery(next);
    if (query === window.location.search || (query === "" && window.location.search === "")) return;
    window.history.pushState(window.history.state, "", `${window.location.pathname}${query}`);
    notify();
  }, []);
  return { state, setState };
}

// --- «آخر عمليات البحث»: on THIS device only (localStorage), never sent ---

const RECENT_KEY = "via.search.recent";
export const RECENT_MAX = 6;

export function readRecentSearches(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function rememberSearch(q: string): string[] {
  const text = q.trim().slice(0, MAX_QUERY_LENGTH);
  if (!text || typeof window === "undefined") return readRecentSearches();
  const next = [text, ...readRecentSearches().filter((x) => x !== text)].slice(0, RECENT_MAX);
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // storage full or blocked: the search itself still works
  }
  return next;
}

export function clearRecentSearches(): void {
  try {
    window.localStorage.removeItem(RECENT_KEY);
  } catch {
    // nothing to clear
  }
}
