import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { PeriodicTask } from '../common/periodic-task.util';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityGateService } from './identity-gate.service';

/** Claims of one job before it is given up (DEAD, on the admin's list). */
export const RECHECK_MAX_ATTEMPTS = 8;
/** A PROCESSING claim older than this is treated as abandoned. */
const LEASE_SECONDS = 300;
const TICK_INTERVAL_MS = 30_000;
const TICK_MAX_JOBS = 50;

/** 30 s, 60 s, 120 s ... capped at one hour. */
export function recheckBackoffSeconds(attemptCount: number): number {
  return Math.min(3600, 30 * 2 ** Math.max(0, attemptCount - 1));
}

export type RecheckJobStatus =
  'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED' | 'DEAD';

export interface RecheckRun {
  job_id: string;
  status: RecheckJobStatus;
  outcome: string | null;
  error: string | null;
}

/** The link a shopper reported, as it was when reported. */
export interface ReportedLink {
  canonicalProductId: string;
  canonicalVariantId: string;
  identityRevision: number;
}

/**
 * What the shopper's report answer says about its escalation - from the
 * job's ACTUAL state and outcome, never assumed:
 * - RECORDED: evidence + the admin's request exist for the reported link;
 * - STALE_LINK: the link changed after the report (another model, another
 *   exact link, or unlinked and linked again) - the report stays recorded
 *   against the link it was about, the new link is not blamed;
 * - NOT_LINKED: the offer has no link any more - nothing to escalate;
 * - QUEUED: waiting to run (or running);
 * - RETRYING: the last attempt failed, a retry is scheduled;
 * - FAILED: given up after the attempt ceiling (DEAD) - on the admin's
 *   job list, never silently "queued".
 */
export type EscalationStatus =
  'RECORDED' | 'STALE_LINK' | 'NOT_LINKED' | 'QUEUED' | 'RETRYING' | 'FAILED';

export function escalationStatus(
  run: Pick<RecheckRun, 'status' | 'outcome'> | null,
): EscalationStatus {
  if (!run) return 'FAILED'; // no job at all: never claim it is on its way
  switch (run.status) {
    case 'PENDING':
    case 'PROCESSING':
      return 'QUEUED';
    case 'FAILED':
      return 'RETRYING';
    case 'DEAD':
      return 'FAILED';
    case 'DONE': {
      const outcome = (run.outcome ?? '').split(' ')[0];
      if (outcome === 'RECORDED' || outcome === 'ALREADY_RECORDED')
        return 'RECORDED';
      if (outcome === 'STALE_LINK') return 'STALE_LINK';
      if (outcome === 'NOT_LINKED') return 'NOT_LINKED';
      return 'FAILED'; // an outcome this mapping does not know: not a success
    }
  }
}

interface JobRow {
  id: string;
  kind: 'RECHECK' | 'REPORT';
  status: RecheckJobStatus;
  vendorOfferId: string;
  offerVariantId: string | null;
  reportId: string | null;
  reporterUserId: string | null;
  reportedCanonicalProductId: string | null;
  reportedCanonicalVariantId: string | null;
  reportedIdentityRevision: number | null;
  cause: string;
  correlationId: string;
  lockToken: string | null;
  attemptCount: number;
}

/**
 * VIA Phase 5.2 - identity work that must not be lost.
 *
 * A re-check of a linked offer after its data changed, and the escalation
 * of a shopper's match report, cannot run inside the caller's transaction:
 * the caller already holds the offer (or the review candidate) and the
 * identity work locks canonical_products first - the lock order would
 * invert. So the caller writes a JOB in its own transaction (atomic with
 * the change: no change without its re-check), and the job runs:
 * 1. right after that commit (runNow), and
 * 2. if it failed, again after a backoff (the periodic tick, runDue) -
 *    up to RECHECK_MAX_ATTEMPTS claims, then DEAD.
 * A failure is never a success: it is logged as an error, kept on the job
 * (status, lastError, attemptCount) and listed for the platform admin, who
 * can also retry a DEAD job. Each job runs in ONE transaction (job row ->
 * identity locks in their usual order) and the work itself is idempotent.
 */
