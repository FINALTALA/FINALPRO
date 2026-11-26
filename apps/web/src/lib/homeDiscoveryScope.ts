// The home discovery's scope chips (نساء | رجال | أطفال | إكسسوارات | أحذية | حقائب) in the
// catalogue's OWN codes - one definition for its product query AND its store reels
// (2026-11-26). Category / audience codes are the taxonomy's (uppercase): the old
// lowercase `category=shoes|bags` was refused by the API (UNKNOWN_CATEGORY).
//
// - products (GET /discovery/all, unchanged rule): women / men / kids / accessories
//   = the store segment; shoes / bags = the product category;
// - store reels (GET /discovery/reels): always the reel's OWN linked products -
//   audience WOMEN / MEN / KIDS, category ACCESSORIES / SHOES / BAGS.

export const HOME_SCOPES = ["women", "men", "kids", "accessories", "shoes", "bags"] as const;
export type HomeScope = (typeof HOME_SCOPES)[number];

const SCOPE: Record<HomeScope, { segment?: string; audience?: string; category: string | null }> = {
  women: { segment: "women", audience: "WOMEN", category: null },
  men: { segment: "men", audience: "MEN", category: null },
  kids: { segment: "kids", audience: "KIDS", category: null },
  accessories: { segment: "accessories", category: "ACCESSORIES" },
  shoes: { category: "SHOES" },
  bags: { category: "BAGS" },
};

/** The product query's scope parameter (segment, or the taxonomy category). */
export function productScopeParams(scope: HomeScope | null, p: URLSearchParams): void {
  if (!scope) return;
  const s = SCOPE[scope];
  if (s.segment) p.set("segment", s.segment);
  else if (s.category) p.set("category", s.category);
}

/** The store reels' scope parameter: their linked products' audience or category. */
export function reelScopeParams(scope: HomeScope | null, p: URLSearchParams): void {
  if (!scope) return;
  const s = SCOPE[scope];
  if (s.audience) p.set("audience", s.audience);
  else if (s.category) p.set("category", s.category);
}

/** True when the product query of this scope is the taxonomy category (no store segment). */
export function scopeIsCategory(scope: HomeScope | null): boolean {
  return !!scope && !SCOPE[scope].segment;
}
