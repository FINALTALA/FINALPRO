import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ReelKind } from '../../generated/prisma/client';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { galleryVideoWhere, publicReelWhere } from './reels.rules';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';
import { reelMediaUrl } from './reels.service';

/** At most this many products per previews request (one grid page). */
export const PREVIEWS_MAX_OFFERS = 60;

/**
 * «فيديوهات المنتج والريل الإعلاني الموحّد» (2026-12-03): the read side of
 * product videos. A product video is a reel of kind PRODUCT; its gallery is
 * product media (shown whether or not store reels are switched on); only
 * its product's «الريل الإعلاني الأساسي» is a public reel (behind
 * `store_reels_stories_enabled`, like every reel).
 */
@Injectable()
export class ProductVideosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: FeatureFlagsService,
  ) {}

  private reelsOn() {
    return this.flags.isEnabled('store_reels_stories_enabled');
  }

  /** The owner's view of one product's videos (all but deleted). */
  async ownerList(vendorId: string, offerId: string) {
    const offer = await this.prisma.vendorOffer.findFirst({
      where: { id: offerId, vendorId },
      select: { id: true },
    });
    if (!offer) {
      throw new NotFoundException({
        code: 'VENDOR_OFFER_NOT_FOUND',
        message: 'Offer not found',
      });
    }
    const rows = await this.prisma.productVideo.findMany({
      where: { vendorOfferId: offerId, reel: { deletedAt: null } },
      orderBy: [{ offerColorId: 'asc' }, { sortOrder: 'asc' }],
      include: { reel: true, offerColor: { select: { nameAr: true } } },
    });
    return {
      items: rows.map((r) => ({
        id: r.reelId,
        color_id: r.offerColorId,
        color_name_ar: r.offerColor?.nameAr ?? null,
        sort_order: r.sortOrder,
        is_primary: r.isPrimary,
        status: r.reel.status,
        view_count: r.reel.viewCount,
        has_poster: r.reel.posterFile !== null,
        width: r.reel.widthPx,
        height: r.reel.heightPx,
        duration_ms: r.reel.durationMs,
      })),
    };
  }

  /**
   * The product page's videos: every gallery video of this published
   * product (its colour or shared, in order), which one is the primary
   * reel (only while it is a public reel), and the public STORE reels that
   * show this product («شاهدي هذا المنتج في ريل») - a product video is never
   * one of those, and a store reel never enters the gallery.
   */
  async forProductPage(slug: string, offerId: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (!vendor) {
      throw new NotFoundException({
        code: 'STOREFRONT_NOT_FOUND',
        message: 'No store found for this URL',
      });
    }
    const reels = await this.prisma.reel.findMany({
      where: galleryVideoWhere({
        vendorId: vendor.id,
        productVideo: { is: { vendorOfferId: offerId } },
      }),
      include: { productVideo: true },
    });
    const ordered = reels.sort(
      (a, b) =>
        Number(a.productVideo!.offerColorId === null) -
          Number(b.productVideo!.offerColorId === null) ||
        a.productVideo!.sortOrder - b.productVideo!.sortOrder ||
        (a.id < b.id ? -1 : 1),
    );
    const on = await this.reelsOn();
    const primary = on
      ? ordered.find((r) => r.productVideo!.isPrimary)
      : undefined;
    const storeReels = on
      ? await this.prisma.reel.findMany({
          where: publicReelWhere({
            kind: ReelKind.STORE,
            vendorId: vendor.id,
            // VIA phase 2C: only while this product itself is public
            products: {
              some: { vendorOfferId: offerId, vendorOffer: PUBLIC_OFFER },
            },
          }),
          orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
          take: 10,
        })
      : [];
    return {
      videos: ordered.map((r) => ({
        id: r.id,
        color_id: r.productVideo!.offerColorId,
        sort_order: r.productVideo!.sortOrder,
        video_url: reelMediaUrl(r, 'video'),
        poster_url: reelMediaUrl(r, 'poster'),
        width: r.widthPx,
        height: r.heightPx,
        duration_ms: r.durationMs,
        is_primary_reel: primary?.id === r.id,
      })),
      primary_reel_id: primary?.id ?? null,
      store_reels: storeReels.map((r) => ({
        id: r.id,
        poster_url: reelMediaUrl(r, 'poster'),
        duration_ms: r.durationMs,
      })),
    };
  }

  /**
   * The product cards' silent hover preview: for each product that has a
   * public primary reel, its video (and still). Nothing for the others -
   * the card then simply has no preview.
   */
  async previews(rawIds: string | undefined) {
    const ids = [
      ...new Set(
        (rawIds ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (ids.length > PREVIEWS_MAX_OFFERS) {
      throw new BadRequestException({
        code: 'TOO_MANY_OFFERS',
        message: `At most ${PREVIEWS_MAX_OFFERS} products per request`,
      });
    }
    if (ids.length === 0 || !(await this.reelsOn())) return { items: [] };
    const reels = await this.prisma.reel.findMany({
      where: publicReelWhere({
        kind: ReelKind.PRODUCT,
        productVideo: { is: { vendorOfferId: { in: ids } } },
      }),
      include: { productVideo: { select: { vendorOfferId: true } } },
    });
    return {
      items: reels.map((r) => ({
        offer_id: r.productVideo!.vendorOfferId,
        reel_id: r.id,
        video_url: reelMediaUrl(r, 'video'),
        poster_url: reelMediaUrl(r, 'poster'),
      })),
    };
  }
}
