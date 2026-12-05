import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  EscalationStatus,
  escalationStatus,
  IdentityRecheckService,
  ReportedLink,
} from './identity-recheck.service';

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/**
 * Sprint 17b (FR-MATCH-005, Option A approved): a signed-in customer
 * reports the CURRENT confirmed match on one of their own offer-variant
 * views as wrong. Never accepts a candidate id - the current candidate
 * is always derived server-side from offer_variant_id (see report()
 * below), so BOLA is closed by construction rather than by an added
 * check.
 *
 * Unifies two originating shapes into the SAME underlying mechanism:
 * - non-exact (MatchReviewCandidate already exists, created by
 *   MatchingService.searchNonExactCandidates() and APPROVED via
 *   MatchReviewController.decide())
 * - exact-identifier (no MatchReviewCandidate ever existed - this is
 *   the FIRST report against it, so one is synthesized on the fly,
 *   source=EXACT_IDENTIFIER, score=1.0, reusing the table's own
 *   existing @@unique([offerVariantId, canonicalVariantId]) constraint
 *   for atomicity exactly like MatchingService.searchNonExactCandidates()
 *   already does for the non-exact path)
 *
 * Owner-visible surface is an aggregate count only (see
 * MatchReviewController's own queue read) - note content and reporter
 * identity are never exposed to the owner, same sensitivity class as
 * every other free-text field in this codebase that stays
 * reporter/platform-only.
 */
