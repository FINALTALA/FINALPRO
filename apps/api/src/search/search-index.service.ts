import { Injectable } from '@nestjs/common';
import { Prisma, ProductAudience } from '../../generated/prisma/client';
import { ViaCode } from '../common/via-code.util';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { OFFER_OF_PUBLIC_CANONICALS } from '../matching/public-canonical-product';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIENCES,
  SEASONS,
  TaxonomyService,
} from '../taxonomy/taxonomy.service';
import { compositionWords, templateSpecWords } from './public-spec-words';
import { joinFields, normalizeSearchText, SearchFields } from './search-text';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';

/** One public store product as the search sees it. */
export interface SearchDoc {
  offerId: string;
  vendorId: string;
  /** The listing key: the canonical product id, or `offer:<id>` (unlinked). */
  key: string;
  linked: boolean;
  createdAt: number;
  audiences: ProductAudience[];
  categories: string[];
  season: string | null;
  /** Display names for suggestions (Arabic, English). */
  nameAr: string;
  nameEn: string | null;
  fields: SearchFields;
}

/** Where an exact VIA code leads: the product in its own store. */
export interface CodeMatch {
  kind: ViaCode['kind'];
  store_slug: string;
  offer_id: string;
  /** A version's colour and size, as the product page's address takes them. */
  color: string | null;
  size: string | null;
}

/**
 * What a product needs to be searchable at all - the public listing rule
 * plus the classification: ACTIVE (never a draft, paused or archived
 * product), classified (taxonomy version, >= 1 audience, >= 1 category),
 * of a published, ACTIVE store. The store's subscription is checked on top
 * of this, live, by SearchIndexService.publicOnly().
 */
const INDEXED_OFFER: Prisma.VendorOfferWhereInput = {
  status: 'ACTIVE',
  taxonomyVersion: { not: null },
  audiences: { some: {} },
  categories: { some: {} },
  vendor: { storefrontPublished: true, status: 'ACTIVE' },
};

/**
 * VIA phase 2C: the live rule adds "not under a platform hold". The cached
 * text index (load) is built WITHOUT it, so a held product's text may match
 * but publicOnly() - read live on every search and suggestion - never lets
 * it show; a hold and a restore therefore apply on the very next request,
 * whatever the cache's age, and on every API process.
 */
export const SEARCHABLE_OFFER: Prisma.VendorOfferWhereInput = {
  ...INDEXED_OFFER,
  ...OFFER_NOT_HELD,
};

const DEFAULT_TTL_MS = 30_000;

/**
 * «تجربة البحث النصي»: the normalised public text of every searchable store
 * product, kept in memory for a short time (SEARCH_INDEX_TTL_MS, default
 * 30 s) so typing suggestions never reload the whole catalogue.
 *
 * Only PUBLIC text is read: titles, the canonical names, the governed
 * brand, the taxonomy category / audience / season names, colour names,
 * and the specifications the product page shows (specs text, template
 * values in words, fabric words). Never the SKU, a barcode, an internal
 * identifier, a note, the admin's model name or any store-private field.
 *
 * The cached text only decides WHAT MATCHES; whether a product may be
 * shown is always re-checked live (publicOnly) - a product paused, archived
 * or of a store unpublished / suspended / out of subscription a second ago
 * never shows, whatever the cache still holds.
 */
