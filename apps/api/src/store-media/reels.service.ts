import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma, Reel, ReelKind } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { primaryMediaUrl } from '../discovery/comparison.service';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { ContentReactionsService } from './content-reactions.service';
import {
  galleryVideoWhere,
  publicReelWhere,
  reelProductIds,
  REEL_PRODUCTS_INCLUDE,
} from './reels.rules';
import { StoreMediaProducts } from './store-media-products';
import {
  checkStill,
  checkVideo,
  removeStoreMedia,
  storeMediaPath,
  writeStoreMedia,
} from './store-media.util';

/** A store reel shows 2..10 products (a single product's reel is a product
 * video - «فيديوهات المنتج», 2026-12-03; was 1..10 since 2026-11-26). */
export const REEL_MIN_PRODUCTS = 2;
export const REEL_MAX_PRODUCTS = 10;
/** The public answer holds at most this many reels (newest first). */
export const REEL_PUBLIC_LIMIT = 100;
/** One view per viewer per item per day. */
export const VIEW_WINDOW_SECONDS = 24 * 60 * 60;

export interface AuditCtx {
  userId: string;
  correlationId?: string;
}

/** Why a reel is not public now (owner view only). */
export type ReelHiddenReason =
  'draft' | 'hidden' | 'no_published_product' | 'store_unavailable';

/** The stable public address of a reel's file (streamed, re-checked). */
export function reelMediaUrl(
  reel: { id: string; posterFile: string | null; updatedAt: Date },
  which: 'video' | 'poster',
): string | null {
  if (which === 'poster' && !reel.posterFile) return null;
  const base = (
    process.env.API_PUBLIC_BASE_URL ??
    `http://localhost:${process.env.API_PORT ?? 3001}/api/v1`
  ).replace(/\/+$/, '');
  const v = which === 'poster' ? `?v=${reel.posterFile!.slice(0, 8)}` : '';
  return `${base}/store-media/reels/${reel.id}/${which}${v}`;
}

