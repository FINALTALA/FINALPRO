import { BadRequestException, Injectable } from '@nestjs/common';
import { ProductAudience } from '../../generated/prisma/client';
import {
  compareKeys,
  DiscoveryBrowseService,
  ProductFacts,
  SortKey,
} from '../discovery/discovery-browse.service';
import {
  isOfferKey,
  StoreOfferCardsService,
} from '../discovery/store-offer-cards.service';
import { parseViaCode } from '../common/via-code.util';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIENCES,
  TaxonomyFilterCodes,
  TaxonomyService,
} from '../taxonomy/taxonomy.service';
import {
  categoryIntent,
  CategoryNames,
  categoryOwnTerms,
  categoryTerms,
} from './category-terms';
import { correctCategoryWords } from './query-correction';
import { SearchDoc, SearchIndexService } from './search-index.service';
import {
  matchTier,
  normalizeSearchText,
  ParsedQuery,
  parseSearchQuery,
} from './search-text';

export type SearchSort =
  'relevance' | 'newest' | 'price-asc' | 'price-desc' | 'discounts';
export const SEARCH_SORTS: SearchSort[] = [
  'relevance',
  'newest',
  'price-asc',
  'price-desc',
  'discounts',
];

export interface SearchProductsParams {
  /** null = no text: the filters alone (a category chosen from the screen). */
  query: ParsedQuery | null;
  /** The query as typed, for showing a corrected one in the shopper's own spelling. */
  rawQuery: string;
  codes: TaxonomyFilterCodes;
  minPrice: number | null;
  maxPrice: number | null;
  availableOnly: boolean;
  sort: SearchSort | null;
  page: number;
  pageSize: number;
}

/** Ranks of products outside the intent category start here (matchTier is 0-3). */
const INTENT_BAND = 10;
const MAX_TEXT_TIER = 3;
type CategoryIntentCodes = NonNullable<ReturnType<typeof categoryIntent>>;

/** How many suggestions of each kind while typing. */
const SUGGEST_PRODUCTS = 6;
/** matchTier 0-2: the whole name, a name prefix, or every word in the names or brand. */
const NAME_TIER_MAX = 2;
const SUGGEST_CATEGORIES = 4;
const SUGGEST_STORES = 3;

interface Hit {
  key: string;
  tier: number;
  docs: SearchDoc[];
}