@Injectable()
export class SearchIndexService {
  private cache: { at: number; docs: SearchDoc[] } | null = null;
  private loading: Promise<SearchDoc[]> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly taxonomy: TaxonomyService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  private ttl(): number {
    const raw = Number(process.env.SEARCH_INDEX_TTL_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TTL_MS;
  }

  async docs(): Promise<SearchDoc[]> {
    const ttl = this.ttl();
    if (this.cache && Date.now() - this.cache.at < ttl) return this.cache.docs;
    if (!this.loading) {
      this.loading = this.load()
        .then((docs) => {
          this.cache = { at: Date.now(), docs };
          return docs;
        })
        .finally(() => {
          this.loading = null;
        });
    }
    return this.loading;
  }

  private async load(): Promise<SearchDoc[]> {
    const t = await this.taxonomy.get();
    const category = new Map(t.categories.map((c) => [c.code, c]));
    const color = new Map(t.colors.map((c) => [c.code, c]));
    const audienceName = new Map(AUDIENCES.map((a) => [a.code, a]));
    const seasonName = new Map(SEASONS.map((s) => [s.code, s]));

    const offers = await this.prisma.vendorOffer.findMany({
      // Not SEARCHABLE_OFFER: the hold is applied live (see above).
      where: INDEXED_OFFER,
      select: {
        id: true,
        vendorId: true,
        canonicalProductId: true,
        createdAt: true,
        titleAr: true,
        titleEn: true,
        season: true,
        templateAttributes: true,
        composition: true,
        brand: { select: { name: true, isNoBrandSentinel: true } },
        canonicalProduct: {
          select: { canonicalNameAr: true, canonicalNameEn: true },
        },
        audiences: { select: { audience: true } },
        categories: { select: { categoryCode: true } },
        colors: { select: { nameAr: true, nameEn: true, familyCode: true } },
        variants: {
          select: { specsTextAr: true, specsTextEn: true, colorCode: true },
        },
      },
    });

    return offers.map((o) => {
      const categories = o.categories.map((c) => c.categoryCode);
      const audiences = o.audiences.map((a) => a.audience);
      const linked = o.canonicalProductId !== null;
      const names = [
        o.titleAr,
        o.titleEn,
        o.canonicalProduct?.canonicalNameAr,
        o.canonicalProduct?.canonicalNameEn,
      ]
        .map((n) => normalizeSearchText(n))
        .filter(Boolean);
      const colorFamilies = new Set([
        ...o.colors.map((c) => c.familyCode),
        ...o.variants.map((v) => v.colorCode).filter((c): c is string => !!c),
      ]);
      return {
        offerId: o.id,
        vendorId: o.vendorId,
        key: linked ? o.canonicalProductId! : `offer:${o.id}`,
        linked,
        createdAt: o.createdAt.getTime(),
        audiences,
        categories,
        season: o.season,
        nameAr: o.canonicalProduct?.canonicalNameAr ?? o.titleAr,
        nameEn: o.canonicalProduct?.canonicalNameEn ?? (o.titleEn || null),
        fields: {
          names: [...new Set(names)],
          brand:
            o.brand && !o.brand.isNoBrandSentinel
              ? normalizeSearchText(o.brand.name)
              : '',
          classification: joinFields([
            ...categories.flatMap((code) => [
              category.get(code)?.nameAr,
              category.get(code)?.nameEn,
            ]),
            ...audiences.flatMap((a) => [
              audienceName.get(a)?.nameAr,
              audienceName.get(a)?.nameEn,
            ]),
            o.season ? seasonName.get(o.season)?.nameAr : null,
            o.season ? seasonName.get(o.season)?.nameEn : null,
          ]),
          colors: joinFields([
            ...o.colors.flatMap((c) => [c.nameAr, c.nameEn]),
            ...[...colorFamilies].flatMap((code) => [
              color.get(code)?.nameAr,
              color.get(code)?.nameEn,
            ]),
          ]),
          specs: joinFields([
            ...o.variants.flatMap((v) => [v.specsTextAr, v.specsTextEn]),
            ...templateSpecWords(o.templateAttributes),
            ...compositionWords(o.composition),
          ]),
        },
      };
    });
  }

  /**
   * The ids of these offers that are public RIGHT NOW: still searchable
   * (live row, not the cache) and of a store that can sell (published,
   * ACTIVE, an effectively ACTIVE subscription).
   */
  async publicOnly(offerIds: string[]): Promise<Set<string>> {
    if (offerIds.length === 0) return new Set();
    const rows = await this.prisma.vendorOffer.findMany({
      where: { AND: [{ id: { in: offerIds } }, SEARCHABLE_OFFER] },
      select: { id: true, vendorId: true },
    });
    const sellable = await this.fulfilment.purchasableVendorIds(
      rows.map((r) => r.vendorId),
    );
    return new Set(
      rows.filter((r) => sellable.has(r.vendorId)).map((r) => r.id),
    );
  }

  /**
   * The product (and the version) a VIA code names, read live, or null. Only
   * a product that is public right now AND whose store page opens: a hidden
   * product's code gives null, exactly like a code that does not exist.
   */
  async publicByCode({ kind, code }: ViaCode): Promise<CodeMatch | null> {
    const offer = await this.prisma.vendorOffer.findFirst({
      where: {
        AND: [
          kind === 'product'
            ? { viaCode: code }
            : { variants: { some: { viaVariantCode: code } } },
          SEARCHABLE_OFFER,
          OFFER_OF_PUBLIC_CANONICALS,
        ],
      },
      select: {
        id: true,
        vendorId: true,
        vendor: { select: { slug: true } },
        variants: {
          where: { viaVariantCode: code },
          select: { offerColorId: true, colorCode: true, sizeCode: true },
        },
      },
    });
    if (!offer) return null;
    const sellable = await this.fulfilment.purchasableVendorIds([
      offer.vendorId,
    ]);
    if (!sellable.has(offer.vendorId)) return null;
    const version = offer.variants[0];
    return {
      kind,
      store_slug: offer.vendor.slug,
      offer_id: offer.id,
      color: version?.offerColorId ?? version?.colorCode ?? null,
      size: version?.sizeCode ?? null,
    };
  }

  /** Drops the cached text (tests; never needed for correctness). */
  invalidate(): void {
    this.cache = null;
  }
}
