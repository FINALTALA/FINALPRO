import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PeriodicTask } from '../common/periodic-task.util';
import { PrismaService } from '../prisma/prisma.service';
import { removeStoreMedia } from './store-media.util';
import { STORY_DRAFT_TTL_MS } from './stories.rules';

const SWEEP_INTERVAL_MS = 60 * 60_000;
/** Deleted / expired items stay private this long (for reports), then the file goes. */
export const PRIVATE_RETENTION_DAYS = 30;
const BATCH = 200;
/** «فيديوهات المنتج»: an upload never saved with a product is removed after this. */
export const PRODUCT_VIDEO_UPLOAD_TTL_MS = 24 * 60 * 60_000;

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): hourly file clean-up. A reel the
 * owner deleted, and a story that expired (24 h after publishing) or that she
 * took down, keep their files privately for 30 days (reports), then the
 * files are removed (`fileDeletedAt`; the row and its audit stay). A story
 * draft never published is deleted after 24 h. Runs whatever the feature
 * flag says - retention is a promise, not a feature.
 *
 * «فيديوهات المنتج» (2026-12-03): a product video uploaded but never saved
 * with a product - not attached to any product, still DRAFT, and named by
 * no OPEN draft (a new product or an edit in progress) - is removed 24 h
 * after its upload: the row is marked deleted and its files go at once
 * (nobody but its owner ever saw it). An attached video, a published /
 * hidden reel, and a video an open draft refers to are never touched.
 */
@Injectable()
export class StoreMediaSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StoreMediaSweepService.name);
  private readonly task = new PeriodicTask(
    SWEEP_INTERVAL_MS,
    async () => {
      await this.runOnce();
    },
    (err) => this.logger.error('Store media clean-up failed', err as Error),
    'StoreMediaSweep',
  );

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  async runOnce(now = new Date()) {
    const reels = await this.purgeReels(now);
    const stories = await this.purgeStories(now);
    const drafts = await this.dropStoryDrafts(now);
    const uploads = await this.dropProductVideoUploads(now);
    if (reels || stories || drafts || uploads) {
      this.logger.log(
        `Store media clean-up: ${reels} reel file(s), ${stories} story file(s), ${drafts} story draft(s), ${uploads} unsaved product video upload(s)`,
      );
    }
    return { reels, stories, drafts, uploads };
  }

  private cutoff(now: Date) {
    return new Date(now.getTime() - PRIVATE_RETENTION_DAYS * 86_400_000);
  }

  private async purgeReels(now: Date): Promise<number> {
    const due = await this.prisma.reel.findMany({
      where: { deletedAt: { lt: this.cutoff(now) }, fileDeletedAt: null },
      select: { id: true, vendorId: true, videoFile: true, posterFile: true },
      take: BATCH,
    });
    for (const r of due) {
      await removeStoreMedia(r.vendorId, r.videoFile);
      await removeStoreMedia(r.vendorId, r.posterFile);
      await this.prisma.reel.update({
        where: { id: r.id },
        data: { fileDeletedAt: now },
      });
    }
    return due.length;
  }

  private async purgeStories(now: Date): Promise<number> {
    const cutoff = this.cutoff(now);
    const due = await this.prisma.story.findMany({
      where: {
        fileDeletedAt: null,
        OR: [
          { status: 'PUBLISHED', expiresAt: { lt: cutoff } },
          { status: 'REMOVED', removedAt: { lt: cutoff } },
        ],
      },
      select: { id: true, vendorId: true, mediaFile: true, posterFile: true },
      take: BATCH,
    });
    for (const s of due) {
      await removeStoreMedia(s.vendorId, s.mediaFile);
      await removeStoreMedia(s.vendorId, s.posterFile);
      await this.prisma.story.update({
        where: { id: s.id },
        data: { fileDeletedAt: now },
      });
    }
    return due.length;
  }

  /**
   * Unsaved product video uploads older than 24 h. Each one is re-checked
   * under its row lock (a draft save takes a share lock on the videos it
   * names, so a save in progress is either seen here or waits for this).
   */
  private async dropProductVideoUploads(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - PRODUCT_VIDEO_UPLOAD_TTL_MS);
    const unsaved = (alias: Prisma.Sql) => Prisma.sql`
      ${alias}.kind = 'PRODUCT'
      AND ${alias}.status = 'DRAFT'
      AND ${alias}."deletedAt" IS NULL
      AND ${alias}."createdAt" < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM product_videos pv WHERE pv."reelId" = ${alias}.id)
      AND NOT EXISTS (
        SELECT 1 FROM offer_drafts d
        WHERE d.status = 'OPEN' AND position(${alias}.id IN d.payload::text) > 0
      )`;
    const due = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM reels r WHERE ${unsaved(Prisma.sql`r`)}
      ORDER BY r."createdAt" ASC LIMIT ${BATCH}`;
    let dropped = 0;
    for (const { id } of due) {
      const gone = await this.prisma.$transaction(async (tx) => {
        const still = await tx.$queryRaw<
          { vendorId: string; videoFile: string; posterFile: string | null }[]
        >`
          SELECT r."vendorId", r."videoFile", r."posterFile" FROM reels r
          WHERE r.id = ${id} AND ${unsaved(Prisma.sql`r`)}
          FOR UPDATE OF r`;
        if (still.length === 0) return null;
        await tx.reel.update({
          where: { id },
          data: { deletedAt: now, fileDeletedAt: now },
        });
        return still[0];
      });
      if (gone) {
        await removeStoreMedia(gone.vendorId, gone.videoFile);
        await removeStoreMedia(gone.vendorId, gone.posterFile);
        dropped++;
      }
    }
    return dropped;
  }

  private async dropStoryDrafts(now: Date): Promise<number> {
    const due = await this.prisma.story.findMany({
      where: {
        status: 'DRAFT',
        createdAt: { lt: new Date(now.getTime() - STORY_DRAFT_TTL_MS) },
      },
      select: { id: true, vendorId: true, mediaFile: true, posterFile: true },
      take: BATCH,
    });
    for (const s of due) {
      // only if it is still a draft (never a story published meanwhile)
      const gone = await this.prisma.story.deleteMany({
        where: { id: s.id, status: 'DRAFT' },
      });
      if (gone.count) {
        await removeStoreMedia(s.vendorId, s.mediaFile);
        await removeStoreMedia(s.vendorId, s.posterFile);
      }
    }
    return due.length;
  }
}