@Injectable()
export class MatchReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly recheck: IdentityRecheckService,
  ) {}

  async report(
    userId: string,
    offerVariantId: string,
    note: string | undefined,
    correlationId: string,
  ): Promise<{
    id: string;
    candidate_id: string;
    /** The escalation's ACTUAL state - see escalationStatus(). */
    identity_escalation: EscalationStatus;
  }> {
    // "Must be a real customer, not just any session" (review-round
    // instruction): every account created via register() or a
    // first-time staff-invite-accept also gets a CustomerProfile in the
    // same transaction (see CustomersController's own comment) - an
    // account that somehow has neither (none exist today, but this is
    // the same defensive check every other /customers/me/* route
    // already performs) is rejected rather than trusted on
    // SessionAuthGuard alone.
    const customer = await this.prisma.customerProfile.findUnique({
      where: { userId },
    });
    if (!customer) {
      throw new ForbiddenException({
        code: 'NOT_A_CUSTOMER',
        message: 'This action requires a customer account',
      });
    }

    const variant = await this.prisma.offerVariant.findUnique({
      where: { id: offerVariantId },
      include: { vendorOffer: { include: { vendor: true } } },
    });
    // Same "don't confirm or deny existence to a non-eligible caller"
    // BOLA convention used throughout this codebase - a hidden/
    // unpublished vendor's offer 404s exactly like a nonexistent one.
    if (
      !variant ||
      !variant.vendorOffer.vendor.storefrontPublished ||
      variant.vendorOffer.vendor.status !== 'ACTIVE'
    ) {
      throw new NotFoundException({
        code: 'OFFER_VARIANT_NOT_FOUND',
        message: 'Offer variant not found',
      });
    }
    if (!variant.canonicalVariantId) {
      throw new ConflictException({
        code: 'OFFER_NOT_MATCHED',
        message: 'This offer is not currently matched to anything',
      });
    }
    const canonicalVariantId = variant.canonicalVariantId;
    // the link as read before the transaction - compared in it, value by value
    const seen = {
      canonicalProductId: variant.vendorOffer.canonicalProductId,
      identityRevision: variant.vendorOffer.identityRevision,
    };

    const result = await this.prisma.$transaction(async (tx) => {
      // Phase 5.2: the link being reported, as it is now - model, exact
      // link and the offer's identityRevision read in ONE statement (one
      // consistent snapshot). It must be EXACTLY the link read above
      // (all three values - a same exact-variant id under another model,
      // or the same link at another revision, is a different link); the
      // job keeps it, so the escalation is about THIS link only. Any
      // difference rolls back the whole transaction: no report, no
      // candidate, no job for a state the shopper did not see.
      const reported = await this.reportedLink(tx, offerVariantId);
      if (
        !reported ||
        reported.canonicalVariantId !== canonicalVariantId ||
        reported.canonicalProductId !== seen.canonicalProductId ||
        reported.identityRevision !== seen.identityRevision
      ) {
        throw new ConflictException({
          code: 'OFFER_MATCH_CHANGED',
          message:
            'This match changed while it was being reported - reload and report again if it is still wrong',
        });
      }
      const existing = await tx.matchReviewCandidate.findUnique({
        where: {
          offerVariantId_canonicalVariantId: {
            offerVariantId,
            canonicalVariantId,
          },
        },
      });

      let candidateId: string;
      if (existing) {
        candidateId = existing.id;
      } else {
        // No MatchReviewCandidate has ever existed for this pair - only
        // valid if the link came from the exact-identifier path (a
        // non-exact APPROVED link always has a candidate row, since
        // that row is literally what decide() approves and rows are
        // never deleted).
        if (variant.matchProposalStatus !== 'CONFIRMED') {
          throw new ConflictException({
            code: 'MATCH_NOT_REPORTABLE',
            message: 'This match cannot be reported',
          });
        }
        candidateId = await this.getOrCreateExactIdentifierCandidate(
          tx,
          variant.vendorId,
          offerVariantId,
          canonicalVariantId,
          userId,
          correlationId,
        );
      }

      const reportId = await this.lockCreateReportAndMaybeRequeue(
        tx,
        candidateId,
        userId,
        note,
        correlationId,
      );
      // Phase 5.2: the report is also identity EVIDENCE and puts the link
      // on the platform admin's list. That escalation is written HERE, in
      // the report's own transaction (no report without it), and runs right
      // after the commit - it cannot run inside this transaction: the
      // report path holds the candidate, the identity work locks the model
      // first. One job per report: a repeated report is idempotent.
      const jobId = await this.recheck.enqueueReport(tx, {
        offerId: variant.vendorOfferId,
        offerVariantId,
        reportId,
        reporterUserId: userId,
        reported,
        correlationId,
      });
      return { id: reportId, candidate_id: candidateId, jobId };
    });

    const run = await this.recheck.runNow(result.jobId);
    return {
      id: result.id,
      candidate_id: result.candidate_id,
      identity_escalation: escalationStatus(run),
    };
  }

  private async reportedLink(
    tx: Prisma.TransactionClient,
    offerVariantId: string,
  ): Promise<ReportedLink | null> {
    const rows = await tx.$queryRaw<
      {
        canonicalVariantId: string | null;
        canonicalProductId: string | null;
        identityRevision: number;
      }[]
    >`
      SELECT ov."canonicalVariantId", vo."canonicalProductId", vo."identityRevision"
      FROM offer_variants ov
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      WHERE ov.id = ${offerVariantId}`;
    const r = rows[0];
    if (!r?.canonicalVariantId || !r.canonicalProductId) return null;
    return {
      canonicalProductId: r.canonicalProductId,
      canonicalVariantId: r.canonicalVariantId,
      identityRevision: Number(r.identityRevision),
    };
  }

  /**
   * Review-round fix: the candidate must be locked and this reporter's
   * own MatchReport row created (or found, if a duplicate) BEFORE any
   * decision is made about requeuing - and that decision must use the
   * explicit created/duplicate outcome, never "does a candidate row for
   * this pair exist". A same-reporter duplicate (even one submitted
   * after the candidate was later decided, via a fresh idempotency key)
   * must never reopen the queue or write a second audit entry, and
   * requeuing itself only ever happens for the single, literal
   * first-ever MatchReport recorded against this candidate - every
   * later report (same or different reporter) only ever grows the
   * aggregate count the owner sees, never re-triggers a review-state
   * change. Locking the candidate FOR UPDATE first (before the report
   * insert) serializes two concurrent first-ever reports from different
   * reporters on the same candidate, so only one of them ever observes
   * reportCount === 1 and requeues/audits.
   */
  private async lockCreateReportAndMaybeRequeue(
    tx: Prisma.TransactionClient,
    candidateId: string,
    reporterUserId: string,
    note: string | undefined,
    correlationId: string,
  ): Promise<string> {
    await tx.$queryRaw`SELECT id FROM match_review_candidates WHERE id = ${candidateId} FOR UPDATE`;

    const { reportId, created } = await this.createReportIdempotent(
      tx,
      candidateId,
      reporterUserId,
      note,
    );
    if (!created) {
      return reportId;
    }

    const reportCount = await tx.matchReport.count({
      where: { candidateId },
    });
    if (reportCount !== 1) {
      return reportId;
    }

    const locked = await tx.matchReviewCandidate.findUniqueOrThrow({
      where: { id: candidateId },
    });
    if (locked.status !== 'PENDING') {
      await tx.matchReviewCandidate.update({
        where: { id: candidateId },
        data: { status: 'PENDING', decidedAt: null },
      });
      await this.auditLog.record(
        {
          actorId: reporterUserId,
          correlationId,
          action: 'match_review_candidate.requeued_from_report',
          entityType: 'MatchReviewCandidate',
          entityId: candidateId,
          beforeState: { status: locked.status },
          afterState: { status: 'PENDING' },
        },
        tx,
      );
    }
    return reportId;
  }

  /** Atomic get-or-create reusing the table's own existing
   * (offerVariantId, canonicalVariantId) unique constraint - SAVEPOINT-
   * protected so a losing concurrent create never poisons the rest of
   * this transaction (same technique OutboxRelayService.createNotification()
   * already established, Sprint 19). */
  private async getOrCreateExactIdentifierCandidate(
    tx: Prisma.TransactionClient,
    vendorId: string,
    offerVariantId: string,
    canonicalVariantId: string,
    userId: string,
    correlationId: string,
  ): Promise<string> {
    await tx.$executeRaw`SAVEPOINT create_exact_candidate`;
    try {
      const created = await tx.matchReviewCandidate.create({
        data: {
          vendorId,
          offerVariantId,
          canonicalVariantId,
          score: 1.0,
          status: 'PENDING',
          source: 'EXACT_IDENTIFIER',
        },
      });
      await tx.$executeRaw`RELEASE SAVEPOINT create_exact_candidate`;
      await this.auditLog.record(
        {
          actorId: userId,
          correlationId,
          action: 'match_review_candidate.created_from_exact_report',
          entityType: 'MatchReviewCandidate',
          entityId: created.id,
          afterState: { source: 'EXACT_IDENTIFIER', status: 'PENDING' },
        },
        tx,
      );
      return created.id;
    } catch (err) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT create_exact_candidate`;
      if (!isUniqueViolation(err)) throw err;
      // Lost the race to another concurrent report on the same pair -
      // just return the winner's id; the caller (report()) always
      // funnels every path through lockCreateReportAndMaybeRequeue()
      // afterward, so there is nothing further to do here.
      const race = await tx.matchReviewCandidate.findUniqueOrThrow({
        where: {
          offerVariantId_canonicalVariantId: {
            offerVariantId,
            canonicalVariantId,
          },
        },
      });
      return race.id;
    }
  }

  /** SAVEPOINT-protected idempotent create against
   * @@unique([candidateId, reporterUserId]) - a second report from the
   * same customer on the same candidate is a benign no-op, never a
   * duplicate row, never a raw 500. `created` tells the caller which
   * outcome occurred, explicitly - never inferred from whether a
   * candidate row pre-existed. */
  private async createReportIdempotent(
    tx: Prisma.TransactionClient,
    candidateId: string,
    reporterUserId: string,
    note: string | undefined,
  ): Promise<{ reportId: string; created: boolean }> {
    await tx.$executeRaw`SAVEPOINT create_report`;
    try {
      const report = await tx.matchReport.create({
        data: { candidateId, reporterUserId, note },
      });
      await tx.$executeRaw`RELEASE SAVEPOINT create_report`;
      return { reportId: report.id, created: true };
    } catch (err) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT create_report`;
      if (!isUniqueViolation(err)) throw err;
      const existingReport = await tx.matchReport.findUniqueOrThrow({
        where: {
          candidateId_reporterUserId: { candidateId, reporterUserId },
        },
      });
      return { reportId: existingReport.id, created: false };
    }
  }
}
