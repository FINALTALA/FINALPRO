import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PeriodicTask } from '../common/periodic-task.util';
import { PrismaService } from '../prisma/prisma.service';
import { removeStoreMedia } from './store-media.util';

const SWEEP_INTERVAL_MS = 60 * 60_000;
/** Deleted / expired items stay private this long (for reports), then the file goes. */
export const PRIVATE_RETENTION_DAYS = 30;
const BATCH = 200;

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): hourly file clean-up. A reel the
 * owner deleted keeps its file privately for 30 days, then the file is
 * removed (`fileDeletedAt`; the row and its audit stay). Runs whatever the
 * feature flag says - retention is a promise, not a feature.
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
    if (reels) this.logger.log(`Store media clean-up: ${reels} reel file(s)`);
    return { reels };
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

}