/**
 * «تجربة البحث النصي وشاشة البحث الكبيرة»: the shopper's search over every
 * PUBLIC classified store product - a product linked to a canonical product
 * as its canonical (comparison) card, an unlinked one as its own store card
 * (the same two cards as discovery, built by the same services).
 *
 * Every filter holds for ONE store product (audience, category, season,
 * and colour + size together on one in-stock combination - the listings'
 * own rule), and the text must match that same product. Price, availability
 * and the discount order use the card's own facts (DiscoveryBrowseService /
 * StoreOfferCardsService), so a search card never disagrees with the card
 * shown anywhere else.
 *
 * Nothing about the shopper is read or kept: no search history on the
 * server, the same answer for a visitor and a signed-in shopper.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly index: SearchIndexService,
    private readonly taxonomy: TaxonomyService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly browse: DiscoveryBrowseService,
    private readonly offerCards: StoreOfferCardsService,
  ) {}

  /**
   * The rank of a product for the query (lower first), or null when it
   * does not match. With a category intent («فستان» = the category
   * «فساتين»), the products of that category come first (INTENT_BAND
   * apart): every one of them when the query is only the category name,
   * else those matching the query's other words; within a band, the text
   * tiers of matchTier.
   */
  private rankOf(
    query: ParsedQuery | null,
    intent: CategoryIntentCodes | null,
    doc: SearchDoc,
  ): number | null {
    if (!query) return 0;
    const tier = matchTier(query, doc.fields);
    if (!intent || !doc.categories.some((c) => intent.codes.has(c))) {
      return tier === null ? null : INTENT_BAND + tier;
    }
    if (tier !== null) return tier;
    if (!intent.rest) return MAX_TEXT_TIER;
    const restTier = matchTier(intent.rest, doc.fields);
    return restTier === null ? null : Math.max(restTier, 2);
  }

  /** The offers (of `docs`) with an in-stock combination of the chosen colour(s) and size(s). */
  private async colorSizeOffers(
    docs: SearchDoc[],
    codes: TaxonomyFilterCodes,
  ): Promise<Set<string> | null> {
    if (codes.colors.size === 0 && codes.sizes.size === 0) return null;
    if (docs.length === 0) return new Set();
    const variants = await this.prisma.offerVariant.findMany({
      where: {
        vendorOfferId: { in: docs.map((d) => d.offerId) },
        isCombination: true,
        ...(codes.colors.size ? { colorCode: { in: [...codes.colors] } } : {}),
        ...(codes.sizes.size ? { sizeCode: { in: [...codes.sizes] } } : {}),
      },
      select: { id: true, vendorId: true, vendorOfferId: true },
    });
    const available = await this.fulfilment.availableByVariant(variants);
    return new Set(
      variants
        .filter((v) => (available.get(v.id)?.total ?? 0) > 0)
        .map((v) => v.vendorOfferId),
    );
  }

  /**
   * The query with a misspelled category word corrected (query-correction.ts),
   * or null. Only when the corrected words do find a public product: an
   * unknown word, or a correction that would find nothing, leaves the
   * shopper's own query (and its honest empty result).
   */
  private async correct(
    raw: string,
    categories: CategoryNames[],
    all: SearchDoc[],
  ): Promise<{ query: ParsedQuery; text: string } | null> {
    const text = correctCategoryWords(raw, categories, (word) =>
      all.some((d) => matchTier(wordQuery(word), d.fields) !== null),
    );
    const corrected = text ? parseSearchQuery(text) : null;
    if (!text || !corrected) return null;
    const intent = categoryIntent(corrected, categories);
    const found = all.filter((d) => this.rankOf(corrected, intent, d) !== null);
    const live = await this.index.publicOnly(found.map((d) => d.offerId));
    return live.size > 0 ? { query: corrected, text } : null;
  }

  async products(p: SearchProductsParams) {
    // 0. an exact VIA code, before the text and before any correction: it
    // names ONE product (the filters do not apply). A code that names no
    // public product goes on as ordinary text - the answer never says
    // whether it is unknown or hidden.
    const code = parseViaCode(p.rawQuery);
    const codeMatch = code ? await this.index.publicByCode(code) : null;
    if (codeMatch) {
      return {
        code_match: codeMatch,
        total: 0,
        page: 1,
        page_size: p.pageSize,
        has_more: false,
        sort: p.sort ?? 'relevance',
        corrected_query: null,
        items: [],
        category_counts: {},
        audience_counts: {},
        category_intent: [],
      };
    }
    const all = await this.index.docs();
    const t = await this.taxonomy.get();
    const correction = p.query
      ? await this.correct(p.rawQuery, t.categories, all)
      : null;
    const query = correction?.query ?? p.query;
    const intent = query ? categoryIntent(query, t.categories) : null;
    // 1. the text (cached public text), 2. public right now (live).
    const tiers = new Map<string, number>();
    const textMatched: SearchDoc[] = [];
    for (const doc of all) {
      const tier = this.rankOf(query, intent, doc);
      if (tier === null) continue;
      tiers.set(doc.offerId, tier);
      textMatched.push(doc);
    }
    const live = await this.index.publicOnly(textMatched.map((d) => d.offerId));
    const docs = textMatched.filter((d) => live.has(d.offerId));

    // 3. the filters on one store product.
    const { codes } = p;
    const colorSize = await this.colorSizeOffers(docs, codes);
    const passes = (d: SearchDoc, skip: 'category' | 'audience' | null) =>
      (skip === 'audience' ||
        codes.audiences.size === 0 ||
        d.audiences.some((a) => codes.audiences.has(a))) &&
      (skip === 'category' ||
        codes.categories.size === 0 ||
        d.categories.some((c) => codes.categories.has(c))) &&
      (codes.seasons.size === 0 ||
        (d.season !== null && codes.seasons.has(d.season))) &&
      (colorSize === null || colorSize.has(d.offerId));

    const group = (skip: 'category' | 'audience' | null) => {
      const hits = new Map<string, Hit>();
      for (const d of docs) {
        if (!passes(d, skip)) continue;
        const tier = tiers.get(d.offerId)!;
        const hit = hits.get(d.key);
        if (hit) {
          hit.tier = Math.min(hit.tier, tier);
          hit.docs.push(d);
        } else {
          hits.set(d.key, { key: d.key, tier, docs: [d] });
        }
      }
      return hits;
    };
    const full = group(null);
    const noCategory = group('category');
    const noAudience = group('audience');

    // 4. the card facts (price, availability, discount) of every key involved.
    const keys = new Set([
      ...full.keys(),
      ...noCategory.keys(),
      ...noAudience.keys(),
    ]);
    const facts = await this.facts([...keys]);
    const keep = (hits: Map<string, Hit>) =>
      [...hits.values()].filter((h) => {
        const f = facts.get(h.key);
        return (
          f !== undefined &&
          (p.minPrice === null || f.sortPrice >= p.minPrice) &&
          (p.maxPrice === null || f.sortPrice <= p.maxPrice) &&
          (!p.availableOnly || f.availableOfferCount > 0)
        );
      });

    // 5. the order.
    const sort: SearchSort = p.sort ?? (p.query ? 'relevance' : 'newest');
    const keyOf = (h: Hit): SortKey => {
      const f = facts.get(h.key)!;
      const newest: SortKey = [-f.addedAt];
      const order: SortKey =
        sort === 'relevance'
          ? [h.tier, f.availableOfferCount > 0 ? 0 : 1, ...newest]
          : sort === 'price-asc'
            ? [f.sortPrice, ...newest]
            : sort === 'price-desc'
              ? [-f.sortPrice, ...newest]
              : sort === 'discounts'
                ? [-f.discountedStoreCount, f.sortPrice, ...newest]
                : newest;
      return [...order, h.key];
    };
    const ordered = keep(full)
      .map((h) => ({ h, k: keyOf(h) }))
      .sort((a, b) => compareKeys(a.k, b.k))
      .map((row) => row.h.key);
    const start = (p.page - 1) * p.pageSize;
    const pageKeys = ordered.slice(start, start + p.pageSize);
    const items = await this.browse.cardsFor(pageKeys);

    return {
      code_match: null,
      total: ordered.length,
      page: p.page,
      page_size: p.pageSize,
      has_more: start + p.pageSize < ordered.length,
      sort,
      // «فستان» when the shopper typed «فسطان» and the results are for «فستان»
      corrected_query: correction?.text ?? null,
      items,
      category_counts: await this.categoryCounts(keep(noCategory), codes),
      audience_counts: this.audienceCounts(keep(noAudience), codes),
      // The categories the query names, in taxonomy order (public names only).
      category_intent: intent
        ? t.categories
            .filter((c) => intent.codes.has(c.code))
            .map((c) => ({
              code: c.code,
              name_ar: c.nameAr,
              name_en: c.nameEn,
              audiences: c.audiences,
            }))
        : [],
    };
  }

  /** Card facts by listing key (canonical + unlinked store products). */
  private async facts(keys: string[]): Promise<Map<string, ProductFacts>> {
    const canonical = keys.filter((k) => !isOfferKey(k));
    const offers = keys.filter(isOfferKey);
    const [a, b] = await Promise.all([
      this.browse.factsFor(canonical),
      this.offerCards.facts(offers),
    ]);
    return new Map([...a, ...b].map((f) => [f.id, f]));
  }

  /**
   * Products per taxonomy category, with every filter but the category one
   * (a facet never narrows its own options). Only the categories of the
   * chosen audience(s), when one is chosen.
   */
  private async categoryCounts(
    hits: Hit[],
    codes: TaxonomyFilterCodes,
  ): Promise<Record<string, number>> {
    const t = await this.taxonomy.get();
    const allowed = new Set(
      [...t.categoryAudiences.entries()]
        .filter(
          ([, audiences]) =>
            codes.audiences.size === 0 ||
            [...audiences].some((a) => codes.audiences.has(a)),
        )
        .map(([code]) => code),
    );
    const counts: Record<string, number> = {};
    for (const hit of hits) {
      const own = new Set(
        hit.docs
          .filter(
            (d) =>
              codes.audiences.size === 0 ||
              d.audiences.some((a) => codes.audiences.has(a)),
          )
          .flatMap((d) => d.categories),
      );
      for (const code of own) {
        if (allowed.has(code)) counts[code] = (counts[code] ?? 0) + 1;
      }
    }
    return counts;
  }

  /** Products per audience, with every filter but the audience one. */
  private audienceCounts(
    hits: Hit[],
    codes: TaxonomyFilterCodes,
  ): Record<string, number> {
    const counts: Record<string, number> = Object.fromEntries(
      AUDIENCES.map((a) => [a.code, 0]),
    );
    for (const hit of hits) {
      const own = new Set<ProductAudience>(
        hit.docs
          .filter(
            (d) =>
              codes.categories.size === 0 ||
              d.categories.some((c) => codes.categories.has(c)),
          )
          .flatMap((d) => d.audiences),
      );
      for (const a of own) counts[a] += 1;
    }
    return counts;
  }

  /**
   * GET /search/suggest: light suggestions while typing - product names,
   * categories (with their audience) and stores. Empty lists for a query
   * too short to search.
   */
  async suggest(query: ParsedQuery | null) {
    if (!query) return { products: [], categories: [], stores: [] };
    const all = await this.index.docs();
    const ranked = all
      .map((doc) => ({ doc, tier: matchTier(query, doc.fields) }))
      .filter((x): x is { doc: SearchDoc; tier: number } => x.tier !== null)
      .sort(
        (a, b) =>
          a.tier - b.tier ||
          b.doc.createdAt - a.doc.createdAt ||
          (a.doc.offerId < b.doc.offerId ? -1 : 1),
      )
      .slice(0, 60);
    const live = await this.index.publicOnly(ranked.map((x) => x.doc.offerId));
    const products: { name_ar: string; name_en: string | null }[] = [];
    const seen = new Set<string>();
    // A suggestion reads as a name completion: only names (and the brand)
    // matching; a product found through its specs or colour stays in the
    // full results.
    for (const { doc, tier } of ranked) {
      if (tier > NAME_TIER_MAX) break;
      if (!live.has(doc.offerId)) continue;
      const id = normalizeSearchText(doc.nameAr);
      if (seen.has(id)) continue;
      seen.add(id);
      products.push({ name_ar: doc.nameAr, name_en: doc.nameEn });
      if (products.length >= SUGGEST_PRODUCTS) break;
    }

    // Category + audience pairs the query names - by the category's own
    // names or their singular («فستان»), alone or with the audience's name
    // («فساتين نساء») - that hold a searchable product (the taxonomy is
    // public; a pair that emptied a few seconds ago only leads to the
    // honest «no results» screen). The strongest first: the query is the
    // name, then a name starts with it, then every word is found.
    const t = await this.taxonomy.get();
    const present = new Set<string>();
    for (const d of all) {
      for (const c of d.categories) {
        for (const a of d.audiences) present.add(`${c}|${a}`);
      }
    }
    const intent = categoryIntent(query, t.categories);
    const matched: {
      rank: number;
      order: number;
      item: {
        code: string;
        audience: ProductAudience;
        name_ar: string;
        name_en: string;
        audience_name_ar: string;
        audience_name_en: string;
      };
    }[] = [];
    t.categories.forEach((c, order) => {
      const terms = categoryTerms(c);
      const ownNames = categoryOwnTerms(c).join(' ');
      for (const a of AUDIENCES) {
        if (
          !c.audiences.includes(a.code) ||
          !present.has(`${c.code}|${a.code}`)
        )
          continue;
        const audience = normalizeSearchText(`${a.nameAr} ${a.nameEn}`);
        let rank: number | null = null;
        if (intent?.codes.has(c.code)) {
          // the other words, if any, must name this audience
          rank =
            !intent.rest ||
            intent.rest.tokens.every((tok) => audience.includes(tok))
              ? 0
              : null;
        } else if (terms.some((term) => term.startsWith(query.text))) {
          rank = 1;
        } else {
          const text = `${ownNames} ${audience}`;
          if (query.tokens.every((tok) => text.includes(tok))) rank = 2;
        }
        if (rank === null) continue;
        matched.push({
          rank,
          order,
          item: {
            code: c.code,
            audience: a.code,
            name_ar: c.nameAr,
            name_en: c.nameEn,
            audience_name_ar: a.nameAr,
            audience_name_en: a.nameEn,
          },
        });
      }
    });
    const categories = matched
      .sort((x, y) => x.rank - y.rank || x.order - y.order)
      .map((x) => x.item);

    return {
      products,
      categories: categories.slice(0, SUGGEST_CATEGORIES),
      stores: await this.stores(query, SUGGEST_STORES),
    };
  }

  /**
   * GET /search/stores: stores whose PUBLIC name (the display name, or the
   * legal name only when the store shows no other) holds every word -
   * published, ACTIVE stores that can sell now only. Exact, then
   * starts-with, then the rest; never a store's bio, phone or address.
   */
  async stores(query: ParsedQuery | null, limit: number) {
    if (!query) return [];
    const vendors = await this.prisma.vendor.findMany({
      where: { storefrontPublished: true, status: 'ACTIVE' },
      select: {
        id: true,
        slug: true,
        displayName: true,
        legalName: true,
        logoUrl: true,
      },
    });
    const ranked = vendors
      .map((v) => {
        const name = v.displayName ?? v.legalName;
        const n = normalizeSearchText(name);
        const tier =
          n === query.text
            ? 0
            : n.startsWith(query.text)
              ? 1
              : query.tokens.every((tok) => n.includes(tok))
                ? 2
                : null;
        return { v, name, n, tier };
      })
      .filter((x) => x.tier !== null);
    const sellable = await this.fulfilment.purchasableVendorIds(
      ranked.map((x) => x.v.id),
    );
    return ranked
      .filter((x) => sellable.has(x.v.id))
      .sort((a, b) => a.tier! - b.tier! || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0))
      .slice(0, limit)
      .map((x) => ({
        slug: x.v.slug,
        display_name: x.name,
        logo_url: x.v.logoUrl,
      }));
  }
}

/** One normalised word as a query. */
function wordQuery(word: string): ParsedQuery {
  return { text: word, tokens: [word] };
}

/** The query parameter as text, or a 400 for anything else (e.g. a repeated parameter). */
export function textParam(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') return raw;
  throw new BadRequestException({
    code: 'INVALID_PARAMETER',
    message: `${name} must be given once, as text`,
  });
}

export { parseSearchQuery };
