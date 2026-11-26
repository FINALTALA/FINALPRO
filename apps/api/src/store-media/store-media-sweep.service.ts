import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PeriodicTask } from '../common/periodic-task.util';
import { PrismaService } from '../prisma/prisma.service';
import { removeStoreMedia } from './store-media.util';
import { STORY_DRAFT_TTL_MS } from './stories.rules';

const SWEEP_INTERVAL_MS = 60 * 60_000;
/** Deleted / expired items stay private this long (for reports), then the file goes. */
export const PRIVATE_RETENTION_DAYS = 30;
const BATCH = 200;

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): hourly file clean-up. A reel the
 * owner deleted, and a story that expired (24 h after publishing) or that she
 * took down, keep their files privately for 30 days (reports), then the
 * files are removed (`fileDeletedAt`; the row and its audit stay). A story
 * draft never published is deleted after 24 h. Runs whatever the feature
 * flag says - retention is a promise, not a feature.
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
    if (reels || stories || drafts) {
      this.logger.log(
        `Store media clean-up: ${reels} reel file(s), ${stories} story file(s), ${drafts} story draft(s)`,
      );
    }
    return { reels, stories, drafts };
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