@Injectable()
export class IdentityRecheckService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IdentityRecheckService.name);
  private readonly task = new PeriodicTask(
    TICK_INTERVAL_MS,
    () => this.runDue().then(() => undefined),
    (err) =>
      this.logger.error('IdentityRecheckService tick failed', err as Error),
    IdentityRecheckService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: IdentityGateService,
  ) {}

  onModuleInit() {
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  // ---------------------------------------------------------- enqueue

  /** In the caller's transaction: this offer is re-checked once the
   * change commits. Joins a waiting (PENDING) re-check of the same offer -
   * the re-check reads the committed state when it runs. */
  async enqueueRecheck(
    tx: Prisma.TransactionClient,
    offerId: string,
    cause: string,
    correlationId: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO identity_recheck_jobs
        (id, kind, "vendorOfferId", cause, "correlationId", "updatedAt")
      VALUES (${randomUUID()}, 'RECHECK'::"IdentityRecheckKind", ${offerId},
              ${cause}, ${correlationId}, now())
      ON CONFLICT ("vendorOfferId")
        WHERE "kind" = 'RECHECK' AND "status" = 'PENDING'
      DO UPDATE SET cause = EXCLUDED.cause,
                    "correlationId" = EXCLUDED."correlationId",
                    "updatedAt" = now()
      RETURNING id`;
    return rows[0].id;
  }

  /** In the report's own transaction: the report's escalation (identity
   * evidence + the admin's request) for the link AS REPORTED. One job per
   * report, ever (a repeated report keeps the first one's link). */
  async enqueueReport(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      offerVariantId: string;
      reportId: string;
      reporterUserId: string;
      reported: ReportedLink;
      correlationId: string;
    },
  ): Promise<string> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO identity_recheck_jobs
        (id, kind, "vendorOfferId", "offerVariantId", "reportId",
         "reporterUserId", "reportedCanonicalProductId",
         "reportedCanonicalVariantId", "reportedIdentityRevision",
         cause, "correlationId", "updatedAt")
      VALUES (${randomUUID()}, 'REPORT'::"IdentityRecheckKind", ${input.offerId},
              ${input.offerVariantId}, ${input.reportId}, ${input.reporterUserId},
              ${input.reported.canonicalProductId},
              ${input.reported.canonicalVariantId},
              ${input.reported.identityRevision},
              'a shopper match report', ${input.correlationId}, now())
      ON CONFLICT ("reportId") WHERE "kind" = 'REPORT' DO NOTHING
      RETURNING id`;
    if (rows[0]) return rows[0].id;
    const existing = await tx.identityRecheckJob.findFirstOrThrow({
      where: { kind: 'REPORT', reportId: input.reportId },
      select: { id: true },
    });
    return existing.id;
  }

  // -------------------------------------------------------------- run

  /** Right after the caller's commit: run THIS job if it is due and not
   * already taken. Never throws for the job's own failure - the answer
   * says what happened, and a failure stays on the job for the retry.
   * null: no such job (its transaction rolled back). */
  async runNow(jobId: string): Promise<RecheckRun | null> {
    const claimed = await this.claim(jobId);
    if (claimed) await this.process(claimed);
    return this.read(jobId);
  }

  /** The periodic tick (and tests): every due job, oldest first. */
  async runDue(max = TICK_MAX_JOBS): Promise<number> {
    let handled = 0;
    while (handled < max) {
      const claimed = await this.claim(null);
      if (!claimed) break;
      await this.process(claimed);
      handled += 1;
    }
    return handled;
  }

  private async claim(jobId: string | null): Promise<JobRow | null> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<JobRow[]>`
        SELECT id, kind, status, "vendorOfferId", "offerVariantId", "reportId",
               "reporterUserId", "reportedCanonicalProductId", "reportedCanonicalVariantId",
               "reportedIdentityRevision", cause, "correlationId", "lockToken", "attemptCount"
        FROM identity_recheck_jobs
        WHERE (${jobId}::text IS NULL OR id = ${jobId})
          AND ((status IN ('PENDING', 'FAILED') AND "availableAt" <= now())
            OR (status = 'PROCESSING'
                AND "lockedAt" < now() - make_interval(secs => ${LEASE_SECONDS})))
        ORDER BY "availableAt" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`;
      const row = rows[0];
      if (!row) return null;
      if (
        row.status === 'PROCESSING' &&
        row.attemptCount >= RECHECK_MAX_ATTEMPTS
      ) {
        // abandoned at the ceiling: give up visibly
        await tx.$executeRaw`
          UPDATE identity_recheck_jobs
          SET status = 'DEAD', "lockToken" = NULL, "lockedAt" = NULL,
              "lastError" = COALESCE("lastError", 'abandoned while processing at the attempt ceiling'),
              "updatedAt" = now()
          WHERE id = ${row.id}`;
        this.logger.error(
          `identity ${row.kind} job ${row.id} (offer ${row.vendorOfferId}) is DEAD: abandoned at the attempt ceiling`,
        );
        return null;
      }
      const lockToken = randomUUID();
      await tx.$executeRaw`
        UPDATE identity_recheck_jobs
        SET status = 'PROCESSING', "lockedAt" = now(), "lockToken" = ${lockToken},
            "attemptCount" = "attemptCount" + 1, "updatedAt" = now()
        WHERE id = ${row.id}`;
      return {
        ...row,
        status: 'PROCESSING',
        lockToken,
        attemptCount: row.attemptCount + 1,
      };
    });
  }

  private async process(job: JobRow): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const mine = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM identity_recheck_jobs
          WHERE id = ${job.id} AND status = 'PROCESSING' AND "lockToken" = ${job.lockToken}
          FOR UPDATE`;
        if (!mine[0]) return; // reclaimed by another worker meanwhile
        const outcome = await this.work(tx, job);
        await tx.$executeRaw`
          UPDATE identity_recheck_jobs
          SET status = 'DONE', outcome = ${outcome}, "completedAt" = now(),
              "lockToken" = NULL, "lockedAt" = NULL, "lastError" = NULL,
              "updatedAt" = now()
          WHERE id = ${job.id} AND "lockToken" = ${job.lockToken}`;
      });
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(
        0,
        1000,
      );
      const rows = await this.prisma.$queryRaw<{ status: RecheckJobStatus }[]>`
        UPDATE identity_recheck_jobs
        SET status = CASE WHEN "attemptCount" >= ${RECHECK_MAX_ATTEMPTS}
                          THEN 'DEAD'::"IdentityRecheckStatus"
                          ELSE 'FAILED'::"IdentityRecheckStatus" END,
            "availableAt" = clock_timestamp() + make_interval(secs => ${recheckBackoffSeconds(job.attemptCount)}),
            "lastError" = ${message}, "lockToken" = NULL, "lockedAt" = NULL,
            "updatedAt" = now()
        WHERE id = ${job.id} AND "lockToken" = ${job.lockToken}
        RETURNING status`;
      this.logger.error(
        `identity ${job.kind} job ${job.id} (offer ${job.vendorOfferId}) failed, attempt ${job.attemptCount}/${RECHECK_MAX_ATTEMPTS} -> ${rows[0]?.status ?? 'not ours any more'}: ${message}`,
      );
    }
  }

  private async work(
    tx: Prisma.TransactionClient,
    job: JobRow,
  ): Promise<string> {
    if (job.kind === 'RECHECK') {
      return this.gate.reassessIn(
        tx,
        job.vendorOfferId,
        job.cause,
        job.correlationId,
      );
    }
    const r = await this.gate.recordReport(tx, {
      offerVariantId: job.offerVariantId!,
      reporterUserId: job.reporterUserId!,
      reportId: job.reportId!,
      reported: {
        canonicalProductId: job.reportedCanonicalProductId!,
        canonicalVariantId: job.reportedCanonicalVariantId!,
        identityRevision: job.reportedIdentityRevision!,
      },
      correlationId: job.correlationId,
    });
    return r.request_id ? `${r.status} ${r.request_id}` : r.status;
  }

  private async read(jobId: string): Promise<RecheckRun | null> {
    const j = await this.prisma.identityRecheckJob.findUnique({
      where: { id: jobId },
      select: { id: true, status: true, outcome: true, lastError: true },
    });
    if (!j) return null;
    return {
      job_id: j.id,
      status: j.status,
      outcome: j.outcome,
      error: j.status === 'DONE' ? null : j.lastError,
    };
  }

  // ------------------------------------------------------------ admin

  /** The platform admin's explicit retry of a DEAD (or FAILED) job: run
   * now with a fresh attempt budget (claimed directly - never a second
   * waiting job). A new failure leaves it FAILED, retried as usual. */
  async retry(jobId: string): Promise<RecheckRun | null> {
    const lockToken = randomUUID();
    const rows = await this.prisma.$queryRaw<JobRow[]>`
      UPDATE identity_recheck_jobs
      SET status = 'PROCESSING', "attemptCount" = 1, "lockToken" = ${lockToken},
          "lockedAt" = now(), "updatedAt" = now()
      WHERE id = ${jobId} AND status IN ('DEAD', 'FAILED')
      RETURNING id, kind, status, "vendorOfferId", "offerVariantId", "reportId",
                "reporterUserId", "reportedCanonicalProductId", "reportedCanonicalVariantId",
               "reportedIdentityRevision", cause, "correlationId", "lockToken", "attemptCount"`;
    if (rows[0]) {
      await this.process(rows[0]);
      return this.read(jobId);
    }
    const exists = await this.prisma.identityRecheckJob.findUnique({
      where: { id: jobId },
      select: { id: true },
    });
    if (!exists)
      throw new NotFoundException({
        code: 'IDENTITY_RECHECK_JOB_NOT_FOUND',
        message: 'Identity re-check job not found',
      });
    return this.read(jobId); // DONE / PENDING / PROCESSING: nothing to retry
  }
}
