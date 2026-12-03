import type { ComparisonCardDto } from "./types";

/**
 * Phase 5: a listing card's stable identity - a shared product by its id,
 * a standalone offer card (no shared product) by its OFFER id. Used for
 * page merges, React keys and the favourite heart, so a standalone card is
 * never confused with another one (their canonical_product_id is null).
 * Kept free of React and runtime imports: unit-tested with `node --test`.
 */
export type CardIdentity = Pick<ComparisonCardDto, "canonical_product_id"> &
  Partial<Pick<ComparisonCardDto, "offer_id">>;

export function cardKeyOf(card: CardIdentity): string {
  return card.canonical_product_id ?? `offer:${card.offer_id ?? ""}`;
}

/** Appends a further page, dropping any card already shown (by card key). */
export function mergeCardPages<T extends CardIdentity>(before: T[], next: T[]): T[] {
  const seen = new Set(before.map(cardKeyOf));
  const added: T[] = [];
  for (const card of next) {
    const key = cardKeyOf(card);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(card);
  }
  return [...before, ...added];
}

/** What the heart needs from a favourites row (GET /favorites). */
export interface FavoriteRowIdentity {
  id: string;
  target_type: "PRODUCT" | "OFFER";
  /** PRODUCT: the product; OFFER: the public shared product its offer is
   *  linked to now, or null while the offer is standalone. */
  canonical_product_id: string | null;
  offer_id?: string | null;
}

/**
 * The card a favourite shows on, by card key: a PRODUCT favourite on its
 * product; an OFFER favourite on its offer's shared product while linked,
 * on its own standalone card otherwise - so the heart follows the offer
 * through a link and back through an unlink.
 */
export function favoriteRowKey(row: FavoriteRowIdentity): string | null {
  if (row.target_type === "PRODUCT") return row.canonical_product_id;
  return row.canonical_product_id ?? (row.offer_id ? `offer:${row.offer_id}` : null);
}

/** Every favourite that lights this card's heart (all are removed together). */
export function favoritesForCard<T extends FavoriteRowIdentity>(rows: T[], card: CardIdentity): T[] {
  const key = cardKeyOf(card);
  return rows.filter((row) => favoriteRowKey(row) === key);
}
