import type { CountedWomenCategory } from "@/components/women/WomenCategorySection";
import type { ListingFilterOptions } from "@/components/women/WomenDiscoverySection";
import { categoryCodeForSlug, sizeGroupFor, type ListingAudience } from "./discoveryFilters";
import { KIDS_CATEGORIES } from "./kidsCategories";
import { MEN_CATEGORIES } from "./menCategories";
import { categoriesForAudience, categoryOfNode, labelOf, typesForAudience } from "./productTypes";
import type { TaxonomyDto } from "./taxonomy";
import type { Lang } from "./i18n";
import { pickText, sizeName } from "./localized";
import { WOMEN_CATEGORIES, type WomenCategory } from "./womenCategories";

// The category circles and sidebar of each listing. Phase 2: they are the
// unified taxonomy's categories that hold a product type for the audience -
// one tree, never a women's / men's / kids' copy - named in the page's
// language from GET /taxonomy. The per-page lists only contribute the
// images, matched through the legacy category a type is stored under.

const ART: Record<ListingAudience, WomenCategory[]> = {
  WOMEN: WOMEN_CATEGORIES,
  MEN: MEN_CATEGORIES,
  KIDS: KIDS_CATEGORIES,
};

const imagesByCode = (Object.keys(ART) as ListingAudience[]).reduce(
  (all, audience) => ({
    ...all,
    [audience]: new Map(ART[audience].map((item) => [categoryCodeForSlug(item.slug), item.image])),
  }),
  {} as Record<ListingAudience, Map<string, string | undefined>>,
);

/**
 * The audience's types - on /kids with a gender chosen, only types made for
 * it or for both (girls = girls + unisex, boys = boys + unisex): a boys'
 * listing never offers hijabs or hair accessories, a girls' one never ties.
 */
function listingTypes(taxonomy: TaxonomyDto, audience: ListingAudience, kidsGenders: string[]) {
  const types = typesForAudience(taxonomy, audience);
  if (audience !== "KIDS" || kidsGenders.length === 0) return types;
  const wanted = new Set<string>([...kidsGenders, "UNISEX"]);
  return types.filter((t) => t.kids_genders.some((g) => wanted.has(g)));
}

/**
 * Categories a department does not show as a tile (display only - the
 * taxonomy, the products and the merchant's choices are unchanged).
 */
const HIDDEN_IN: Record<ListingAudience, ReadonlySet<string>> = {
  WOMEN: new Set(["JUMPSUITS", "LINGERIE", "SCARVES"]),
  MEN: new Set(["SCARVES", "HIJABS", "TIGHTS_WEAR"]),
  KIDS: new Set(["PRAYER_WEAR", "THOBES", "JALABIYAS", "HIJABS", "SCARVES", "JUMPSUITS"]),
};

export function listingCategories(
  audience: ListingAudience,
  taxonomy: TaxonomyDto | null,
  counts: Record<string, number> | null,
  lang: Lang = "ar",
  kidsGenders: string[] = [],
): CountedWomenCategory[] {
  if (!taxonomy) return [];
  const types = listingTypes(taxonomy, audience, kidsGenders);
  const shown = new Set(types.map((t) => t.category).filter((c) => !HIDDEN_IN[audience].has(c)));
  return categoriesForAudience(taxonomy, audience).filter((c) => shown.has(c.code)).map((category) => {
    // the first of its types (in taxonomy order) whose legacy category has a picture here
    const image = types
      .filter((t) => t.category === category.code)
      .map((t) => imagesByCode[audience].get(t.audiences[audience] ?? ""))
      .find(Boolean);
    return {
      slug: category.code,
      label: labelOf(category, lang),
      image,
      count: counts?.[category.code] ?? 0,
    };
  });
}

/**
 * Phase 3: the sizes a listing section filters by - a footwear section
 * (shoes, sneakers...) EU shoe sizes, adults and children alike; any other
 * section the department's sizes (age sizes on /kids; the age groups stay
 * their own filter).
 */
export function sectionSizeGroup(audience: ListingAudience, taxonomy: TaxonomyDto | null, section: string): "ADULT" | "KIDS_AGE" | "SHOE" {
  const sectionTypes = section && taxonomy
    ? (taxonomy.product_types ?? []).filter((t) => t.code === section || t.category === section || t.group === section)
    : [];
  const footwear = sectionTypes.length > 0 && sectionTypes.every((t) => t.size_kind === "FOOTWEAR");
  return footwear ? "SHOE" : sizeGroupFor(audience);
}

/**
 * Phase 3: the chosen sizes that belong to the (new) section's size group -
 * shoe sizes and clothing sizes are never applied together (moving from
 * shoes to dresses drops the shoe sizes, and back).
 */
export function withSectionSizes<T extends { category: string; sizes: string[] }>(audience: ListingAudience, taxonomy: TaxonomyDto | null, filters: T): T {
  if (!taxonomy || filters.sizes.length === 0) return filters;
  const group = sectionSizeGroup(audience, taxonomy, filters.category);
  const groupOf = new Map(taxonomy.sizes.map((s) => [s.code, s.group]));
  const sizes = filters.sizes.filter((code) => groupOf.get(code) === group || code === "ONE_SIZE");
  return sizes.length === filters.sizes.length ? filters : { ...filters, sizes };
}

/**
 * The filter drawer's options for a listing, in taxonomy order and the
 * page's language: colours; the audience's sizes (age sizes on /kids);
 * seasons; Phase 2 - the product types of the selected section's category,
 * and on /kids the gender (girls / boys / unisex) and the age groups.
 */
export function listingFilterOptions(
  audience: ListingAudience,
  taxonomy: TaxonomyDto | null,
  lang: Lang = "ar",
  section = "",
  kidsGenders: string[] = [],
): ListingFilterOptions {
  if (!taxonomy) return { colors: [], sizes: [], seasons: [], types: [], typesCategory: "", kidsGenders: [], ageGroups: [] };
  const byOrder = <T extends { sort_order: number }>(list: T[]) =>
    [...list].sort((a, b) => a.sort_order - b.sort_order);
  const category = categoryOfNode(taxonomy, section);
  const group = sectionSizeGroup(audience, taxonomy, section);
  return {
    colors: byOrder(taxonomy.colors).map((c) => ({ code: c.code, label: pickText(lang, c.name_en, c.name_ar), hex: c.hex })),
    sizes: byOrder(taxonomy.sizes.filter((s) => s.group === group)).map((s) => ({ code: s.code, label: sizeName(s.code, s.label, lang) ?? s.label })),
    seasons: byOrder(taxonomy.seasons).map((s) => ({ code: s.code, label: pickText(lang, s.name_en, s.name_ar) })),
    // only the types of the chosen category (none chosen: no type filter)
    types: category && !HIDDEN_IN[audience].has(category)
      ? listingTypes(taxonomy, audience, kidsGenders)
          .filter((t) => t.category === category)
          .map((t) => ({ code: t.code, label: labelOf(t, lang) }))
      : [],
    typesCategory: category ?? "",
    kidsGenders: audience === "KIDS" ? byOrder(taxonomy.kids_genders ?? []).map((g) => ({ code: g.code, label: labelOf(g, lang) })) : [],
    ageGroups: audience === "KIDS" ? byOrder(taxonomy.age_groups ?? []).map((a) => ({ code: a.code, label: labelOf(a, lang) })) : [],
  };
}
