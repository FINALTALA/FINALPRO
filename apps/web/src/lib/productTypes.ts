// Phase 2: the unified product taxonomy on the client - one tree (group ->
// category -> product type) for every audience. Every label comes from
// GET /taxonomy in both languages; codes are the only identifiers.

import { searchKey } from "./offerWizard";
import type { KidsGender, ProductTypeNode, TaxonomyDto, TaxonomyOption } from "./taxonomy";

export type Audience = "WOMEN" | "MEN" | "KIDS";

/** A label in the page's language (Arabic when the English one is missing). */
export function labelOf(node: Pick<TaxonomyOption, "name_ar" | "name_en"> | null | undefined, lang: string): string {
  if (!node) return "";
  return lang === "en" ? node.name_en || node.name_ar : node.name_ar;
}

/** The product types sold for an audience, in taxonomy order. */
export function typesForAudience(tax: TaxonomyDto | null, audience: Audience | null | undefined): ProductTypeNode[] {
  if (!tax?.product_types || !audience) return [];
  return tax.product_types.filter((t) => t.audiences[audience]).sort((a, b) => a.sort_order - b.sort_order);
}

export function typeByCode(tax: TaxonomyDto | null, code: string | null | undefined): ProductTypeNode | null {
  if (!code) return null;
  return tax?.product_types?.find((t) => t.code === code) ?? null;
}

/**
 * The type a draft is: its own, else (saved before Phase 2 / opened from a
 * legacy category) the one type its legacy category unambiguously is.
 */
export function effectiveType(tax: TaxonomyDto | null, productType: string | null | undefined, category: string | null | undefined): ProductTypeNode | null {
  return typeByCode(tax, productType ?? (category ? tax?.legacy_types?.[category]?.type : null));
}

/** The legacy category a type is stored under for an audience. */
export function legacyCategoryOf(type: ProductTypeNode | null, audience: Audience | null | undefined): string | null {
  if (!type || !audience) return null;
  return type.audiences[audience] ?? null;
}

/** A kids gender the type can be, kept when still possible; one possible gender is taken by itself. */
export function kidsGenderFor(type: ProductTypeNode | null, current: KidsGender | null | undefined): KidsGender | null {
  if (!type || type.kids_genders.length === 0) return null;
  if (current && type.kids_genders.includes(current)) return current;
  return type.kids_genders.length === 1 ? type.kids_genders[0] : null;
}

const skeleton = (key: string) => key.replace(/[اوي\s]/g, "");

/**
 * Search in both languages, whatever the page language: the type's Arabic
 * and English names, its registered aliases (spellings, styles such as
 * «بومبر» / "bomber") and its category's and group's names. Loose Arabic
 * spelling is matched; the best matches (the type's own name) come first.
 */
export function searchTypes(tax: TaxonomyDto | null, list: ProductTypeNode[], query: string): ProductTypeNode[] {
  const q = searchKey(query);
  if (!q) return list;
  const qs = skeleton(q);
  const cat = new Map((tax?.product_categories ?? []).map((c) => [c.code, c]));
  const grp = new Map((tax?.groups ?? []).map((g) => [g.code, g]));
  const scored: { t: ProductTypeNode; score: number }[] = [];
  for (const t of list) {
    const own = [t.name_ar, t.name_en, ...t.aliases].map(searchKey);
    const parents = [cat.get(t.category), grp.get(t.group)].flatMap((n) => (n ? [n.name_ar, n.name_en] : [])).map(searchKey);
    const hit = (keys: string[]) => keys.some((k) => k.includes(q)) || (qs.length >= 2 && keys.some((k) => skeleton(k).includes(qs)));
    if (own.some((k) => k === q || k.startsWith(q))) scored.push({ t, score: 0 });
    else if (hit(own)) scored.push({ t, score: 1 });
    else if (hit(parents)) scored.push({ t, score: 2 });
  }
  return scored.sort((a, b) => a.score - b.score || a.t.sort_order - b.t.sort_order).map((x) => x.t);
}

/** The product categories (with the group) that hold at least one type for the audience. */
export function categoriesForAudience(tax: TaxonomyDto | null, audience: Audience) {
  const types = typesForAudience(tax, audience);
  const used = new Set(types.map((t) => t.category));
  return (tax?.product_categories ?? []).filter((c) => used.has(c.code)).sort((a, b) => a.sort_order - b.sort_order);
}

/** The category node a filter code belongs to (the code itself when it is a category; a type's own category). */
export function categoryOfNode(tax: TaxonomyDto | null, code: string): string | null {
  if (!code) return null;
  if (tax?.product_categories?.some((c) => c.code === code)) return code;
  return typeByCode(tax, code)?.category ?? null;
}
