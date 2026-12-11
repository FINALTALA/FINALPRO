import { PUBLIC_CANONICAL_PRODUCT } from '../matching/public-canonical-product';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AvailabilityBucket } from '../common/availability.util';
import {
  FulfilmentEligibilityService,
  VariantFulfilment,
  ZONES,
} from '../fulfilment/fulfilment-eligibility.service';
import { computeEffectivePrice } from '../offers/pricing/effective-price.util';
import {
  isHonestlyDiscounted,
  LATEST_PRICE_RECORD,
} from '../offers/pricing/honest-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { ReviewsService } from '../reviews/reviews.service';
import { TaxonomyService } from '../taxonomy/taxonomy.service';
import { parseBoolean, parsePrice } from './discovery-filters';
import { isPriceStale } from './price-staleness.util';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';

export { ZONES };
const FULFILMENTS = ['ALL', 'DELIVERY', 'PICKUP'] as const;
/** At most this many images per store (the store's own, in-stock versions). */
const MAX_STORE_IMAGES = 16;

function bad(code: string, message: string): never {
  throw new BadRequestException({ code, message });
}

/** One confirmed offer variant of this product, as the comparison needs it. */
interface VariantRow {
  id: string;
  offerId: string;
  vendorId: string;
  /** The store's own product colour (what the product page chooses by). */
  colorId: string | null;
  /** The colour's family code (the taxonomy - what the filter groups by). */
  color: string | null;
  colorNameAr: string | null;
  colorNameEn: string | null;
  colorHex: string | null;
  colorSwatchUrl: string | null;
  colorSort: number;
  size: string | null;
  price: number;
  basePrice: number;
  discounted: boolean;
  facts: VariantFulfilment;
  images: { url: string; alt_ar: string | null; alt_en: string | null }[];
  condition: string;
  priceLastConfirmedAt: Date;
  inStock: boolean;
}

