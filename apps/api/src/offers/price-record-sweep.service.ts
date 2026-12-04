import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PeriodicTask } from '../common/periodic-task.util';
import {
  logSweepTick,
  runSweepStep,
  SweepBackoff,
  sweepTransaction,
  type SweepStepResult,
} from '../common/sweep-runner.util';
import { PrismaService } from '../prisma/prisma.service';
import { catchUpScheduledPrices } from './pricing/price-records';

const SWEEP_INTERVAL_MS = 60_000;
const BATCH_LIMIT = 200;

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/**
 * «تاريخ الأسعار الداخلي» (2026-12-03): a scheduled discount starts and ends
 * by the clock - no write happens at that moment, so no request records it.
 * This sweep finds every public version with a start / end that has passed
 * since its latest record (and since its price configuration was last
 * changed) and records it at the boundary's OWN instant (effectiveFrom =
 * discountStartAt / discountEndAt, source SCHEDULE). Until it runs, the
 * reduction is not shown as a reduction (honest-price.util.ts fails closed).
 *
 * Idempotent: the version row is locked, the boundaries are recomputed under
 * the lock, and (offerVariantId, effectiveFrom) is unique - a second instance
 * racing on the same boundary is refused by the index and rolls back.
 * Separate from DiscountActivationSweepService (notifications), which is
 * unchanged.
 */
@Injectable()
export class PriceRecordSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PriceRecordSweepService.name);
  private readonly task = new PeriodicTask(
    SWEEP_INTERVAL_MS,
    () => this.sweepOnce().then(() => undefined),
    (err) =>
      this.logger.error('PriceRecordSweepService tick failed', err as Error),
    PriceRecordSweepService.name,
  );
  private readonly backoff = new SweepBackoff();
  lastTick: SweepStepResult[] = [];

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  /** How many versions got at least one new record this tick. */
  async sweepOnce(): Promise<number> {
    const startedAt = Date.now();
    const step = await runSweepStep({
      step: 'scheduledPriceRecords',
      logger: this.logger,
      backoff: this.backoff,
      findCandidates: async (excluded) => {
        const rows = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT ov.id
          FROM offer_variants ov
          JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
          CROSS JOIN LATERAL (
            SELECT GREATEST(
              (SELECT max(r."effectiveFrom") FROM variant_price_records r
                WHERE r."offerVariantId" = ov.id),
              (SELECT max(h."changedAt") FROM price_history h
                WHERE h."offerVariantId" = ov.id)
            ) AS lb
          ) b
          WHERE ov."discountPercent" IS NOT NULL
            AND ov."discountStartAt" IS NOT NULL
            AND ov."discountEndAt" IS NOT NULL
            AND (vo."firstPublishedAt" IS NOT NULL OR vo.status IN ('ACTIVE', 'INACTIVE'))
            AND (
              (ov."discountStartAt" <= now() AND (b.lb IS NULL OR ov."discountStartAt" > b.lb))
              OR (ov."discountEndAt" <= now() AND (b.lb IS NULL OR ov."discountEndAt" > b.lb))
            )
            AND ov.id <> ALL(${excluded}::text[])
          ORDER BY ov."discountStartAt" ASC, ov.id ASC
          LIMIT ${BATCH_LIMIT}
        `;
        return rows.map((r) => r.id);
      },
      processItem: (id) => this.recordOne(id),
    });
    this.lastTick = [step];
    logSweepTick(this.logger, this.lastTick, startedAt);
    return step.done;
  }

  private async recordOne(variantId: string): Promise<boolean> {
    try {
      return await sweepTransaction(this.prisma, async (tx) => {
        await tx.$queryRaw`SELECT id FROM offer_variants WHERE id = ${variantId} FOR UPDATE`;
        const written = await catchUpScheduledPrices(
          tx,
          [variantId],
          new Date(),
        );
        return written > 0;
      });
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }
}
