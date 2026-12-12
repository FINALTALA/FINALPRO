/**
 * «تجربة البحث النصي»: the ONE text rule of the shopper's search - pure
 * functions, so the API and its tests share exactly the same behaviour.
 *
 * Conservative normalisation only (owner decision, 2026-12-09):
 *  - أ / إ / آ / ٱ -> ا ; ى -> ي (ة stays ة - never turned into ه);
 *  - tashkeel, Quranic marks and tatweel removed, invisible direction marks
 *    removed;
 *  - Arabic-Indic (٠-٩) and Eastern Arabic-Indic (۰-۹) digits -> 0-9;
 *  - Latin letters case-insensitive (NFKC first, so full-width letters and
 *    Arabic presentation forms become their ordinary letters);
 *  - every other character (punctuation, symbols) separates words.
 * No spelling correction, no synonyms, no stemming, no AI HERE: the category
 * synonyms live in category-terms.ts, the correction of a misspelled
 * category word in query-correction.ts.
 */

/** Longest raw query accepted (characters, before normalisation). */
export const MAX_RAW_QUERY_LENGTH = 100;
/** Longest normalised query used for matching. */
export const MAX_QUERY_LENGTH = 80;
/** A query must keep at least this many letters/digits once normalised. */
export const MIN_QUERY_CHARS = 2;
/** At most this many words of a query are matched. */
export const MAX_QUERY_TOKENS = 8;

const MARKS = /[ؐ-ًؚ-ٰٟۖ-ۭـ​-‏‪-‮⁦-⁩﻿]/g;
const NOT_WORD = /[^\p{L}\p{N}]+/gu;

function digit(offset: number) {
  return (ch: string) => String(ch.charCodeAt(0) - offset);
}

export function normalizeSearchText(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .normalize('NFKC')
    .replace(MARKS, '')
    .replace(/[آأإٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, digit(0x0660))
    .replace(/[۰-۹]/g, digit(0x06f0))
    .toLowerCase()
    .replace(NOT_WORD, ' ')
    .trim();
}

export interface ParsedQuery {
  /** The whole normalised query (words joined by one space). */
  text: string;
  /** Its words, unique, in order; one-letter words dropped when longer ones exist. */
  tokens: string[];
}

/**
 * The normalised query, or null when nothing searchable is left (fewer
 * than MIN_QUERY_CHARS letters/digits).
 */
export function parseSearchQuery(raw: string): ParsedQuery | null {
  const text = normalizeSearchText(raw).slice(0, MAX_QUERY_LENGTH).trim();
  if (text.replace(/ /g, '').length < MIN_QUERY_CHARS) return null;
  const words = [...new Set(text.split(' ').filter(Boolean))];
  const longer = words.filter((w) => w.length > 1);
  const tokens = (longer.length ? longer : words).slice(0, MAX_QUERY_TOKENS);
  return { text, tokens };
}

/** The normalised public text of one store product, by field group. */
export interface SearchFields {
  /** Product names: the offer's own titles and its canonical names. */
  names: string[];
  /** The governed brand (never the "no brand" sentinel). */
  brand: string;
  /** Taxonomy category, audience and season names. */
  classification: string;
  /** The product's colour names and their taxonomy families. */
  colors: string;
  /** Public specifications: specs text, template values, fabric words. */
  specs: string;
}

/**
 * The relevance tier of a product for a query (lower is better), or null
 * when it does not match:
 *  0 - a name equals the query;
 *  1 - a name starts with the query;
 *  2 - every word is in the names / brand;
 *  3 - every word is somewhere in the public text (category, colour, specs).
 */
export function matchTier(q: ParsedQuery, f: SearchFields): number | null {
  if (f.names.some((n) => n === q.text)) return 0;
  if (f.names.some((n) => n.startsWith(q.text))) return 1;
  const primary = `${f.names.join(' ')} ${f.brand}`;
  if (q.tokens.every((t) => primary.includes(t))) return 2;
  const all = `${primary} ${f.classification} ${f.colors} ${f.specs}`;
  if (q.tokens.every((t) => all.includes(t))) return 3;
  return null;
}

/** Normalises and joins several public values into one field. */
export function joinFields(values: (string | null | undefined)[]): string {
  return values
    .map((v) => normalizeSearchText(v))
    .filter(Boolean)
    .join(' ');
}
