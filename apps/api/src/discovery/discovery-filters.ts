import { normalizeColorName } from '../offers/color-name';
import { BadRequestException } from '@nestjs/common';
import {
  KidsGender,
  Prisma,
  ProductAudience,
  ProductSeason,
} from '../../generated/prisma/client';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { PrismaService } from '../prisma/prisma.service';
import { TaxonomyFilterCodes } from '../taxonomy/taxonomy.service';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';
import { STANDALONE_OFFER } from '../matching/shared-identity';

// The query parsing and product filters shared by public discovery
// (/discovery/all) and the signed-in following feed
// (/customers/me/following/feed) - one definition, so the two listings
// can never disagree on what a filter means.

export const MAX_QUERY_LENGTH = 80;

export function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  name: string,
): T | null {
  if (raw === undefined || raw === '') return null;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new BadRequestException({
    code: `INVALID_${name.toUpperCase()}`,
    message: `${name} must be one of ${allowed.join(', ')}`,
  });
}

export function parsePrice(
  raw: string | undefined,
  name: string,
): number | null {
  if (raw === undefined || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestException({
      code: 'INVALID_PRICE_FILTER',
      message: `${name} must be a non-negative number`,
    });
  }
  return value;
}

export function parseBoolean(raw: string | undefined, name: string): boolean {
  if (raw === undefined || raw === '' || raw === 'false' || raw === '0') {
    return false;
  }
  if (raw === 'true' || raw === '1') return true;
  throw new BadRequestException({
    code: `INVALID_${name.toUpperCase()}`,
    message: `${name} must be true or false`,
  });
}

export function parseQuery(raw: string | undefined): string | null {
  const trimmed = raw?.trim().slice(0, MAX_QUERY_LENGTH);
  return trimmed ? trimmed : null;
}

/** `q`: case-insensitive match on the canonical name (AR/EN), model,
 * brand or category name. */
export function textMatch(q: string): Prisma.CanonicalProductWhereInput {
  return {
    OR: [
      { canonicalNameAr: { contains: q, mode: 'insensitive' } },
      { canonicalNameEn: { contains: q, mode: 'insensitive' } },
      { modelName: { contains: q, mode: 'insensitive' } },
      { brand: { name: { contains: q, mode: 'insensitive' } } },
      { category: { nameAr: { contains: q, mode: 'insensitive' } } },
      { category: { nameEn: { contains: q, mode: 'insensitive' } } },
      // Product colours: a store's own colour name (e.g. «موكا»), also
      // normalised, on a version of a published offer LINKED to the
      // product (Phase 5: the offer's model link).
      {
        vendorOffers: {
          some: {
            ...PUBLIC_OFFER,
            variants: { some: { offerColor: colorNameMatch(q) } },
          },
        },
      },
    ],
  };
}

/** A store colour name matching `q` (also normalised). */
export function colorNameMatch(q: string): Prisma.OfferColorWhereInput {
  return {
    OR: [
      { nameAr: { contains: q, mode: 'insensitive' } },
      { nameEn: { contains: q, mode: 'insensitive' } },
      { nameKey: { contains: normalizeColorName(q) } },
    ],
  };
}

/**
 * Phase 5: `q` on a STANDALONE offer card - its own titles, its brand
 * (never the "No brand" sentinel's name) or one of its colour names.
 */
export function offerTextMatch(q: string): Prisma.VendorOfferWhereInput {
  return {
    OR: [
      { titleAr: { contains: q, mode: 'insensitive' } },
      { titleEn: { contains: q, mode: 'insensitive' } },
      {
        brand: {
          isNoBrandSentinel: false,
          name: { contains: q, mode: 'insensitive' },
        },
      },
      { variants: { some: { offerColor: colorNameMatch(q) } } },
    ],
  };
}

/**
 * Phase 5: a published offer with no shared (published) product, listed
 * on its own card - same store rules and filters as a product's linked
 * offers, applied to the offer itself. One definition for public
 * discovery and the following feed.
 */
export function standaloneOfferWhere(
  offerFilter: Prisma.OfferVariantWhereInput,
  vendorFilter: Prisma.VendorWhereInput,
  q: string | null | undefined,
): Prisma.VendorOfferWhereInput {
  return {
    AND: [
      PUBLIC_OFFER,
      STANDALONE_OFFER,
      {
        vendor: {
          AND: [{ storefrontPublished: true, status: 'ACTIVE' }, vendorFilter],
        },
      },
      { variants: { some: offerFilter } },
      ...(q ? [offerTextMatch(q)] : []),
    ],
  };
}

