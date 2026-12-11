import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Story } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { imageDimensions } from '../uploads/image-dimensions.util';
import { ContentReactionsService } from './content-reactions.service';
import { AuditCtx, VIEW_WINDOW_SECONDS } from './reels.service';
import { StoreMediaProducts } from './store-media-products';
import {
  checkStill,
  checkVideo,
  removeStoreMedia,
  storeMediaPath,
  writeStoreMedia,
} from './store-media.util';
import { STORY_LIFETIME_MS, activeStoryWhere } from './stories.rules';
import { PRIVATE_RETENTION_DAYS } from './store-media-sweep.service';

function isMp4(buf: Buffer): boolean {
  return buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp';
}

export function storyMediaUrl(
  story: { id: string; posterFile: string | null; mediaFile: string },
  which: 'file' | 'poster',
): string | null {
  if (which === 'poster' && !story.posterFile) return null;
  const base = (
    process.env.API_PUBLIC_BASE_URL ??
    `http://localhost:${process.env.API_PORT ?? 3001}/api/v1`
  ).replace(/\/+$/, '');
  return `${base}/store-media/stories/${story.id}/${which}`;
}

/**
 * «قصص المتجر» (2026-11-26): the store's 24-hour stories in its logo circle.
 * OWNER only writes. A story is public from its publishing for exactly 24
 * hours (expiresAt = publishedAt + 24 h, CHECK), then private for 30 days
 * (reports), then its file is deleted by the sweep.
 */
@Injectable()
export class StoriesService {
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

  private notFound() {
    return new NotFoundException({
      code: 'STORY_NOT_FOUND',
      message: 'Story not found',
    });
  }

  private async requireOwnStory(vendorId: string, storyId: string) {
    const story = await this.prisma.story.findFirst({
      where: { id: storyId, vendorId },
    });
    if (!story) throw this.notFound();
    return story;
  }

  private async lock(tx: Prisma.TransactionClient, storyId: string) {
    await tx.$queryRaw`SELECT id FROM stories WHERE id = ${storyId} FOR UPDATE`;
    const story = await tx.story.findUnique({ where: { id: storyId } });
    if (!story) throw this.notFound();
    return story;
  }

  // ---------------------------------------------------------------- owner

  /** Drafts, the active ones, and those ended in the last 30 days (private). */
  async ownerList(vendorId: string) {
    const now = new Date();
    const since = new Date(now.getTime() - PRIVATE_RETENTION_DAYS * 86_400_000);
    const stories = await this.prisma.story.findMany({
      where: {
        vendorId,
        OR: [
          { status: 'DRAFT' },
          { status: 'PUBLISHED', expiresAt: { gt: since } },
          { status: 'REMOVED', removedAt: { gt: since } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
      include: {
        vendorOffer: { select: { id: true, titleAr: true, titleEn: true } },
      },
    });
    const totals = await this.reactions.totals(
      'story',
      stories.map((s) => s.id),
    );
    return {
      items: stories.map((s) => ({
        ...this.view(s),
        status: s.status,
        active: s.status === 'PUBLISHED' && !!s.expiresAt && s.expiresAt > now,
        created_at: s.createdAt.toISOString(),
        removed_at: s.removedAt?.toISOString() ?? null,
        view_count: s.viewCount,
        reactions: totals.get(s.id) ?? this.reactions.emptyTotals(),
        product: s.vendorOffer
          ? {
              id: s.vendorOffer.id,
              title_ar: s.vendorOffer.titleAr,
              title_en: s.vendorOffer.titleEn,
            }
          : null,
      })),
    };
  }

  /** Upload: an MP4 (checked as a story video) or an image, by its own bytes. */
  async create(vendorId: string, buf: Buffer, ctx: AuditCtx) {
    let data: Pick<
      Prisma.StoryUncheckedCreateInput,
      'mediaType' | 'widthPx' | 'heightPx' | 'durationMs'
    >;
    let ext: 'mp4' | 'jpg' | 'png' | 'webp';
    if (isMp4(buf)) {
      const f = checkVideo(buf, 'story');
      data = {
        mediaType: 'VIDEO',
        widthPx: f.widthPx,
        heightPx: f.heightPx,
        durationMs: f.durationMs,
      };
      ext = 'mp4';
    } else {
      ext = checkStill(buf);
      const dims = await imageDimensions(buf);
      data = {
        mediaType: 'IMAGE',
        widthPx: dims?.width ?? null,
        heightPx: dims?.height ?? null,
        durationMs: null,
      };
    }
    const file = await writeStoreMedia(vendorId, ext, buf);
    try {
      const story = await this.prisma.$transaction(async (tx) => {
        const created = await tx.story.create({
          data: {
            vendorId,
            mediaFile: file,
            sizeBytes: buf.length,
            createdById: ctx.userId,
            ...data,
          },
        });
        await this.auditLog.record(
          {
            actorId: ctx.userId,
            correlationId: ctx.correlationId,
            action: 'story.created',
            entityType: 'Story',
            entityId: created.id,
            afterState: {
              vendor_id: vendorId,
              media_type: created.mediaType,
              size_bytes: buf.length,
              duration_ms: created.durationMs,
            },
          },
          tx,
        );
        return created;
      });
      return { ...this.view(story), status: story.status };
    } catch (err) {
      await removeStoreMedia(vendorId, file);
      throw err;
    }
  }

  async setPoster(
    vendorId: string,
    storyId: string,
    buf: Buffer,
    ctx: AuditCtx,
  ) {
    const own = await this.requireOwnStory(vendorId, storyId);
    if (own.mediaType !== 'VIDEO' || own.status !== 'DRAFT') {
      throw new ConflictException({
        code: 'STORY_POSTER_NOT_ALLOWED',
        message: 'Only a video story that is still a draft takes a still',
      });
    }
    const ext = checkStill(buf);
    const file = await writeStoreMedia(vendorId, ext, buf);
    let old: string | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        const s = await this.lock(tx, storyId);
        if (s.status !== 'DRAFT') {
          throw new ConflictException({
            code: 'STORY_ALREADY_PUBLISHED',
            message: 'This story was already published',
          });
        }
        old = s.posterFile;
        await tx.story.update({
          where: { id: storyId },
          data: { posterFile: file },
        });
        await this.auditLog.record(
          {
            actorId: ctx.userId,
            correlationId: ctx.correlationId,
            action: 'story.poster_set',
            entityType: 'Story',
            entityId: storyId,
            afterState: { vendor_id: vendorId, size_bytes: buf.length },
          },
          tx,
        );
      });
      await removeStoreMedia(vendorId, old);
      return { id: storyId };
    } catch (err) {
      await removeStoreMedia(vendorId, file);
      throw err;
    }
  }

