import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import {
  clampInt,
  parseBoolean,
  parseEnum,
  parsePrice,
} from '../discovery/discovery-filters';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import {
  MAX_RAW_QUERY_LENGTH,
  ParsedQuery,
  parseSearchQuery,
} from './search-text';
import {
  SEARCH_SORTS,
  SearchService,
  SearchSort,
  textParam,
} from './search.service';

const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 48;
/** A relevance list is read from the top: deeper pages are refused, not served slowly. */
const MAX_PAGE = 50;
const MAX_STORES = 12;

/**
 * «تجربة البحث النصي وشاشة البحث الكبيرة» - public, for a visitor and a
 * signed-in shopper alike (no session is read, nothing is recorded):
 *  GET /search/products  results + filters + order + facet counts; an exact
 *                        VIA ID / VIA Variant ID answers with `code_match`
 *  GET /search/suggest   light suggestions while typing
 *  GET /search/stores    public stores whose name matches
 * Every input is checked here: the query's length, the taxonomy codes
 * (unknown codes are refused, never trusted), the price, the order.
 */
@Controller('search')
export class SearchController {
  constructor(
    private readonly search: SearchService,
    private readonly taxonomy: TaxonomyService,
  ) {}

  /** The raw `q`: at most MAX_RAW_QUERY_LENGTH characters. */
  private rawQuery(raw: unknown): string {
    const q = (textParam(raw, 'q') ?? '').trim();
    if (q.length > MAX_RAW_QUERY_LENGTH) {
      throw new BadRequestException({
        code: 'QUERY_TOO_LONG',
        message: `q must be at most ${MAX_RAW_QUERY_LENGTH} characters`,
      });
    }
    return q;
  }

  @Get('products')
  async products(@Query() query: Record<string, unknown>) {
    const raw = this.rawQuery(query.q);
    let parsed: ParsedQuery | null = null;
    if (raw) {
      parsed = parseSearchQuery(raw);
      if (!parsed) {
        throw new BadRequestException({
          code: 'QUERY_TOO_SHORT',
          message: 'q must hold at least 2 letters or digits',
        });
      }
    }
    const codes = await this.taxonomy.parseFilterCodes({
      audience: textParam(query.audience, 'audience'),
      category: textParam(query.category, 'category'),
      season: textParam(query.season, 'season'),
      color: textParam(query.color, 'color'),
      size: textParam(query.size, 'size'),
    });
    const minPrice = parsePrice(
      textParam(query.min_price, 'min_price'),
      'min_price',
    );
    const maxPrice = parsePrice(
      textParam(query.max_price, 'max_price'),
      'max_price',
    );
    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
      throw new BadRequestException({
        code: 'INVALID_PRICE_FILTER',
        message: 'min_price must not exceed max_price',
      });
    }
    const sort = parseEnum<SearchSort>(
      textParam(query.sort, 'sort'),
      SEARCH_SORTS,
      'sort',
    );
    const pageRaw = textParam(query.page, 'page');
    const page = clampInt(pageRaw, 1, 1, Number.MAX_SAFE_INTEGER);
    if (page > MAX_PAGE) {
      throw new BadRequestException({
        code: 'INVALID_PAGE',
        message: `page must be at most ${MAX_PAGE}`,
      });
    }
    return this.search.products({
      query: parsed,
      rawQuery: raw,
      codes,
      minPrice,
      maxPrice,
      availableOnly: parseBoolean(
        textParam(query.available_only, 'available_only'),
        'available_only',
      ),
      sort,
      page,
      pageSize: clampInt(
        textParam(query.page_size, 'page_size'),
        DEFAULT_PAGE_SIZE,
        1,
        MAX_PAGE_SIZE,
      ),
    });
  }

  @Get('suggest')
  async suggest(@Query() query: Record<string, unknown>) {
    const raw = this.rawQuery(query.q);
    return this.search.suggest(raw ? parseSearchQuery(raw) : null);
  }

  @Get('stores')
  async stores(@Query() query: Record<string, unknown>) {
    const raw = this.rawQuery(query.q);
    const limit = clampInt(textParam(query.limit, 'limit'), 6, 1, MAX_STORES);
    return {
      items: await this.search.stores(
        raw ? parseSearchQuery(raw) : null,
        limit,
      ),
    };
  }
}