/**
 * Phase 2: the product-type and kids-gender conditions on one offer.
 * - type: the offer's own type, or - saved before Phase 2, no type - a
 *   legacy category that IS one of the asked types;
 * - kids gender: girls = girls + unisex, boys = boys + unisex, unisex =
 *   unisex only; a kids product saved without a gender counts as unisex,
 *   except a legacy girls-only category (girls' dresses), which is girls.
 */
export function productTaxonomyWhere(
  f: TaxonomyFilterCodes,
): Prisma.VendorOfferWhereInput[] {
  const and: Prisma.VendorOfferWhereInput[] = [];
  if (f.types && f.types.size > 0) {
    and.push({
      OR: [
        { productTypeCode: { in: [...f.types] } },
        {
          productTypeCode: null,
          categories: {
            some: { categoryCode: { in: [...(f.legacyOfTypes ?? [])] } },
          },
        },
      ],
    });
  }
  if (f.kidsGenders && f.kidsGenders.size > 0) {
    const girlsLegacy = [...(f.girlsLegacy ?? [])];
    const genders = new Set<KidsGender>(['UNISEX']);
    for (const g of f.kidsGenders) genders.add(g as KidsGender);
    const or: Prisma.VendorOfferWhereInput[] = [
      { kidsGender: { in: [...genders] } },
    ];
    if (f.kidsGenders.has('GIRLS')) {
      or.push({ kidsGender: null });
    } else {
      or.push({
        kidsGender: null,
        NOT: { categories: { some: { categoryCode: { in: girlsLegacy } } } },
      });
    }
    and.push({ OR: or });
  }
  return and;
}

/** The offer variant a taxonomy filter must hold for (Phase 5: of a
 * linked offer for a product card, of the offer itself for a standalone
 * card). */
export async function taxonomyOfferFilter(
  prisma: PrismaService,
  /** PD-2: "in stock" = the shared sellable-branch availability. */
  fulfilment: FulfilmentEligibilityService,
  f: TaxonomyFilterCodes,
  vendorFilter: Prisma.VendorWhereInput,
): Promise<Prisma.OfferVariantWhereInput> {
  const has = (x: Set<string> | undefined): x is Set<string> =>
    x !== undefined && x.size > 0;
  if (
    ![
      f.audiences,
      f.categories,
      f.seasons,
      f.colors,
      f.sizes,
      f.types,
      f.kidsGenders,
      f.ageGroups,
    ].some(has)
  ) {
    return {};
  }
  const offer: Prisma.OfferVariantWhereInput = {
    vendorOffer: {
      taxonomyVersion: { not: null },
      AND: productTaxonomyWhere(f),
      ...(has(f.audiences)
        ? {
            audiences: {
              some: {
                audience: { in: [...f.audiences] as ProductAudience[] },
              },
            },
          }
        : {}),
      ...(has(f.categories)
        ? {
            categories: { some: { categoryCode: { in: [...f.categories] } } },
          }
        : {}),
      ...(has(f.seasons)
        ? { season: { in: [...f.seasons] as ProductSeason[] } }
        : {}),
    },
  };
  // Phase 2: an age group is the sizes it holds (combined with any size asked)
  let sizes: Set<string> | null = has(f.sizes) ? f.sizes : null;
  if (has(f.ageGroups)) {
    const ageSizes = f.ageSizes ?? new Set<string>();
    sizes = sizes
      ? new Set([...sizes].filter((s) => ageSizes.has(s)))
      : ageSizes;
  }
  if (!has(f.colors) && sizes === null) return offer;

  const candidates = await prisma.offerVariant.findMany({
    where: {
      AND: [
        offer,
        {
          isCombination: true,
          // Phase 5: any version of a published offer - shared or
          // standalone; the caller decides which kind of card it feeds.
          vendorOffer: PUBLIC_OFFER,
          vendor: {
            AND: [
              { storefrontPublished: true, status: 'ACTIVE' },
              vendorFilter,
            ],
          },
          ...(has(f.colors) ? { colorCode: { in: [...f.colors] } } : {}),
          ...(sizes !== null ? { sizeCode: { in: [...sizes] } } : {}),
        },
      ],
    },
    select: { id: true, vendorId: true },
  });
  const available = await fulfilment.availableByVariant(candidates);
  const inStock = candidates
    .filter((v) => (available.get(v.id)?.total ?? 0) > 0)
    .map((v) => v.id);
  return { id: { in: inStock } };
}