/** A viewer's key: never stored in the database, only hashed into Redis. */
export function viewerKey(userId: string | null, ip: string, ua: string) {
  return createHash('sha256')
    .update(userId ? `u:${userId}` : `g:${ip}|${ua}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * «ريلز المتجر» (2026-11-26): the store's own short vertical videos.
 * OWNER only writes (the controller's RequireVendorRole); an employee has no
 * route. Behind `store_reels_stories_enabled` (owner routes 404
 * FEATURE_DISABLED; the public list answers no reels).
 */
@Injectable()
export class ReelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: FeatureFlagsService,
    private readonly auditLog: AuditLogService,
    private readonly redis: RedisService,
    private readonly products: StoreMediaProducts,
    private readonly reactions: ContentReactionsService,
  ) {}

  enabled(): Promise<boolean> {
    return this.flags.isEnabled('store_reels_stories_enabled');
  }

  async requireEnabled(): Promise<void> {
    if (!(await this.enabled())) {
      throw new NotFoundException({
        code: 'FEATURE_DISABLED',
        message: 'This feature is not currently available',
      });
    }
  }

  /**
   * The owner's own reel, not deleted. With `kind`: only that kind - the
   * store reels board never touches a product video (it is managed with its
   * product) and the product video routes never touch a store reel; the
   * other kind answers the same 404.
   */
  async requireOwnReel(vendorId: string, reelId: string, kind?: ReelKind) {
    const reel = await this.prisma.reel.findFirst({
      where: {
        id: reelId,
        vendorId,
        deletedAt: null,
        ...(kind ? { kind } : {}),
      },
    });
    if (!reel) {
      throw new NotFoundException({
        code: 'REEL_NOT_FOUND',
        message: 'Reel not found',
      });
    }
    return reel;
  }

  private async lockReel(tx: Prisma.TransactionClient, reelId: string) {
    await tx.$queryRaw`SELECT id FROM reels WHERE id = ${reelId} FOR UPDATE`;
    const reel = await tx.reel.findUnique({ where: { id: reelId } });
    if (!reel || reel.deletedAt) {
      throw new NotFoundException({
        code: 'REEL_NOT_FOUND',
        message: 'Reel not found',
      });
    }
    return reel;
  }

  // ---------------------------------------------------------------- owner

  async ownerList(vendorId: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { storefrontPublished: true, status: true },
    });
    const storeAvailable =
      !!vendor && vendor.storefrontPublished && vendor.status === 'ACTIVE';
    const reels = await this.prisma.reel.findMany({
      // the store reels board: store reels only (product videos live with their product)
      where: { vendorId, deletedAt: null, kind: ReelKind.STORE },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        products: {
          orderBy: { sortOrder: 'asc' },
          include: {
            vendorOffer: {
              select: {
                id: true,
                titleAr: true,
                titleEn: true,
                status: true,
                variants: {
                  orderBy: [
                    { offerColor: { sortOrder: 'asc' } },
                    { createdAt: 'asc' },
                  ],
                  select: { media: { select: { url: true, kind: true } } },
                },
              },
            },
          },
        },
      },
    });
    const totals = await this.reactions.totals(
      'reel',
      reels.map((r) => r.id),
    );
    return {
      items: reels.map((r) => {
        const published = r.products.filter(
          (p) => p.vendorOffer.status === 'ACTIVE',
        ).length;
        const reason: ReelHiddenReason | null =
          r.status === 'DRAFT'
            ? 'draft'
            : r.status === 'HIDDEN'
              ? 'hidden'
              : published === 0
                ? 'no_published_product'
                : !storeAvailable
                  ? 'store_unavailable'
                  : null;
        return {
          ...this.fileView(r),
          status: r.status,
          created_at: r.createdAt.toISOString(),
          published_at: r.publishedAt?.toISOString() ?? null,
          hidden_at: r.hiddenAt?.toISOString() ?? null,
          view_count: r.viewCount,
          reactions: totals.get(r.id) ?? this.reactions.emptyTotals(),
          shown_now: reason === null,
          hidden_reason: reason,
          // «ريل قديم يحتاج ربطًا بالمنتج»: a store reel saved with one product
          // before 2-product store reels (kept public as it was) - the owner
          // links more products, or converts it to that product's video
          needs_products: r.products.length < REEL_MIN_PRODUCTS,
          products: r.products.map((p) => ({
            id: p.vendorOffer.id,
            title_ar: p.vendorOffer.titleAr,
            title_en: p.vendorOffer.titleEn,
            status: p.vendorOffer.status,
            image_url:
              p.vendorOffer.variants
                .map((v) => primaryMediaUrl(v.media))
                .find((u) => u !== null) ?? null,
          })),
        };
      }),
    };
  }

  /** «اختيار المنتجات»: the store's published products (search by name). */
  async pickerProducts(vendorId: string, q: string | undefined) {
    const term = (q ?? '').trim().slice(0, 80);
    const offers = await this.prisma.vendorOffer.findMany({
      where: {
        vendorId,
        status: 'ACTIVE',
        ...(term
          ? {
              OR: [
                { titleAr: { contains: term, mode: 'insensitive' } },
                { titleEn: { contains: term, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 60,
      select: {
        id: true,
        titleAr: true,
        titleEn: true,
        variants: {
          orderBy: [{ offerColor: { sortOrder: 'asc' } }, { createdAt: 'asc' }],
          select: { media: { select: { url: true, kind: true } } },
        },
      },
    });
    return {
      items: offers.map((o) => ({
        id: o.id,
        title_ar: o.titleAr,
        title_en: o.titleEn,
        image_url:
          o.variants
            .map((v) => primaryMediaUrl(v.media))
            .find((u) => u !== null) ?? null,
      })),
    };
  }

  /** A new reel (DRAFT): a store reel, or - kind PRODUCT - a product video
   * not attached yet (the product's publish / edit attaches it). */
  async create(
    vendorId: string,
    buf: Buffer,
    ctx: AuditCtx,
    kind: ReelKind = ReelKind.STORE,
  ) {
    const facts = checkVideo(buf, 'reel');
    const file = await writeStoreMedia(vendorId, 'mp4', buf);
    try {
      const reel = await this.prisma.$transaction(async (tx) => {
        const created = await tx.reel.create({
          data: {
            vendorId,
            kind,
            videoFile: file,
            widthPx: facts.widthPx,
            heightPx: facts.heightPx,
            durationMs: facts.durationMs,
            sizeBytes: buf.length,
            createdById: ctx.userId,
          },
        });
        await this.auditLog.record(
          {
            actorId: ctx.userId,
            correlationId: ctx.correlationId,
            action:
              kind === ReelKind.PRODUCT
                ? 'product_video.uploaded'
                : 'reel.created',
            entityType: 'Reel',
            entityId: created.id,
            afterState: {
              vendor_id: vendorId,
              kind,
              status: created.status,
              width: facts.widthPx,
              height: facts.heightPx,
              duration_ms: facts.durationMs,
              size_bytes: buf.length,
              video_codec: facts.videoCodec,
              audio_codec: facts.audioCodec,
            },
          },
          tx,
        );
        return created;
      });
      return this.fileView(reel, true);
    } catch (err) {
      await removeStoreMedia(vendorId, file);
      throw err;
    }
  }

  /** The still the owner's browser captured from the video (optional). */
  async setPoster(
    vendorId: string,
    reelId: string,
    buf: Buffer,
    ctx: AuditCtx,
    kind: ReelKind = ReelKind.STORE,
  ) {
    await this.requireOwnReel(vendorId, reelId, kind);
    const ext = checkStill(buf);
    const file = await writeStoreMedia(vendorId, ext, buf);
    let old: string | null = null;
    try {
      const reel = await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockReel(tx, reelId);
        old = locked.posterFile;
        const updated = await tx.reel.update({
          where: { id: reelId },
          data: { posterFile: file },
        });
        await this.auditLog.record(
          {
            actorId: ctx.userId,
            correlationId: ctx.correlationId,
            action: 'reel.poster_set',
            entityType: 'Reel',
            entityId: reelId,
            afterState: { vendor_id: vendorId, size_bytes: buf.length },
          },
          tx,
        );
        return updated;
      });
      await removeStoreMedia(vendorId, old);
      return this.fileView(reel, true);
    } catch (err) {
      await removeStoreMedia(vendorId, file);
      throw err;
    }
  }

  /**
   * The reel's products, in the owner's order (replaces the list). A product
   * newly added must be one of this store's PUBLISHED products; one already
   * in the reel may stay even if it is hidden now (it simply is not shown).
   */
  async setProducts(
    vendorId: string,
    reelId: string,
    offerIds: string[],
    ctx: AuditCtx,
  ) {
    await this.requireOwnReel(vendorId, reelId, ReelKind.STORE);
    const ids = offerIds.map((id) => id.trim());
    if (ids.length < REEL_MIN_PRODUCTS || ids.length > REEL_MAX_PRODUCTS) {
      throw new BadRequestException({
        code: 'REEL_PRODUCTS_COUNT',
        message: `A store reel shows ${REEL_MIN_PRODUCTS} to ${REEL_MAX_PRODUCTS} products - a single product's video is added with the product`,
        details: [{ min: REEL_MIN_PRODUCTS, max: REEL_MAX_PRODUCTS }],
      });
    }
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException({
        code: 'REEL_PRODUCTS_DUPLICATE',
        message: 'The same product appears twice',
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await this.lockReel(tx, reelId);
      const current = await tx.reelProduct.findMany({
        where: { reelId },
        select: { vendorOfferId: true },
      });
      const kept = new Set(current.map((c) => c.vendorOfferId));
      const offers = await tx.vendorOffer.findMany({
        where: { vendorId, id: { in: ids } },
        select: { id: true, status: true },
      });
      const byId = new Map(offers.map((o) => [o.id, o.status]));
      const bad = ids.filter((id) => {
        const status = byId.get(id);
        if (!status) return true;
        return !kept.has(id) && status !== 'ACTIVE';
      });
      if (bad.length) {
        throw new BadRequestException({
          code: 'REEL_PRODUCT_NOT_PUBLISHED',
          message:
            'Only published products of this store can be added to a reel',
          details: bad.map((offer_id) => ({ offer_id })),
        });
      }
      await tx.reelProduct.deleteMany({ where: { reelId } });
      await tx.reelProduct.createMany({
        data: ids.map((vendorOfferId, sortOrder) => ({
          reelId,
          vendorId,
          vendorOfferId,
          sortOrder,
        })),
      });
      await this.auditLog.record(
        {
          actorId: ctx.userId,
          correlationId: ctx.correlationId,
          action: 'reel.products_set',
          entityType: 'Reel',
          entityId: reelId,
          beforeState: { offer_ids: current.map((c) => c.vendorOfferId) },
          afterState: { vendor_id: vendorId, offer_ids: ids },
        },
        tx,
      );
      return { id: reelId, offer_ids: ids };
    });
  }

  /**
   * DRAFT -> PUBLISHED (first publish time), or HIDDEN -> PUBLISHED again.
   * A store reel: >= 2 linked products, >= 1 of them published. A product
   * video («إظهار»): attached to its product; it does NOT become the primary
   * reel again by itself.
   */
  async publish(
    vendorId: string,
    reelId: string,
    ctx: AuditCtx,
    kind: ReelKind = ReelKind.STORE,
  ) {
    await this.requireOwnReel(vendorId, reelId, kind);
    return this.prisma.$transaction(async (tx) => {
      const reel = await this.lockReel(tx, reelId);
      if (reel.status === 'PUBLISHED') {
        throw new ConflictException({
          code: 'REEL_ALREADY_PUBLISHED',
          message: 'This reel is already published',
        });
      }
      if (reel.kind === ReelKind.PRODUCT) {
        const attached = await tx.productVideo.count({ where: { reelId } });
        if (attached === 0) {
          throw new ConflictException({
            code: 'PRODUCT_VIDEO_NOT_ATTACHED',
            message:
              'This video is shown once it is saved with its product (publish or apply the edit)',
          });
        }
      } else {
        const linked = await tx.reelProduct.count({ where: { reelId } });
        if (linked < REEL_MIN_PRODUCTS) {
          throw new ConflictException({
            code: 'REEL_NEEDS_TWO_PRODUCTS',
            message: `A store reel shows at least ${REEL_MIN_PRODUCTS} products - a single product's video is added with the product`,
          });
        }
        const published = await tx.reelProduct.count({
          where: { reelId, vendorOffer: { status: 'ACTIVE' } },
        });
        if (published === 0) {
          throw new ConflictException({
            code: 'REEL_NEEDS_PUBLISHED_PRODUCT',
            message: 'Link at least one published product before publishing',
          });
        }
      }
      const updated = await tx.reel.update({
        where: { id: reelId },
        data: {
          status: 'PUBLISHED',
          publishedAt: reel.publishedAt ?? new Date(),
          hiddenAt: null,
        },
      });
      await this.audit(tx, ctx, reel, updated, 'reel.published');
      return this.stateView(updated);
    });
  }

  /** PUBLISHED -> HIDDEN. A product video that is its product's primary reel
   * stops being it in the same transaction (no broken public reel). */
  async hide(
    vendorId: string,
    reelId: string,
    ctx: AuditCtx,
    kind: ReelKind = ReelKind.STORE,
  ) {
    await this.requireOwnReel(vendorId, reelId, kind);
    return this.prisma.$transaction(async (tx) => {
      const reel = await this.lockReel(tx, reelId);
      if (reel.status !== 'PUBLISHED') {
        throw new ConflictException({
          code: 'REEL_NOT_PUBLISHED',
          message: 'Only a published reel can be hidden',
        });
      }
      await this.dropPrimary(tx, reel, ctx);
      const updated = await tx.reel.update({
        where: { id: reelId },
        data: { status: 'HIDDEN', hiddenAt: new Date() },
      });
      await this.audit(tx, ctx, reel, updated, 'reel.hidden');
      return this.stateView(updated);
    });
  }

  /** Never public again; the file is removed 30 days later (the sweep). A
   * product's primary reel stops being it in the same transaction. */
  async remove(
    vendorId: string,
    reelId: string,
    ctx: AuditCtx,
    kind: ReelKind = ReelKind.STORE,
  ) {
    await this.requireOwnReel(vendorId, reelId, kind);
    await this.prisma.$transaction(async (tx) => {
      const reel = await this.lockReel(tx, reelId);
      await this.dropPrimary(tx, reel, ctx);
      const updated = await tx.reel.update({
        where: { id: reelId },
        data: { deletedAt: new Date() },
      });
      await this.audit(tx, ctx, reel, updated, 'reel.deleted');
    });
  }

  /**
   * «تحويله إلى فيديو للمنتج»: an older store reel that shows ONE product
   * becomes that product's video - the same row and file (no copy), its
   * saves / reactions / views kept - shared by every colour, after the
   * product's shared videos. A published one becomes the product's main reel
   * when the product has none (so it stays public); otherwise it is a
   * gallery video, and the owner chooses the main reel in «تعديل المنتج».
   */
  async convertToProductVideo(vendorId: string, reelId: string, ctx: AuditCtx) {
    await this.requireOwnReel(vendorId, reelId, ReelKind.STORE);
    return this.prisma.$transaction(async (tx) => {
      const reel = await this.lockReel(tx, reelId);
      const links = await tx.reelProduct.findMany({
        where: { reelId },
        select: { vendorOfferId: true },
      });
      if (reel.kind !== ReelKind.STORE || links.length !== 1) {
        throw new ConflictException({
          code: 'REEL_NOT_SINGLE_PRODUCT',
          message:
            'Only a store reel showing exactly one product can become a video of that product',
        });
      }
      const offerId = links[0].vendorOfferId;
      await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${offerId} FOR UPDATE`;
      const shared = await tx.productVideo.count({
        where: {
          vendorOfferId: offerId,
          offerColorId: null,
          reel: { deletedAt: null },
        },
      });
      if (shared >= 5) {
        throw new ConflictException({
          code: 'PRODUCT_VIDEOS_LIMIT',
          message: 'This product already has 5 videos shared by every colour',
        });
      }
      const hasPrimary =
        (await tx.productVideo.count({
          where: { vendorOfferId: offerId, isPrimary: true },
        })) > 0;
      const primary = reel.status === 'PUBLISHED' && !hasPrimary;
      await tx.$queryRaw`SELECT set_config('finalpro.reel_to_product', 'on', true)`;
      await tx.reelProduct.deleteMany({ where: { reelId } });
      await tx.reel.update({
        where: { id: reelId },
        data: { kind: ReelKind.PRODUCT },
      });
      await tx.productVideo.create({
        data: {
          reelId,
          vendorId,
          vendorOfferId: offerId,
          offerColorId: null,
          sortOrder: shared,
          isPrimary: primary,
        },
      });
      await tx.$queryRaw`SELECT set_config('finalpro.reel_to_product', 'off', true)`;
      await this.auditLog.record(
        {
          actorId: ctx.userId,
          correlationId: ctx.correlationId,
          action: 'reel.converted_to_product_video',
          entityType: 'Reel',
          entityId: reelId,
          beforeState: { kind: 'STORE', offer_ids: [offerId] },
          afterState: {
            kind: 'PRODUCT',
            vendor_offer_id: offerId,
            is_primary: primary,
          },
        },
        tx,
      );
      return { id: reelId, offer_id: offerId, is_primary: primary };
    });
  }

  /** A product video that is its product's primary reel stops being it. */
  private async dropPrimary(
    tx: Prisma.TransactionClient,
    reel: Reel,
    ctx: AuditCtx,
  ) {
    if (reel.kind !== ReelKind.PRODUCT) return;
    const pv = await tx.productVideo.findUnique({ where: { reelId: reel.id } });
    if (!pv?.isPrimary) return;
    await tx.productVideo.update({
      where: { reelId: reel.id },
      data: { isPrimary: false },
    });
    await this.auditLog.record(
      {
        actorId: ctx.userId,
        correlationId: ctx.correlationId,
        action: 'product_video.primary_cleared',
        entityType: 'VendorOffer',
        entityId: pv.vendorOfferId,
        beforeState: { primary_reel_id: reel.id },
        afterState: { primary_reel_id: null },
      },
      tx,
    );
  }

  /** The owner's own file (any state but deleted) - for her preview. */
  async ownerFile(
    vendorId: string,
    reelId: string,
    which: 'video' | 'poster',
    kind?: ReelKind,
  ) {
    const reel = await this.requireOwnReel(vendorId, reelId, kind);
    return this.fileOf(reel, which);
  }

  // --------------------------------------------------------------- public

  private async availableVendor(slug: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { slug },
      select: { id: true, storefrontPublished: true, status: true },
    });
    if (!vendor) {
      throw new NotFoundException({
        code: 'STOREFRONT_NOT_FOUND',
        message: 'No store found for this URL',
      });
    }
    return vendor.storefrontPublished && vendor.status === 'ACTIVE'
      ? vendor
      : null;
  }

  /** Public = PUBLISHED, not deleted, the store available, >= 1 published product. */
  private publicReelWhere(extra: Prisma.ReelWhereInput = {}) {
    return publicReelWhere(extra);
  }

  /**
   * The store's public reels, newest first by their first publish time. Each
   * with its products, in the owner's order, published ones only.
   */
  async publicList(slug: string) {
    const vendor = await this.availableVendor(slug);
    if (!vendor || !(await this.enabled())) return { items: [] };
    const reels = await this.prisma.reel.findMany({
      where: this.publicReelWhere({ vendorId: vendor.id }),
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      take: REEL_PUBLIC_LIMIT,
      include: REEL_PRODUCTS_INCLUDE,
    });
    const summaries = await this.products.publicSummaries(
      vendor.id,
      reels.flatMap((r) => reelProductIds(r)),
    );
    return {
      items: reels
        .map((r) => ({
          ...this.fileView(r),
          kind: r.kind,
          published_at: r.publishedAt!.toISOString(),
          products: reelProductIds(r)
            .map((id) => summaries.get(id))
            .filter((s) => s !== undefined),
        }))
        .filter((r) => r.products.length > 0),
    };
  }

  /** A public reel (for views / reactions / reports), or 404. */
  async requirePublicReel(reelId: string) {
    const reel =
      (await this.enabled()) &&
      (await this.prisma.reel.findFirst({
        where: this.publicReelWhere({ id: reelId }),
      }));
    if (!reel) {
      throw new NotFoundException({
        code: 'REEL_NOT_FOUND',
        message: 'Reel not found',
      });
    }
    return reel;
  }

  /**
   * A reel's file while it is public, or a product video's file while it is
   * shown in its product's gallery (also with reels switched off - it is
   * product media). Anything else: 404.
   */
  async publicFile(reelId: string, which: 'video' | 'poster') {
    const reel =
      (await this.prisma.reel.findFirst({
        where: galleryVideoWhere({ id: reelId }),
      })) ?? (await this.requirePublicReel(reelId));
    return this.fileOf(reel, which);
  }

  /** Counted once per viewer per day; no viewer identity is ever stored. */
  async recordView(reelId: string, viewer: string) {
    await this.requirePublicReel(reelId);
    const first = await this.redis.set(
      `store-media:view:reel:${reelId}:${viewer}`,
      '1',
      'EX',
      VIEW_WINDOW_SECONDS,
      'NX',
    );
    if (first === 'OK') {
      await this.prisma.reel.update({
        where: { id: reelId },
        data: { viewCount: { increment: 1 } },
      });
    }
    return { counted: first === 'OK' };
  }

  // -------------------------------------------------------------- helpers

  private fileOf(
    reel: { vendorId: string; videoFile: string; posterFile: string | null },
    which: 'video' | 'poster',
  ) {
    const file = which === 'video' ? reel.videoFile : reel.posterFile;
    const p = file ? storeMediaPath(reel.vendorId, file) : null;
    if (!p) {
      throw new NotFoundException({
        code: 'REEL_MEDIA_NOT_FOUND',
        message: 'File not found',
      });
    }
    return { path: p, file: file! };
  }

  private fileView(r: Reel, withStatus = false) {
    return {
      id: r.id,
      video_url: reelMediaUrl(r, 'video'),
      poster_url: reelMediaUrl(r, 'poster'),
      has_poster: r.posterFile !== null,
      width: r.widthPx,
      height: r.heightPx,
      duration_ms: r.durationMs,
      ...(withStatus ? { status: r.status } : {}),
    };
  }

  private stateView(r: Reel) {
    return {
      id: r.id,
      status: r.status,
      published_at: r.publishedAt?.toISOString() ?? null,
      hidden_at: r.hiddenAt?.toISOString() ?? null,
    };
  }

  private audit(
    tx: Prisma.TransactionClient,
    ctx: AuditCtx,
    before: Reel,
    after: Reel,
    action: string,
  ) {
    return this.auditLog.record(
      {
        actorId: ctx.userId,
        correlationId: ctx.correlationId,
        action,
        entityType: 'Reel',
        entityId: after.id,
        beforeState: {
          status: before.status,
          deleted: before.deletedAt !== null,
        },
        afterState: {
          vendor_id: after.vendorId,
          status: after.status,
          published_at: after.publishedAt?.toISOString() ?? null,
          deleted: after.deletedAt !== null,
        },
      },
      tx,
    );
  }
}