/** A colour/size key: the taxonomy code, else the legacy attribute text. */
function attribute(attrs: Prisma.JsonValue, ...names: string[]): string | null {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return null;
  for (const name of names) {
    const value = (attrs as Record<string, unknown>)[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

const money = (n: number) => n.toFixed(2);

/**
 * The ONE choice to open a store's product page with: only what the
 * shopper herself chose in the filter (one colour family / one size), and
 * only when it names exactly one of this store's colours / sizes among
 * `rows` - never a silently picked alternative.
 */
function openWith(
  rows: VariantRow[],
  colors: Set<string>,
  sizes: Set<string>,
): { color_id: string | null; size_code: string | null } | null {
  const colorIds =
    colors.size === 1
      ? [...new Set(rows.map((r) => r.colorId).filter((c): c is string => !!c))]
      : [];
  const sizeCodes =
    sizes.size === 1
      ? [...new Set(rows.map((r) => r.size).filter((s): s is string => !!s))]
      : [];
  const color_id = colorIds.length === 1 ? colorIds[0] : null;
  const size_code = sizeCodes.length === 1 ? sizeCodes[0] : null;
  return color_id || size_code ? { color_id, size_code } : null;
}

/**
 * GET /canonical-products/:id/store-comparison - this product compared
 * BETWEEN STORES («تجربة المقارنة بين المتاجر للمتسوقة»).
 *
 *  - one row per store, never per colour/size; colour and size must be met
 *    by ONE version together (black/M + white/L never matches white/M);
 *  - `stores`: the stores that can sell a matching version NOW - prices,
 *    colours, sizes and images come from in-stock versions only;
 *  - `unavailable_stores`: stores whose matching versions are ALL sold out
 *    (or that cannot take orders now) - never hidden, never priced;
 *  - the shopper's zone (an explicit `zone`, else her default address) is
 *    INFORMATION only: each store says whether it delivers there, is
 *    pickup-only, or does not deliver there. It narrows the list only when
 *    she asks for it (`delivers_to_me=true`).
 */
@Injectable()
export class StoreComparisonService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taxonomy: TaxonomyService,
    private readonly reviews: ReviewsService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  async compare(
    product: {
      id: string;
      canonicalNameAr: string | null;
      canonicalNameEn: string | null;
      warrantyPeriod: string | null;
      warrantyType: string | null;
    },
    query: Record<string, string | undefined>,
    userId: string | null,
  ) {
    const list = (raw: string | undefined) =>
      (raw ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .slice(0, 30);
    const colors = new Set(list(query.color));
    const sizes = new Set(list(query.size));
    const minPrice = parsePrice(query.min_price, 'min_price');
    const maxPrice = parsePrice(query.max_price, 'max_price');
    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
      bad('INVALID_PRICE_FILTER', 'min_price must not exceed max_price');
    }
    const rawFulfilment = query.fulfilment?.trim().toUpperCase() || 'ALL';
    const fulfilment = FULFILMENTS.find((f) => f === rawFulfilment);
    if (!fulfilment)
      bad(
        'INVALID_FULFILMENT',
        `fulfilment must be one of ${FULFILMENTS.join(', ')}`,
      );
    // Kept for older clients: true drops the unavailable section.
    const availableOnly = parseBoolean(query.available_only, 'available_only');
    const deliversToMe = parseBoolean(query.delivers_to_me, 'delivers_to_me');
    const discountedOnly = parseBoolean(
      query.discounted_only,
      'discounted_only',
    );
    const freeDeliveryOnly = parseBoolean(
      query.free_delivery_only,
      'free_delivery_only',
    );
    const verifiedOnly = parseBoolean(query.verified_only, 'verified_only');
    const returnsOnly = parseBoolean(query.returns_only, 'returns_only');

    // The zone: an explicit choice wins (ALL = none); otherwise the signed-in
    // customer's own default address (PD-2, shared rule) - information only.
    const choice = await this.fulfilment.resolveZone(query.zone, userId);
    const zone = choice.zone;
    if (deliversToMe && !zone) {
      bad(
        'ZONE_REQUIRED',
        'delivers_to_me needs a delivery zone (zone=… or a default address)',
      );
    }

    const t = await this.taxonomy.get();
    const rows = await this.prisma.offerVariant.findMany({
      where: {
        canonicalVariantId: { not: null },
        canonicalVariant: {
          canonicalProductId: product.id,
          canonicalProduct: PUBLIC_CANONICAL_PRODUCT,
        },
        vendorOffer: PUBLIC_OFFER,
        vendor: { storefrontPublished: true, status: 'ACTIVE' },
      },
      include: {
        canonicalVariant: { select: { structuralAttributes: true } },
        offerColor: true,
        media: {
          select: {
            id: true,
            url: true,
            kind: true,
            mediaType: true,
            altTextAr: true,
            altTextEn: true,
            sortOrder: true,
          },
        },
        vendorOffer: {
          select: {
            sharedMedia: {
              orderBy: { sortOrder: 'asc' },
              select: { url: true },
            },
          },
        },
        priceHistory: {
          select: { changedAt: true },
          orderBy: { changedAt: 'desc' },
          take: 1,
        },
        priceRecords: LATEST_PRICE_RECORD,
      },
    });
    if (rows.length === 0) return null;

    // PD-2: delivery/pickup/stock per variant from the shared source
    // checkout uses (sellable branches, live holds, zone fee, slots).
    const factsByVendor = new Map<
      string,
      Awaited<ReturnType<FulfilmentEligibilityService['variantFulfilment']>>
    >();
    for (const vendorId of new Set(rows.map((r) => r.vendorId))) {
      factsByVendor.set(
        vendorId,
        await this.fulfilment.variantFulfilment(
          vendorId,
          rows.filter((r) => r.vendorId === vendorId).map((r) => r.id),
          zone,
        ),
      );
    }

    const family = new Map(t.colors.map((c) => [c.code, c]));
    const sizeLabel = new Map(t.sizes.map((s) => [s.code, s.label]));
    const sizeOrder = new Map(t.sizes.map((s, i) => [s.code, i]));
    const colorOrder = new Map(t.colors.map((c, i) => [c.code, i]));
    const sharedByOffer = new Map<string, string[]>();
    const variants: VariantRow[] = rows.map((r) => {
      const attrs = r.canonicalVariant!.structuralAttributes;
      const facts = factsByVendor.get(r.vendorId)!.variants.get(r.id)!;
      sharedByOffer.set(
        r.vendorOfferId,
        r.vendorOffer.sharedMedia.map((m) => m.url),
      );
      const familyCode =
        r.offerColor?.familyCode ??
        r.colorCode ??
        attribute(attrs, 'color', 'colour', 'اللون');
      return {
        id: r.id,
        offerId: r.vendorOfferId,
        vendorId: r.vendorId,
        colorId: r.offerColorId,
        color: familyCode,
        colorNameAr:
          r.offerColor?.nameAr ??
          (familyCode ? (family.get(familyCode)?.nameAr ?? familyCode) : null),
        colorNameEn:
          r.offerColor?.nameEn ??
          (familyCode ? (family.get(familyCode)?.nameEn ?? null) : null),
        colorHex: r.offerColor?.hex ?? null,
        colorSwatchUrl: r.offerColor?.swatchUrl ?? null,
        colorSort: r.offerColor?.sortOrder ?? 0,
        size: r.sizeCode ?? attribute(attrs, 'size', 'المقاس'),
        price: computeEffectivePrice(r),
        basePrice: Number(String(r.basePrice)),
        // «قواعد الخصم الصادق»: only an honest (documented) reduction
        discounted: isHonestlyDiscounted(r),
        facts,
        // PRIMARY first, then the owner's order (the product page's order);
        // images only - a video is never shown as a picture.
        images: [...r.media]
          .filter((m) => m.mediaType === 'IMAGE')
          .sort(
            (a, b) =>
              Number(b.kind === 'PRIMARY') - Number(a.kind === 'PRIMARY') ||
              a.sortOrder - b.sortOrder ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          )
          .map((m) => ({
            url: m.url,
            alt_ar: m.altTextAr,
            alt_en: m.altTextEn,
          })),
        condition: r.condition,
        priceLastConfirmedAt: r.priceHistory[0]?.changedAt ?? r.createdAt,
        inStock: facts.availability !== 'sold_out',
      };
    });

    const vendorIds = [...new Set(variants.map((v) => v.vendorId))];
    const [vendors, verified, pickupBranchVendors] = await Promise.all([
      this.prisma.vendor.findMany({
        where: { id: { in: vendorIds } },
        select: {
          id: true,
          slug: true,
          displayName: true,
          legalName: true,
          logoUrl: true,
          createdAt: true,
          returnsEnabled: true,
          returnMode: true,
          returnWindowDays: true,
          returnFeeIls: true,
          exchangeFeeIls: true,
        },
      }),
      this.verifiedVendors(vendorIds),
      this.prisma.storeBranch.findMany({
        where: {
          vendorId: { in: vendorIds },
          isPhysical: true,
          archivedAt: null,
          verificationStatus: 'APPROVED',
        },
        select: { vendorId: true },
        distinct: ['vendorId'],
      }),
    ]);
    const hasPickupBranch = new Set(pickupBranchVendors.map((b) => b.vendorId));

    // Filter options: what can be bought NOW, across every store, with how
    // many stores offer each option (a sold-out version is never offered).
    const inStockAll = variants.filter((v) => v.inStock);
    const optionStores = (key: (v: VariantRow) => string | null) => {
      const map = new Map<string, Set<string>>();
      for (const v of inStockAll) {
        const k = key(v);
        if (!k) continue;
        const set = map.get(k) ?? new Set<string>();
        set.add(v.vendorId);
        map.set(k, set);
      }
      return map;
    };
    const colorStores = optionStores((v) => v.color);
    const sizeStores = optionStores((v) => v.size);
    const inStockPrices = inStockAll.map((v) => v.price);

    const cheapestFirst = (a: VariantRow, b: VariantRow) =>
      a.price - b.price || (a.id < b.id ? -1 : 1);
    const available = [];
    const unavailable = [];
    for (const vendor of vendors) {
      const zones = factsByVendor.get(vendor.id)?.deliveryZones ?? [];
      const purchasable = factsByVendor.get(vendor.id)?.purchasable ?? false;
      const returns =
        vendor.returnsEnabled && vendor.returnMode !== 'NO_RETURN';
      const servesZone = !!zone && zones.some((z) => z.region === zone);
      // Store-level filters.
      if (verifiedOnly && !verified.has(vendor.id)) continue;
      if (returnsOnly && !returns) continue;
      if (
        freeDeliveryOnly &&
        !(zone
          ? zones.some((z) => z.region === zone && z.fee === 0)
          : zones.some((z) => z.fee === 0))
      )
        continue;
      if (deliversToMe && !servesZone) continue;

      const own = variants.filter((v) => v.vendorId === vendor.id);
      // The shopper's colour / size: on ONE version together.
      const candidates = own.filter(
        (v) =>
          (colors.size === 0 || (v.color !== null && colors.has(v.color))) &&
          (sizes.size === 0 || (v.size !== null && sizes.has(v.size))),
      );
      if (candidates.length === 0) continue;
      const inStock = candidates.filter((v) => v.inStock);
      const canPickUp = (v: VariantRow) =>
        v.facts.pickup.status === 'AVAILABLE';
      const passing = inStock.filter(
        (v) =>
          (minPrice === null || v.price >= minPrice) &&
          (maxPrice === null || v.price <= maxPrice) &&
          (!discountedOnly || v.discounted) &&
          (fulfilment !== 'PICKUP' || canPickUp(v)) &&
          (fulfilment !== 'DELIVERY' ||
            ['AVAILABLE', 'NO_ZONE_SELECTED', 'NOT_IN_ZONE'].includes(
              v.facts.delivery.status,
            )) &&
          (!deliversToMe || v.facts.delivery.status === 'AVAILABLE'),
      );
      const rating = await this.reviews.getVendorRatingSummary(vendor.id);
      const base = {
        vendor_id: vendor.id,
        vendor_slug: vendor.slug,
        display_name: vendor.displayName ?? vendor.legalName,
        logo_url: vendor.logoUrl,
        is_verified: verified.has(vendor.id),
        store_rating: rating,
        returns: returns
          ? {
              mode: vendor.returnMode,
              window_days: vendor.returnWindowDays,
              return_fee_ils:
                vendor.returnFeeIls === null
                  ? null
                  : Number(String(vendor.returnFeeIls)),
              exchange_fee_ils:
                vendor.exchangeFeeIls === null
                  ? null
                  : Number(String(vendor.exchangeFeeIls)),
            }
          : null,
        delivery_zones: zones,
      };

      if (passing.length === 0) {
        // In stock but outside the price / fulfilment / discount filters:
        // simply not a match. Nothing in stock at all: never hidden.
        if (inStock.length > 0 || availableOnly) continue;
        const first = candidates.find((v) => v.images.length) ?? candidates[0];
        unavailable.push({
          ...base,
          state: purchasable
            ? ('sold_out' as const)
            : ('not_purchasable' as const),
          offer_id: first.offerId,
          image_url: first.images[0]?.url ?? null,
          reach: !zone
            ? ('NO_ZONE' as const)
            : servesZone
              ? ('DELIVERS' as const)
              : hasPickupBranch.has(vendor.id)
                ? ('PICKUP_ONLY' as const)
                : ('NOT_IN_ZONE' as const),
          open_with: openWith(candidates, colors, sizes),
          vendor_created_at: vendor.createdAt.getTime(),
        });
        continue;
      }

      const sorted = passing.slice().sort(cheapestFirst);
      const best = sorted[0];
      const priceMin = best.price;
      const priceMax = Math.max(...passing.map((v) => v.price));
      const single = priceMax === priceMin;
      const pickupBranches = [
        ...new Set(
          passing.flatMap((v) =>
            canPickUp(v) ? v.facts.pickup.branches.map((b) => b.name) : [],
          ),
        ),
      ];
      // The earliest delivery window over the matching in-stock versions.
      const slotOf = (v: VariantRow) =>
        v.facts.delivery.status === 'AVAILABLE' ||
        v.facts.delivery.status === 'NO_ZONE_SELECTED'
          ? v.facts.delivery.earliest_slot
          : null;
      const earliest =
        passing
          .map(slotOf)
          .filter((s): s is NonNullable<typeof s> => !!s)
          .sort(
            (a, b) =>
              a.date.localeCompare(b.date) ||
              a.start_time.localeCompare(b.start_time),
          )[0] ?? null;
      const deliveryStatuses = new Set(
        passing.map((v) => v.facts.delivery.status),
      );
      const deliveryStatus = deliveryStatuses.has('AVAILABLE')
        ? 'AVAILABLE'
        : deliveryStatuses.has('NO_ZONE_SELECTED')
          ? 'NO_ZONE_SELECTED'
          : best.facts.delivery.status;

      // The store's own in-stock versions (ALL of them - its colours, sizes
      // and images in the details area), and its images in display order.
      const ownInStock = own
        .filter((v) => v.inStock)
        .sort(
          (a, b) =>
            a.colorSort - b.colorSort ||
            (sizeOrder.get(a.size ?? '') ?? 999) -
              (sizeOrder.get(b.size ?? '') ?? 999) ||
            (a.id < b.id ? -1 : 1),
        );
      const images: {
        url: string;
        alt_ar: string | null;
        alt_en: string | null;
        color_id: string | null;
        offer_id: string;
      }[] = [];
      const seen = new Set<string>();
      for (const v of [best, ...ownInStock]) {
        for (const img of v.images) {
          if (seen.has(img.url) || images.length >= MAX_STORE_IMAGES) continue;
          seen.add(img.url);
          images.push({ ...img, color_id: v.colorId, offer_id: v.offerId });
        }
      }
      for (const offerId of new Set(ownInStock.map((v) => v.offerId))) {
        for (const url of sharedByOffer.get(offerId) ?? []) {
          if (seen.has(url) || images.length >= MAX_STORE_IMAGES) continue;
          seen.add(url);
          images.push({
            url,
            alt_ar: null,
            alt_en: null,
            color_id: null,
            offer_id: offerId,
          });
        }
      }

      available.push({
        ...base,
        state: 'available' as const,
        offer_id: best.offerId,
        offer_variant_id: best.id,
        currency: 'ILS' as const,
        price_min: money(priceMin),
        price_max: money(priceMax),
        // «صحة بطاقة المنتج v1»: an old price / discount belong to ONE price only.
        original_price:
          single && best.discounted ? money(best.basePrice) : null,
        is_discounted: single && best.discounted,
        availability: (passing.some((v) => v.facts.availability === 'available')
          ? 'available'
          : 'low_stock') as AvailabilityBucket,
        image_url: images[0]?.url ?? null,
        images,
        reach: !zone
          ? ('NO_ZONE' as const)
          : servesZone
            ? ('DELIVERS' as const)
            : pickupBranches.length > 0
              ? ('PICKUP_ONLY' as const)
              : ('NOT_IN_ZONE' as const),
        delivery: {
          zone,
          fee: zone
            ? (zones.find((z) => z.region === zone)?.fee ?? null)
            : null,
          status:
            deliveryStatus === 'NOT_IN_ZONE'
              ? 'NOT_AVAILABLE_IN_ZONE'
              : deliveryStatus,
          earliest_slot: earliest,
        },
        pickup: {
          available: pickupBranches.length > 0,
          branches: pickupBranches,
        },
        colors: [
          ...new Set(
            ownInStock.map((v) => v.color).filter((c): c is string => !!c),
          ),
        ],
        sizes: [
          ...new Set(
            ownInStock.map((v) => v.size).filter((s): s is string => !!s),
          ),
        ],
        variants: ownInStock.map((v) => ({
          id: v.id,
          offer_id: v.offerId,
          color_id: v.colorId,
          color_code: v.color,
          color_name_ar: v.colorNameAr,
          color_name_en: v.colorNameEn,
          color_hex: v.colorHex,
          color_swatch_url: v.colorSwatchUrl,
          size_code: v.size,
          size_label: v.size ? (sizeLabel.get(v.size) ?? v.size) : null,
          price: money(v.price),
          availability: v.facts.availability,
          matches: passing.some((p) => p.id === v.id),
        })),
        open_with: openWith(passing, colors, sizes),
        condition: best.condition,
        warranty_period: product.warrantyPeriod,
        warranty_type: product.warrantyType,
        is_price_stale: isPriceStale(best.priceLastConfirmedAt),
        vendor_created_at: vendor.createdAt.getTime(),
      });
    }
    available.sort(
      (a, b) =>
        Number(a.price_min) - Number(b.price_min) ||
        a.vendor_created_at - b.vendor_created_at,
    );
    unavailable.sort(
      (a, b) =>
        Number(a.state === 'not_purchasable') -
          Number(b.state === 'not_purchasable') ||
        a.vendor_created_at - b.vendor_created_at,
    );
    const cheapest = available[0] ?? null;
    const priceMaxAll = available.length
      ? Math.max(...available.map((s) => Number(s.price_max)))
      : null;

    return {
      canonical_product_id: product.id,
      canonical_name_ar: product.canonicalNameAr,
      canonical_name_en: product.canonicalNameEn,
      // The counts match exactly what the page lists.
      store_count: available.length,
      available_store_count: available.length,
      sold_out_store_count: unavailable.filter((s) => s.state === 'sold_out')
        .length,
      not_purchasable_store_count: unavailable.filter(
        (s) => s.state === 'not_purchasable',
      ).length,
      total_store_count: vendorIds.length,
      lowest_price: cheapest ? cheapest.price_min : null,
      highest_price: priceMaxAll === null ? null : money(priceMaxAll),
      applied: {
        colors: [...colors],
        sizes: [...sizes],
        min_price: minPrice,
        max_price: maxPrice,
        zone,
        zone_source: choice.zone_source,
        default_zone: choice.default_zone,
        fulfilment,
        delivers_to_me: deliversToMe,
        available_only: availableOnly,
        discounted_only: discountedOnly,
        free_delivery_only: freeDeliveryOnly,
        verified_only: verifiedOnly,
        returns_only: returnsOnly,
      },
      filter_options: {
        colors: [...colorStores.keys()]
          .sort(
            (a, b) =>
              (colorOrder.get(a) ?? 999) - (colorOrder.get(b) ?? 999) ||
              a.localeCompare(b),
          )
          .map((code) => ({
            code,
            label: family.get(code)?.nameAr ?? code,
            hex: family.get(code)?.hex ?? null,
            store_count: colorStores.get(code)!.size,
          })),
        sizes: [...sizeStores.keys()]
          .sort(
            (a, b) =>
              (sizeOrder.get(a) ?? 999) - (sizeOrder.get(b) ?? 999) ||
              a.localeCompare(b),
          )
          .map((code) => ({
            code,
            label: sizeLabel.get(code) ?? code,
            store_count: sizeStores.get(code)!.size,
          })),
        price: inStockPrices.length
          ? {
              min: Math.floor(Math.min(...inStockPrices)),
              max: Math.ceil(Math.max(...inStockPrices)),
            }
          : null,
        zones: ZONES,
        // Only filters the data can actually answer for these stores.
        has_discount: inStockAll.some((v) => v.discounted),
        has_free_delivery: [...factsByVendor.values()].some((f) =>
          f.deliveryZones.some((z) => z.fee === 0),
        ),
        has_verified: verified.size > 0,
        has_returns: vendors.some(
          (v) => v.returnsEnabled && v.returnMode !== 'NO_RETURN',
        ),
        has_pickup: inStockAll.some(
          (v) => v.facts.pickup.status === 'AVAILABLE',
        ),
      },
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      stores: available.map(({ vendor_created_at, ...s }) => ({
        ...s,
        is_cheapest: s.vendor_id === cheapest?.vendor_id,
      })),
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      unavailable_stores: unavailable.map(({ vendor_created_at, ...s }) => s),
    };
  }

  /** The same "متجر موثّق" rule as the storefront: every active physical
   * branch approved (physical/hybrid), the latest warehouse evidence
   * approved (online-only/hybrid). */
  private async verifiedVendors(vendorIds: string[]): Promise<Set<string>> {
    const [vendors, branches, evidence] = await Promise.all([
      this.prisma.vendor.findMany({
        where: { id: { in: vendorIds } },
        select: { id: true, storeType: true },
      }),
      this.prisma.storeBranch.findMany({
        where: {
          vendorId: { in: vendorIds },
          isPhysical: true,
          archivedAt: null,
        },
        select: { vendorId: true, verificationStatus: true },
      }),
      this.prisma.warehouseVerificationEvidence.findMany({
        where: { vendorId: { in: vendorIds } },
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        select: { vendorId: true, status: true },
      }),
    ]);
    const result = new Set<string>();
    for (const v of vendors) {
      const needsPhysical =
        v.storeType === 'PHYSICAL' || v.storeType === 'HYBRID';
      const needsWarehouse =
        v.storeType === 'ONLINE_ONLY' || v.storeType === 'HYBRID';
      const own = branches.filter((b) => b.vendorId === v.id);
      const physicalOk =
        !needsPhysical ||
        (own.length > 0 &&
          own.every((b) => b.verificationStatus === 'APPROVED'));
      const warehouseOk =
        !needsWarehouse ||
        evidence.find((e) => e.vendorId === v.id)?.status === 'APPROVED';
      if (physicalOk && warehouseOk) result.add(v.id);
    }
    return result;
  }
}