  /** The optional product (a published one of this store), before publishing. */
  async setProduct(
    vendorId: string,
    storyId: string,
    offerId: string | null,
    ctx: AuditCtx,
  ) {
    await this.requireOwnStory(vendorId, storyId);
    if (offerId) {
      const offer = await this.prisma.vendorOffer.findFirst({
        where: { id: offerId, vendorId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!offer) {
        throw new BadRequestException({
          code: 'STORY_PRODUCT_NOT_PUBLISHED',
          message: 'Only a published product of this store can be linked',
        });
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, storyId);
      if (s.status !== 'DRAFT') {
        throw new ConflictException({
          code: 'STORY_ALREADY_PUBLISHED',
          message: 'This story was already published',
        });
      }
      await tx.story.update({
        where: { id: storyId },
        data: offerId
          ? { offerVendorId: vendorId, vendorOfferId: offerId }
          : { offerVendorId: null, vendorOfferId: null },
      });
      await this.auditLog.record(
        {
          actorId: ctx.userId,
          correlationId: ctx.correlationId,
          action: 'story.product_set',
          entityType: 'Story',
          entityId: storyId,
          beforeState: { offer_id: s.vendorOfferId },
          afterState: { vendor_id: vendorId, offer_id: offerId },
        },
        tx,
      );
      return { id: storyId, offer_id: offerId };
    });
  }

  /** DRAFT -> PUBLISHED now; ends exactly 24 hours later. */
  async publish(vendorId: string, storyId: string, ctx: AuditCtx) {
    await this.requireOwnStory(vendorId, storyId);
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, storyId);
      if (s.status !== 'DRAFT') {
        throw new ConflictException({
          code: 'STORY_ALREADY_PUBLISHED',
          message: 'This story was already published',
        });
      }
      const publishedAt = new Date();
      const updated = await tx.story.update({
        where: { id: storyId },
        data: {
          status: 'PUBLISHED',
          publishedAt,
          expiresAt: new Date(publishedAt.getTime() + STORY_LIFETIME_MS),
        },
      });
      await this.audit(tx, ctx, s, updated, 'story.published');
      return { ...this.view(updated), status: updated.status };
    });
  }

  /**
   * A published story taken down early (REMOVED, private 30 days); a draft
   * is simply deleted with its files.
   */
  async remove(vendorId: string, storyId: string, ctx: AuditCtx) {
    await this.requireOwnStory(vendorId, storyId);
    const draft = await this.prisma.$transaction(async (tx) => {
      const s = await this.lock(tx, storyId);
      if (s.status === 'REMOVED') return null;
      if (s.status === 'DRAFT') {
        await tx.story.delete({ where: { id: storyId } });
        await this.auditLog.record(
          {
            actorId: ctx.userId,
            correlationId: ctx.correlationId,
            action: 'story.draft_discarded',
            entityType: 'Story',
            entityId: storyId,
            afterState: { vendor_id: vendorId },
          },
          tx,
        );
        return s;
      }
      const updated = await tx.story.update({
        where: { id: storyId },
        data: { status: 'REMOVED', removedAt: new Date() },
      });
      await this.audit(tx, ctx, s, updated, 'story.removed');
      return null;
    });
    if (draft) {
      await removeStoreMedia(vendorId, draft.mediaFile);
      await removeStoreMedia(vendorId, draft.posterFile);
    }
  }

  async ownerFile(vendorId: string, storyId: string, which: 'file' | 'poster') {
    const s = await this.requireOwnStory(vendorId, storyId);
    if (s.fileDeletedAt) throw this.notFound();
    return this.fileOf(s, which);
  }

  // --------------------------------------------------------------- public

  /** The store's active stories, oldest first (they are watched in order). */
  async publicList(slug: string) {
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
    if (!(await this.enabled())) return { items: [] };
    const stories = await this.prisma.story.findMany({
      where: activeStoryWhere(new Date(), { vendorId: vendor.id }),
      orderBy: [{ publishedAt: 'asc' }, { id: 'asc' }],
      take: 50,
    });
    const summaries = await this.products.publicSummaries(
      vendor.id,
      stories
        .map((s) => s.vendorOfferId)
        .filter((id): id is string => id !== null),
    );
    return {
      items: stories
        // A linked story whose product stopped being public between the
        // two reads is left out - never shown with a missing product.
        .filter((s) => !s.vendorOfferId || summaries.has(s.vendorOfferId))
        .map((s) => ({
          ...this.view(s),
          product: s.vendorOfferId
            ? (summaries.get(s.vendorOfferId) ?? null)
            : null,
        })),
    };
  }

  async requireActiveStory(storyId: string) {
    const story =
      (await this.enabled()) &&
      (await this.prisma.story.findFirst({
        where: activeStoryWhere(new Date(), { id: storyId }),
      }));
    if (!story) throw this.notFound();
    return story;
  }

  async publicFile(storyId: string, which: 'file' | 'poster') {
    return this.fileOf(await this.requireActiveStory(storyId), which);
  }

  async recordView(storyId: string, viewer: string) {
    await this.requireActiveStory(storyId);
    const first = await this.redis.set(
      `store-media:view:story:${storyId}:${viewer}`,
      '1',
      'EX',
      VIEW_WINDOW_SECONDS,
      'NX',
    );
    if (first === 'OK') {
      await this.prisma.story.update({
        where: { id: storyId },
        data: { viewCount: { increment: 1 } },
      });
    }
    return { counted: first === 'OK' };
  }

  // -------------------------------------------------------------- helpers

  private fileOf(s: Story, which: 'file' | 'poster') {
    const file = which === 'file' ? s.mediaFile : s.posterFile;
    const p = file ? storeMediaPath(s.vendorId, file) : null;
    if (!p) throw this.notFound();
    return { path: p, file: file! };
  }

  private view(s: Story) {
    return {
      id: s.id,
      media_type: s.mediaType,
      media_url: storyMediaUrl(s, 'file'),
      poster_url: storyMediaUrl(s, 'poster'),
      has_poster: s.posterFile !== null,
      width: s.widthPx,
      height: s.heightPx,
      duration_ms: s.durationMs,
      published_at: s.publishedAt?.toISOString() ?? null,
      expires_at: s.expiresAt?.toISOString() ?? null,
    };
  }

  private audit(
    tx: Prisma.TransactionClient,
    ctx: AuditCtx,
    before: Story,
    after: Story,
    action: string,
  ) {
    return this.auditLog.record(
      {
        actorId: ctx.userId,
        correlationId: ctx.correlationId,
        action,
        entityType: 'Story',
        entityId: after.id,
        beforeState: { status: before.status },
        afterState: {
          vendor_id: after.vendorId,
          status: after.status,
          published_at: after.publishedAt?.toISOString() ?? null,
          expires_at: after.expiresAt?.toISOString() ?? null,
          offer_id: after.vendorOfferId,
        },
      },
      tx,
    );
  }
}
