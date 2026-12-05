import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  EvidenceActor,
  IdentityEvidenceService,
  SYSTEM_GATE,
} from './identity-evidence.service';
import {
  decideForAdmin,
  decideForSeller,
  evidenceFingerprint,
  InForceEvidence,
  MissingReason,
  reassessPlan,
  SELLER_CONFIRM_KINDS,
  variantLinkSupported,
} from './identity-gate';
import {
  IdentityActor,
  IdentityLinkSource,
  IdentitySnapshot,
  OfferIdentityService,
  VariantLinkInput,
} from './offer-identity.service';

export type RequestOrigin =
  | 'SELLER_EXACT_PROPOSAL'
  | 'SELLER_REVIEW_CANDIDATE'
  | 'LEGACY_LINK'
  | 'SYSTEM_DISPUTE'
  | 'ADMIN_DISPUTE'
  | 'REPORT';

/** Origins the store itself may settle by (re)confirming with strong
 * evidence; the others always need the platform admin. */
const SELLER_SETTLEABLE: ReadonlySet<RequestOrigin> = new Set([
  'SELLER_EXACT_PROPOSAL',
  'SELLER_REVIEW_CANDIDATE',
  'LEGACY_LINK',
  'SYSTEM_DISPUTE',
]);

export type GateOutcome =
  | {
      outcome: 'LINKED';
      trust: 'CORROBORATED' | 'VERIFIED';
      request_id: string | null;
      missing: MissingReason[];
      /** exact links asked for but without strong evidence for the pair */
      variant_links_not_written: string[];
    }
  | {
      outcome: 'PENDING_ADMIN';
      trust: null;
      request_id: string;
      missing: MissingReason[];
      variant_links_not_written: string[];
    };

export type ReassessResult =
  'UNCHANGED' | 'DISPUTED' | 'VARIANTS_UNLINKED' | 'NOT_LINKED';

interface VariantLinkJson {
  offer_variant_id: string;
  canonical_variant_id: string;
}

function toJsonLinks(links: VariantLinkInput[]): VariantLinkJson[] {
  return links.map((l) => ({
    offer_variant_id: l.offerVariantId,
    canonical_variant_id: l.canonicalVariantId,
  }));
}

function fromJsonLinks(value: Prisma.JsonValue): VariantLinkInput[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((l) => l as Record<string, unknown>)
    .filter(
      (l) =>
        typeof l?.offer_variant_id === 'string' &&
        typeof l?.canonical_variant_id === 'string',
    )
    .map((l) => ({
      offerVariantId: l.offer_variant_id as string,
      canonicalVariantId: l.canonical_variant_id as string,
    }));
}

function actorOf(actor: IdentityActor): EvidenceActor {
  return actor.userId
    ? { type: 'USER', userId: actor.userId, role: actor.role }
    : { type: 'SYSTEM', userId: null, role: actor.role };
}

const SYSTEM_ACTOR: IdentityActor = { userId: null, role: 'SYSTEM' };

/**
 * VIA Phase 5 batch 2 - the evidence gate's workflows. Every link goes
 * through OfferIdentityService.link() (which re-checks the evidence); this
 * service decides WHICH evidence is recorded and whether a link is made
 * now or waits for the platform admin as an identity verification request.
 *
 * Lock order (unchanged): canonical_products (sorted) -> vendor_offers ->
 * offer_variants -> identity_verification_requests.
 */
@Injectable()
export class IdentityGateService {
  private readonly logger = new Logger(IdentityGateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly evidence: IdentityEvidenceService,
    private readonly identity: OfferIdentityService,
    private readonly auditLog: AuditLogService,
  ) {}

  // ------------------------------------------------------------ helpers

  private async lockPair(
    tx: Prisma.TransactionClient,
    offerId: string,
    productIds: (string | null)[],
  ) {
    for (const id of [
      ...new Set(productIds.filter((p): p is string => !!p)),
    ].sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${id} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${offerId} FOR UPDATE`;
    const offer = await tx.vendorOffer.findUnique({
      where: { id: offerId },
      select: {
        id: true,
        vendorId: true,
        canonicalProductId: true,
        identityTrust: true,
      },
    });
    if (!offer) {
      throw new NotFoundException({
        code: 'VENDOR_OFFER_NOT_FOUND',
        message: 'Offer not found',
      });
    }
    return offer;
  }

  private async lockRequest(tx: Prisma.TransactionClient, requestId: string) {
    const pre = await tx.identityVerificationRequest.findUnique({
      where: { id: requestId },
      select: { vendorOfferId: true, canonicalProductId: true },
    });
    if (!pre) throw requestNotFound();
    const current = await tx.vendorOffer.findUnique({
      where: { id: pre.vendorOfferId },
      select: { canonicalProductId: true },
    });
    const offer = await this.lockPair(tx, pre.vendorOfferId, [
      pre.canonicalProductId,
      current?.canonicalProductId ?? null,
    ]);
    if (offer.canonicalProductId !== (current?.canonicalProductId ?? null)) {
      throw new ConflictException({
        code: 'IDENTITY_CHANGED_CONCURRENTLY',
        message:
          "The offer's identity changed while this request was running - reload and try again",
      });
    }
    await tx.$queryRaw`SELECT id FROM identity_verification_requests WHERE id = ${requestId} FOR UPDATE`;
    const request = await tx.identityVerificationRequest.findUniqueOrThrow({
      where: { id: requestId },
    });
    return { request, offer };
  }

  private assertPending(request: { status: string }) {
    if (request.status !== 'PENDING') {
      throw new ConflictException({
        code: 'IDENTITY_REQUEST_NOT_PENDING',
        message: `This request is already ${request.status}`,
      });
    }
  }

  /**
   * One PENDING request per (offer, model) - the partial unique index
   * enforces it; INSERT ... ON CONFLICT DO NOTHING keeps this free of
   * extra locks. An existing PENDING request of the same origin is
   * updated; one of another origin is SUPERSEDED by the new one (unless
   * `keepExisting`, e.g. a report on a link already under review).
   */
  async upsertPending(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      origin: RequestOrigin;
      variantLinks: VariantLinkInput[];
      missing: MissingReason[];
      fingerprint: string;
      sourceRef: string | null;
      requestedByUserId: string | null;
      keepExisting?: boolean;
    },
  ): Promise<string> {
    const existing = await tx.identityVerificationRequest.findFirst({
      where: {
        vendorOfferId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        status: 'PENDING',
      },
    });
    if (existing && (existing.origin === input.origin || input.keepExisting)) {
      const merged = new Map(
        fromJsonLinks(existing.variantLinks).map((l) => [l.offerVariantId, l]),
      );
      for (const l of input.variantLinks) merged.set(l.offerVariantId, l);
      await tx.identityVerificationRequest.update({
        where: { id: existing.id },
        data: {
          variantLinks: toJsonLinks([
            ...merged.values(),
          ]) as unknown as Prisma.InputJsonValue,
          missing: input.missing,
          evidenceFingerprint: input.fingerprint,
        },
      });
      return existing.id;
    }
    if (existing) {
      await tx.identityVerificationRequest.update({
        where: { id: existing.id },
        data: {
          status: 'SUPERSEDED',
          decidedAt: new Date(),
          decisionNote: `superseded by a ${input.origin} request`,
        },
      });
    }
    const offer = await tx.vendorOffer.findUniqueOrThrow({
      where: { id: input.offerId },
      select: { vendorId: true },
    });
    const id = randomUUID();
    const links = JSON.stringify(toJsonLinks(input.variantLinks));
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO identity_verification_requests
        (id, "vendorId", "vendorOfferId", "canonicalProductId", "variantLinks",
         origin, status, missing, "evidenceFingerprint", "sourceRef",
         "requestedByUserId", "createdAt", "updatedAt")
      VALUES (${id}, ${offer.vendorId}, ${input.offerId}, ${input.canonicalProductId},
              ${links}::jsonb, ${input.origin}::"IdentityRequestOrigin",
              'PENDING'::"IdentityRequestStatus", ${input.missing}::text[],
              ${input.fingerprint}, ${input.sourceRef}, ${input.requestedByUserId},
              now(), now())
      ON CONFLICT ("vendorOfferId", "canonicalProductId") WHERE status = 'PENDING'
      DO NOTHING
      RETURNING id`;
    if (inserted.length > 0) return inserted[0].id;
    // a concurrent writer created it first - use theirs
    const raced = await tx.identityVerificationRequest.findFirstOrThrow({
      where: {
        vendorOfferId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        status: 'PENDING',
      },
      select: { id: true },
    });
    return raced.id;
  }

  /** Rejection memory: the same evidence the admin already rejected. */
  private async rejectedWithSameEvidence(
    tx: Prisma.TransactionClient,
    offerId: string,
    canonicalProductId: string,
    fingerprint: string,
  ): Promise<string | null> {
    const last = await tx.identityVerificationRequest.findFirst({
      where: { vendorOfferId: offerId, canonicalProductId, status: 'REJECTED' },
      orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, evidenceFingerprint: true },
    });
    return last && last.evidenceFingerprint === fingerprint ? last.id : null;
  }

  private async linkCorroborated(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      wanted: VariantLinkInput[];
      inForce: InForceEvidence[];
      actor: IdentityActor;
      source: IdentityLinkSource;
      correlationId: string;
      evidenceNote: Record<string, unknown>;
    },
  ) {
    const supported = input.wanted.filter((l) =>
      variantLinkSupported(
        input.inForce,
        l.offerVariantId,
        l.canonicalVariantId,
      ),
    );
    // an exact link already standing is left as it is
    const current = await tx.offerVariant.findMany({
      where: { id: { in: supported.map((l) => l.offerVariantId) } },
      select: { id: true, canonicalVariantId: true },
    });
    const toLink = supported.filter((l) => {
      const c = current.find((v) => v.id === l.offerVariantId);
      return (
        !c?.canonicalVariantId || c.canonicalVariantId === l.canonicalVariantId
      );
    });
    await this.identity.link(tx, {
      offerId: input.offerId,
      canonicalProductId: input.canonicalProductId,
      variantLinks: toLink,
      actor: input.actor,
      source: input.source,
      trust: 'CORROBORATED',
      evidence: input.evidenceNote,
      correlationId: input.correlationId,
    });
    return input.wanted
      .filter((l) => !supported.includes(l))
      .map((l) => l.offerVariantId);
  }

  private async closeAsApproved(
    tx: Prisma.TransactionClient,
    requestId: string,
    decidedByUserId: string | null,
    note: string,
    fingerprint: string,
  ) {
    await tx.identityVerificationRequest.update({
      where: { id: requestId },
      data: {
        status: 'APPROVED',
        decidedAt: new Date(),
        decidedByUserId,
        decisionNote: note,
        evidenceFingerprint: fingerprint,
      },
    });
  }

  // ------------------------------------------------------- store paths

  /**
   * The store confirms "my offer is this model" (an exact-identifier
   * proposal or a review candidate). Linked now only when the gate
   * passes; otherwise the request waits for the platform admin.
   */
  async sellerConfirm(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      variantLinks: VariantLinkInput[];
      actor: IdentityActor;
      origin: 'SELLER_EXACT_PROPOSAL' | 'SELLER_REVIEW_CANDIDATE';
      sourceRef: string | null;
      correlationId: string;
    },
  ): Promise<GateOutcome> {
    await this.evidence.record(
      tx,
      {
        vendorOfferId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        kind: 'SELLER_CONFIRM',
        polarity: 'SUPPORTS',
        strength: 'MEDIUM',
        scope: 'PRODUCT',
        payload: {
          origin: input.origin,
          source_ref: input.sourceRef,
          variant_links: toJsonLinks(input.variantLinks),
        },
      },
      actorOf(input.actor),
      input.correlationId,
    );
    const inForce = await this.evidence.refreshDerived(
      tx,
      input.offerId,
      input.canonicalProductId,
      input.correlationId,
    );
    const fingerprint = evidenceFingerprint(inForce);
    const rejected = await this.rejectedWithSameEvidence(
      tx,
      input.offerId,
      input.canonicalProductId,
      fingerprint,
    );
    if (rejected) {
      throw new ConflictException({
        code: 'IDENTITY_REJECTED_SAME_EVIDENCE',
        message:
          'The platform admin already rejected this link on the same evidence - it needs new evidence (for example a valid GTIN) first',
        details: { rejected_request_id: rejected },
      });
    }
    const decision = decideForSeller(inForce);
    if (decision.trust) {
      const notWritten = await this.linkCorroborated(tx, {
        offerId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        wanted: input.variantLinks,
        inForce,
        actor: input.actor,
        source:
          input.origin === 'SELLER_EXACT_PROPOSAL'
            ? 'SELLER_CONFIRMED_EXACT_PROPOSAL'
            : 'SELLER_APPROVED_REVIEW_CANDIDATE',
        correlationId: input.correlationId,
        evidenceNote: { origin: input.origin, source_ref: input.sourceRef },
      });
      const pending = await tx.identityVerificationRequest.findFirst({
        where: {
          vendorOfferId: input.offerId,
          canonicalProductId: input.canonicalProductId,
          status: 'PENDING',
        },
        select: { id: true, origin: true },
      });
      if (pending && SELLER_SETTLEABLE.has(pending.origin as RequestOrigin)) {
        await this.closeAsApproved(
          tx,
          pending.id,
          input.actor.userId,
          'GATE_CORROBORATED',
          fingerprint,
        );
      }
      return {
        outcome: 'LINKED',
        trust: 'CORROBORATED',
        request_id: pending?.id ?? null,
        missing: [],
        variant_links_not_written: notWritten,
      };
    }
    const requestId = await this.upsertPending(tx, {
      offerId: input.offerId,
      canonicalProductId: input.canonicalProductId,
      origin: input.origin,
      variantLinks: input.variantLinks,
      missing: decision.missing,
      fingerprint,
      sourceRef: input.sourceRef,
      requestedByUserId: input.actor.userId,
    });
    return {
      outcome: 'PENDING_ADMIN',
      trust: null,
      request_id: requestId,
      missing: decision.missing,
      variant_links_not_written: [],
    };
  }

  /** The store confirms a waiting request again (e.g. after fixing its data). */
  async reconfirm(
    tx: Prisma.TransactionClient,
    requestId: string,
    actor: IdentityActor,
    correlationId: string,
  ): Promise<GateOutcome> {
    const { request } = await this.lockRequest(tx, requestId);
    if (request.vendorId !== actor.vendorId) throw requestNotFound();
    this.assertPending(request);
    await this.evidence.record(
      tx,
      {
        vendorOfferId: request.vendorOfferId,
        canonicalProductId: request.canonicalProductId,
        kind: 'SELLER_RECONFIRM',
        polarity: 'SUPPORTS',
        strength: 'MEDIUM',
        scope: 'PRODUCT',
        requestId,
        payload: { origin: request.origin },
      },
      actorOf(actor),
      correlationId,
    );
    const inForce = await this.evidence.refreshDerived(
      tx,
      request.vendorOfferId,
      request.canonicalProductId,
      correlationId,
    );
    const fingerprint = evidenceFingerprint(inForce);
    const decision = decideForSeller(inForce);
    const settleable = SELLER_SETTLEABLE.has(request.origin as RequestOrigin);
    if (settleable && decision.trust) {
      const notWritten = await this.linkCorroborated(tx, {
        offerId: request.vendorOfferId,
        canonicalProductId: request.canonicalProductId,
        wanted: fromJsonLinks(request.variantLinks),
        inForce,
        actor,
        source: 'SELLER_RECONFIRMED',
        correlationId,
        evidenceNote: { request_id: requestId, origin: request.origin },
      });
      await this.closeAsApproved(
        tx,
        requestId,
        actor.userId,
        'GATE_CORROBORATED',
        fingerprint,
      );
      return {
        outcome: 'LINKED',
        trust: 'CORROBORATED',
        request_id: requestId,
        missing: [],
        variant_links_not_written: notWritten,
      };
    }
    const missing: MissingReason[] = settleable
      ? decision.missing
      : [
          ...new Set<MissingReason>([
            'ADMIN_DECISION',
            ...decision.missing.filter(
              (m) => m !== 'CURRENT_SELLER_CONFIRMATION',
            ),
          ]),
        ];
    await tx.identityVerificationRequest.update({
      where: { id: requestId },
      data: { missing, evidenceFingerprint: fingerprint },
    });
    return {
      outcome: 'PENDING_ADMIN',
      trust: null,
      request_id: requestId,
      missing,
      variant_links_not_written: [],
    };
  }

  /** The store no longer wants this link: the request closes, its
   * confirmations stop counting. */
  async withdraw(
    tx: Prisma.TransactionClient,
    requestId: string,
    actor: IdentityActor,
    correlationId: string,
  ) {
    const { request } = await this.lockRequest(tx, requestId);
    if (request.vendorId !== actor.vendorId) throw requestNotFound();
    this.assertPending(request);
    if (request.origin === 'REPORT') {
      throw new ConflictException({
        code: 'IDENTITY_REQUEST_NOT_WITHDRAWABLE',
        message:
          "A shopper's report on a link is settled by the platform admin",
      });
    }
    await this.evidence.record(
      tx,
      {
        vendorOfferId: request.vendorOfferId,
        canonicalProductId: request.canonicalProductId,
        kind: 'SELLER_WITHDRAW',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'PRODUCT',
        requestId,
      },
      actorOf(actor),
      correlationId,
    );
    await this.evidence.invalidateKinds(
      tx,
      request.vendorOfferId,
      request.canonicalProductId,
      ['SELLER_CONFIRM', 'SELLER_RECONFIRM', 'SELLER_CONFIRM_LEGACY'],
      actorOf(actor),
      'SELLER_WITHDREW',
      correlationId,
    );
    await this.resetUnacceptedProposal(tx, request);
    return tx.identityVerificationRequest.update({
      where: { id: requestId },
      data: {
        status: 'WITHDRAWN',
        decidedAt: new Date(),
        decidedByUserId: actor.userId,
        decisionNote: 'withdrawn by the store',
      },
    });
  }

  // ------------------------------------------------------- admin paths

  private async adminInspect(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      variantLinks: VariantLinkInput[];
      actor: IdentityActor;
      note: string;
      attachments: string[];
      invalidateEvidenceIds: string[];
      requestId: string | null;
      correlationId: string;
      expectedRevision?: number;
    },
  ) {
    const admin = actorOf(input.actor);
    for (const id of input.invalidateEvidenceIds) {
      const row = await tx.identityEvidence.findUnique({
        where: { id },
        select: { vendorOfferId: true, canonicalProductId: true },
      });
      if (
        !row ||
        row.vendorOfferId !== input.offerId ||
        row.canonicalProductId !== input.canonicalProductId
      ) {
        throw new NotFoundException({
          code: 'IDENTITY_EVIDENCE_NOT_FOUND',
          message: 'No evidence row with this id for this offer and model',
          details: { evidence_id: id },
        });
      }
      await this.evidence.invalidate(
        tx,
        id,
        admin,
        input.note,
        input.correlationId,
        input.requestId,
      );
    }
    await this.evidence.refreshDerived(
      tx,
      input.offerId,
      input.canonicalProductId,
      input.correlationId,
    );
    await this.evidence.record(
      tx,
      {
        vendorOfferId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        kind: 'ADMIN_INSPECTION',
        polarity: 'SUPPORTS',
        strength: 'STRONG',
        scope: 'PRODUCT',
        requestId: input.requestId,
        payload: { note: input.note, attachments: input.attachments },
      },
      admin,
      input.correlationId,
    );
    const [ovs, cvs] = await Promise.all([
      tx.offerVariant.findMany({
        where: { id: { in: input.variantLinks.map((l) => l.offerVariantId) } },
        select: { id: true, vendorOfferId: true },
      }),
      tx.canonicalProductVariant.findMany({
        where: {
          id: { in: input.variantLinks.map((l) => l.canonicalVariantId) },
        },
        select: { id: true, canonicalProductId: true },
      }),
    ]);
    for (const l of input.variantLinks) {
      const ov = ovs.find((v) => v.id === l.offerVariantId);
      const cv = cvs.find((v) => v.id === l.canonicalVariantId);
      if (
        !ov ||
        ov.vendorOfferId !== input.offerId ||
        !cv ||
        cv.canonicalProductId !== input.canonicalProductId
      ) {
        throw new UnprocessableEntityException({
          code: 'VARIANT_LINK_OUTSIDE_MODEL',
          message:
            "An exact variant link must pair this offer's variant with a variant of the model",
        });
      }
      await this.evidence.record(
        tx,
        {
          vendorOfferId: input.offerId,
          canonicalProductId: input.canonicalProductId,
          kind: 'ADMIN_INSPECTION',
          polarity: 'SUPPORTS',
          strength: 'STRONG',
          scope: 'VARIANT',
          offerVariantId: l.offerVariantId,
          canonicalVariantId: l.canonicalVariantId,
          requestId: input.requestId,
          payload: { note: input.note },
        },
        admin,
        input.correlationId,
      );
    }
    const inForce = await this.evidence.inForce(
      tx,
      input.offerId,
      input.canonicalProductId,
    );
    const decision = decideForAdmin(inForce);
    if (!decision.trust) {
      throw new ConflictException({
        code: 'IDENTITY_OPPOSING_EVIDENCE',
        message:
          'Evidence against this link is still in force - invalidate it explicitly (with a reason) in the same decision, or reject',
        details: {
          opposing_evidence: decision.opposing.map((e) => ({
            id: e.id,
            kind: e.kind,
            scope: e.scope,
          })),
        },
      });
    }
    const result = await this.identity.link(tx, {
      offerId: input.offerId,
      canonicalProductId: input.canonicalProductId,
      variantLinks: input.variantLinks,
      actor: input.actor,
      source: 'ADMIN_VERIFIED',
      trust: 'VERIFIED',
      reason: input.note,
      evidence: { request_id: input.requestId, attachments: input.attachments },
      correlationId: input.correlationId,
      expectedRevision: input.expectedRevision,
    });
    return { fingerprint: evidenceFingerprint(inForce), result };
  }

  /** The admin links an offer directly - only with an inspection (note). */
  async adminLink(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      variantLinks: VariantLinkInput[];
      actor: IdentityActor;
      note: string;
      attachments: string[];
      invalidateEvidenceIds: string[];
      correlationId: string;
      expectedRevision?: number;
    },
  ) {
    const current = await tx.vendorOffer.findUnique({
      where: { id: input.offerId },
      select: { canonicalProductId: true },
    });
    await this.lockPair(tx, input.offerId, [
      input.canonicalProductId,
      current?.canonicalProductId ?? null,
    ]);
    const { fingerprint, result } = await this.adminInspect(tx, {
      ...input,
      requestId: null,
    });
    const pending = await tx.identityVerificationRequest.findFirst({
      where: {
        vendorOfferId: input.offerId,
        canonicalProductId: input.canonicalProductId,
        status: 'PENDING',
      },
      select: { id: true, origin: true },
    });
    if (pending) {
      await this.recordDecision(
        tx,
        {
          ...pending,
          vendorOfferId: input.offerId,
          canonicalProductId: input.canonicalProductId,
        },
        input.actor,
        'APPROVED',
        input.note,
        input.correlationId,
      );
      await this.closeAsApproved(
        tx,
        pending.id,
        input.actor.userId,
        input.note,
        fingerprint,
      );
    }
    return result;
  }

  async adminApprove(
    tx: Prisma.TransactionClient,
    requestId: string,
    input: {
      actor: IdentityActor;
      note: string;
      attachments: string[];
      invalidateEvidenceIds: string[];
      variantLinks?: VariantLinkInput[];
      correlationId: string;
    },
  ) {
    const { request } = await this.lockRequest(tx, requestId);
    this.assertPending(request);
    const { fingerprint } = await this.adminInspect(tx, {
      offerId: request.vendorOfferId,
      canonicalProductId: request.canonicalProductId,
      variantLinks: input.variantLinks ?? fromJsonLinks(request.variantLinks),
      actor: input.actor,
      note: input.note,
      attachments: input.attachments,
      invalidateEvidenceIds: input.invalidateEvidenceIds,
      requestId,
      correlationId: input.correlationId,
    });
    await this.recordDecision(
      tx,
      request,
      input.actor,
      'APPROVED',
      input.note,
      input.correlationId,
    );
    await this.closeAsApproved(
      tx,
      requestId,
      input.actor.userId,
      input.note,
      fingerprint,
    );
    return tx.identityVerificationRequest.findUniqueOrThrow({
      where: { id: requestId },
    });
  }

  async adminReject(
    tx: Prisma.TransactionClient,
    requestId: string,
    input: { actor: IdentityActor; note: string; correlationId: string },
  ) {
    const { request } = await this.lockRequest(tx, requestId);
    this.assertPending(request);
    const inForce = await this.evidence.refreshDerived(
      tx,
      request.vendorOfferId,
      request.canonicalProductId,
      input.correlationId,
    );
    await this.recordDecision(
      tx,
      request,
      input.actor,
      'REJECTED',
      input.note,
      input.correlationId,
    );
    await this.resetUnacceptedProposal(tx, request);
    return tx.identityVerificationRequest.update({
      where: { id: requestId },
      data: {
        status: 'REJECTED',
        decidedAt: new Date(),
        decidedByUserId: input.actor.userId,
        decisionNote: input.note,
        evidenceFingerprint: evidenceFingerprint(inForce),
      },
    });
  }

  /**
   * The store's proposal / candidate was not accepted (admin rejection or
   * the store's own withdrawal): it goes back to "rejected", so its
   * identifier is editable again and a NEW one can be proposed later.
   */
  private async resetUnacceptedProposal(
    tx: Prisma.TransactionClient,
    request: {
      vendorOfferId: string;
      origin: string;
      sourceRef: string | null;
      variantLinks: Prisma.JsonValue;
    },
  ) {
    const wanted = fromJsonLinks(request.variantLinks).map(
      (l) => l.offerVariantId,
    );
    if (request.origin === 'SELLER_EXACT_PROPOSAL' && wanted.length > 0) {
      await tx.offerVariant.updateMany({
        where: {
          id: { in: wanted },
          vendorOfferId: request.vendorOfferId,
          matchProposalStatus: 'CONFIRMED',
          canonicalVariantId: null,
        },
        data: { matchProposalStatus: 'REJECTED' },
      });
    }
    if (request.origin === 'SELLER_REVIEW_CANDIDATE' && request.sourceRef) {
      await tx.matchReviewCandidate.updateMany({
        where: {
          id: request.sourceRef,
          status: 'APPROVED',
          offerVariant: { canonicalVariantId: null },
        },
        data: { status: 'REJECTED', decidedAt: new Date() },
      });
    }
  }

  private async recordDecision(
    tx: Prisma.TransactionClient,
    request: {
      id: string;
      vendorOfferId: string;
      canonicalProductId: string;
      origin: string;
    },
    actor: IdentityActor,
    decision: string,
    note: string,
    correlationId: string,
  ) {
    await this.evidence.record(
      tx,
      {
        vendorOfferId: request.vendorOfferId,
        canonicalProductId: request.canonicalProductId,
        kind: 'ADMIN_DECISION',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'PRODUCT',
        requestId: request.id,
        payload: { decision, note, origin: request.origin },
      },
      actorOf(actor),
      correlationId,
    );
  }

  /**
   * A link is doubted. PRODUCT scope: the whole model link ends (the
   * offer is shown on its own again) and a request keeps what was linked,
   * so it can be re-established. VARIANT scope: only that exact link ends.
   */
  async dispute(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      scope: 'PRODUCT' | 'VARIANT';
      offerVariantId?: string;
      actor: IdentityActor;
      origin: 'ADMIN_DISPUTE' | 'SYSTEM_DISPUTE';
      reason: string;
      correlationId: string;
    },
  ): Promise<{ before: IdentitySnapshot; request_id: string | null }> {
    const current = await tx.vendorOffer.findUnique({
      where: { id: input.offerId },
      select: { canonicalProductId: true },
    });
    const offer = await this.lockPair(tx, input.offerId, [
      current?.canonicalProductId ?? null,
    ]);
    const productId = offer.canonicalProductId;
    if (!productId) {
      throw new ConflictException({
        code: 'OFFER_NOT_LINKED',
        message: 'This offer is not linked to a shared model',
      });
    }
    const before = await this.identity.snapshot(tx, input.offerId);
    const who = actorOf(input.actor);
    if (input.scope === 'VARIANT') {
      const link = before.variant_links.find(
        (l) => l.offer_variant_id === input.offerVariantId,
      );
      if (!link) {
        throw new ConflictException({
          code: 'VARIANT_NOT_LINKED',
          message: 'This offer variant has no exact link',
        });
      }
      await this.evidence.invalidateKinds(
        tx,
        input.offerId,
        productId,
        ['GTIN_VALID_MATCH', 'BRAND_MPN_VARIANT', 'ADMIN_INSPECTION'],
        who,
        `VARIANT_DISPUTED: ${input.reason}`,
        input.correlationId,
        (e) =>
          e.scope === 'VARIANT' && e.offerVariantId === input.offerVariantId,
      );
      await this.recordDispute(
        tx,
        input,
        productId,
        link.offer_variant_id,
        link.canonical_variant_id,
      );
      await this.identity.unlinkVariant(tx, {
        offerId: input.offerId,
        offerVariantId: link.offer_variant_id,
        actor: input.actor,
        reason: input.reason,
        correlationId: input.correlationId,
      });
      // The disputed exact link's evidence may have been the model link's
      // only strong fact: re-check the model's own trust now, same
      // transaction (the locks are already held, in order).
      const after = await this.reassessIn(
        tx,
        input.offerId,
        'an exact-link dispute',
        input.correlationId,
      );
      if (after === 'DISPUTED') {
        const req = await tx.identityVerificationRequest.findFirst({
          where: {
            vendorOfferId: input.offerId,
            canonicalProductId: productId,
            status: 'PENDING',
          },
          select: { id: true },
        });
        return { before, request_id: req?.id ?? null };
      }
      return { before, request_id: null };
    }
    await this.evidence.invalidateKinds(
      tx,
      input.offerId,
      productId,
      [
        'SELLER_CONFIRM',
        'SELLER_RECONFIRM',
        'SELLER_CONFIRM_LEGACY',
        'ADMIN_INSPECTION',
      ],
      who,
      `DISPUTED: ${input.reason}`,
      input.correlationId,
    );
    await this.recordDispute(tx, input, productId, null, null);
    await this.identity.unlink(tx, {
      offerId: input.offerId,
      actor: input.actor,
      reason: input.reason,
      correlationId: input.correlationId,
    });
    const inForce = await this.evidence.inForce(tx, input.offerId, productId);
    const decision = decideForSeller(inForce);
    const missing: MissingReason[] =
      input.origin === 'ADMIN_DISPUTE'
        ? [
            'ADMIN_DECISION',
            ...decision.missing.filter((m) => m === 'OPPOSING_EVIDENCE'),
          ]
        : decision.missing;
    const requestId = await this.upsertPending(tx, {
      offerId: input.offerId,
      canonicalProductId: productId,
      origin: input.origin,
      variantLinks: before.variant_links.map((l) => ({
        offerVariantId: l.offer_variant_id,
        canonicalVariantId: l.canonical_variant_id,
      })),
      missing,
      fingerprint: evidenceFingerprint(inForce),
      sourceRef: null,
      requestedByUserId: input.actor.userId,
    });
    return { before, request_id: requestId };
  }

  private async recordDispute(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      actor: IdentityActor;
      origin: string;
      reason: string;
      scope: string;
      correlationId: string;
    },
    productId: string,
    offerVariantId: string | null,
    canonicalVariantId: string | null,
  ) {
    if (input.origin !== 'ADMIN_DISPUTE') return; // a system dispute's reason IS the opposing fact
    await this.evidence.record(
      tx,
      {
        vendorOfferId: input.offerId,
        canonicalProductId: productId,
        kind: 'ADMIN_DECISION',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: input.scope === 'VARIANT' ? 'VARIANT' : 'PRODUCT',
        offerVariantId,
        canonicalVariantId,
        payload: { decision: 'DISPUTED', reason: input.reason },
      },
      actorOf(input.actor),
      input.correlationId,
    );
  }

  // ------------------------------------------------- system re-checks

  /**
   * Re-checks a LINKED offer in its own transaction. Errors are NOT
   * swallowed: a caller that must not fail on them goes through
   * IdentityRecheckService (a durable, retried job written in the same
   * transaction as the change) - never a silent 'UNCHANGED'.
   */
  async reassess(
    offerId: string,
    cause: string,
    correlationId: string,
  ): Promise<ReassessResult> {
    return this.prisma.$transaction((tx) =>
      this.reassessIn(tx, offerId, cause, correlationId),
    );
  }

  /**
   * Re-checks a LINKED offer after its data (or its evidence) changed,
   * from the facts refreshed now (see reassessPlan):
   * - evidence against the link, or a trust level whose own condition no
   *   longer holds (e.g. CORROBORATED without any strong data evidence),
   *   ends the model link as a SYSTEM dispute: the offer is shown on its
   *   own again (price, stock, carts and orders untouched), the request
   *   keeps what was linked, the reason is in the unlink audit;
   * - otherwise the model link stays and only exact links without strong
   *   evidence for their own pair end.
   * Takes the identity locks itself (canonical_products -> vendor_offers),
   * so it runs in a transaction that holds none yet, or one that already
   * holds them in that order. Idempotent.
   */
  async reassessIn(
    tx: Prisma.TransactionClient,
    offerId: string,
    cause: string,
    correlationId: string,
  ): Promise<ReassessResult> {
    const current = await tx.vendorOffer.findUnique({
      where: { id: offerId },
      select: { canonicalProductId: true },
    });
    if (!current?.canonicalProductId) return 'NOT_LINKED';
    const offer = await this.lockPair(tx, offerId, [
      current.canonicalProductId,
    ]);
    if (
      offer.canonicalProductId !== current.canonicalProductId ||
      !offer.canonicalProductId
    ) {
      // linked elsewhere meanwhile: that change re-checked itself
      return 'UNCHANGED';
    }
    const productId = offer.canonicalProductId;
    const inForce = await this.evidence.refreshDerived(
      tx,
      offerId,
      productId,
      correlationId,
    );
    const snap = await this.identity.snapshot(tx, offerId);
    const plan = reassessPlan(
      inForce,
      offer.identityTrust as 'CORROBORATED' | 'VERIFIED' | null,
      snap.variant_links.map((l) => ({
        offerVariantId: l.offer_variant_id,
        canonicalVariantId: l.canonical_variant_id,
      })),
    );
    if (plan.endLink) {
      await this.dispute(tx, {
        offerId,
        scope: 'PRODUCT',
        actor: SYSTEM_ACTOR,
        origin: 'SYSTEM_DISPUTE',
        reason:
          plan.reason === 'OPPOSING_EVIDENCE'
            ? `evidence against the link after ${cause}`
            : `${offer.identityTrust} no longer holds after ${cause} (missing: ${plan.missing.join(', ')})`,
        correlationId,
      });
      return 'DISPUTED';
    }
    // (narrowed explicitly: this project compiles without strictNullChecks)
    const unlinkVariants = 'unlinkVariants' in plan ? plan.unlinkVariants : [];
    for (const offerVariantId of unlinkVariants) {
      await this.identity.unlinkVariant(tx, {
        offerId,
        offerVariantId,
        actor: SYSTEM_ACTOR,
        reason: `exact link without evidence after ${cause}`,
        correlationId,
      });
    }
    return unlinkVariants.length > 0 ? 'VARIANTS_UNLINKED' : 'UNCHANGED';
  }

  /**
   * A shopper reported an exact link - THAT link, as it was when reported
   * (model, exact variant link and the offer's identityRevision, kept on
   * the job atomically with the report). Escalated - REPORT evidence and
   * the link on the admin's list (once: while a request is pending,
   * further reports only add evidence) - only while the link is still
   * exactly that one, checked under the identity locks. If it changed
   * meanwhile (another model, another exact link, or unlinked and linked
   * again - the revision moved), the report stays recorded against the
   * link it was about (the match report row, the job's snapshot and an
   * audit entry) and nothing is attributed to the new link. Idempotent per
   * report. Runs as the durable REPORT job of IdentityRecheckService.
   */
  async recordReport(
    tx: Prisma.TransactionClient,
    input: {
      offerVariantId: string;
      reporterUserId: string;
      reportId: string;
      reported: {
        canonicalProductId: string;
        canonicalVariantId: string;
        identityRevision: number;
      };
      correlationId: string;
    },
  ): Promise<
    | { status: 'RECORDED'; request_id: string }
    | {
        status: 'ALREADY_RECORDED' | 'STALE_LINK' | 'NOT_LINKED';
        request_id: null;
      }
  > {
    const variant = await tx.offerVariant.findUniqueOrThrow({
      where: { id: input.offerVariantId },
      select: { vendorOfferId: true },
    });
    const offerId = variant.vendorOfferId;
    // the identity lock order (model -> offer), like every request writer;
    // with the offer locked, neither its link nor an exact link can move
    await this.lockPair(tx, offerId, [input.reported.canonicalProductId]);
    const already = await tx.identityEvidence.findFirst({
      where: {
        vendorOfferId: offerId,
        kind: 'REPORT',
        payload: { path: ['report_id'], equals: input.reportId },
      },
      select: { id: true },
    });
    if (already) return { status: 'ALREADY_RECORDED', request_id: null };
    const now = await tx.offerVariant.findUniqueOrThrow({
      where: { id: input.offerVariantId },
      select: {
        canonicalVariantId: true,
        vendorOffer: {
          select: { canonicalProductId: true, identityRevision: true },
        },
      },
    });
    const current = {
      canonical_product_id: now.vendorOffer.canonicalProductId,
      canonical_variant_id: now.canonicalVariantId,
      identity_revision: now.vendorOffer.identityRevision,
    };
    const same =
      current.canonical_product_id === input.reported.canonicalProductId &&
      current.canonical_variant_id === input.reported.canonicalVariantId &&
      current.identity_revision === input.reported.identityRevision;
    if (!same) {
      const status = current.canonical_product_id ? 'STALE_LINK' : 'NOT_LINKED';
      await this.auditLog.record(
        {
          actorId: null,
          correlationId: input.correlationId,
          action: 'match_report.identity_escalation_not_applied',
          entityType: 'MatchReport',
          entityId: input.reportId,
          beforeState: {
            reported_link: {
              offer_id: offerId,
              offer_variant_id: input.offerVariantId,
              canonical_product_id: input.reported.canonicalProductId,
              canonical_variant_id: input.reported.canonicalVariantId,
              identity_revision: input.reported.identityRevision,
            },
          },
          afterState: { outcome: status, current_link: current },
        },
        tx,
      );
      return { status, request_id: null };
    }
    const productId = input.reported.canonicalProductId;
    await this.evidence.record(
      tx,
      {
        vendorOfferId: offerId,
        canonicalProductId: productId,
        kind: 'REPORT',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'VARIANT',
        offerVariantId: input.offerVariantId,
        canonicalVariantId: input.reported.canonicalVariantId,
        payload: {
          report_id: input.reportId,
          identity_revision: input.reported.identityRevision,
        },
      },
      { type: 'USER', userId: input.reporterUserId, role: 'CUSTOMER' },
      input.correlationId,
    );
    const inForce = await this.evidence.inForce(tx, offerId, productId);
    const requestId = await this.upsertPending(tx, {
      offerId,
      canonicalProductId: productId,
      origin: 'REPORT',
      variantLinks: [],
      missing: ['ADMIN_DECISION'],
      fingerprint: evidenceFingerprint(inForce),
      sourceRef: input.reportId,
      requestedByUserId: null,
      keepExisting: true,
    });
    return { status: 'RECORDED', request_id: requestId };
  }

  // ------------------------------------------ D-1: legacy re-verification

  /**
   * D-1: a link made before the evidence gate (identityTrust NULL) is not
   * trusted as such. It ends (the offer is shown on its own; price, stock
   * and orders untouched) and a LEGACY_LINK request keeps exactly what was
   * linked; the store re-confirms (linked at once with strong evidence) or
   * the platform admin decides. Run explicitly (scripts/identity-legacy-
   * reverify.ts) - never by a migration.
   */
  async reverifyLegacy(
    tx: Prisma.TransactionClient,
    offerId: string,
    correlationId: string,
  ): Promise<{ converted: boolean; request_id: string | null }> {
    const current = await tx.vendorOffer.findUnique({
      where: { id: offerId },
      select: { canonicalProductId: true },
    });
    if (!current?.canonicalProductId)
      return { converted: false, request_id: null };
    const offer = await this.lockPair(tx, offerId, [
      current.canonicalProductId,
    ]);
    if (!offer.canonicalProductId || offer.identityTrust !== null) {
      return { converted: false, request_id: null };
    }
    const productId = offer.canonicalProductId;
    const before = await this.identity.snapshot(tx, offerId);
    const links = before.variant_links.map((l) => ({
      offerVariantId: l.offer_variant_id,
      canonicalVariantId: l.canonical_variant_id,
    }));
    await this.evidence.record(
      tx,
      {
        vendorOfferId: offerId,
        canonicalProductId: productId,
        kind: 'SELLER_CONFIRM_LEGACY',
        polarity: 'SUPPORTS',
        strength: 'WEAK',
        scope: 'PRODUCT',
        payload: {
          variant_links: toJsonLinks(links),
          identity_revision: before.identity_revision,
        },
      },
      SYSTEM_GATE,
      correlationId,
    );
    const inForce = await this.evidence.refreshDerived(
      tx,
      offerId,
      productId,
      correlationId,
    );
    await this.identity.unlink(tx, {
      offerId,
      actor: SYSTEM_ACTOR,
      reason: 'D-1: legacy link re-verification',
      correlationId,
    });
    const requestId = await this.upsertPending(tx, {
      offerId,
      canonicalProductId: productId,
      origin: 'LEGACY_LINK',
      variantLinks: links,
      missing: decideForSeller(inForce).missing,
      fingerprint: evidenceFingerprint(inForce),
      sourceRef: null,
      requestedByUserId: null,
    });
    await this.auditLog.record(
      {
        actorId: null,
        correlationId,
        action: 'vendor_offer.identity_legacy_reverify',
        entityType: 'VendorOffer',
        entityId: offerId,
        beforeState: before as unknown as Prisma.InputJsonValue,
        afterState: { request_id: requestId },
      },
      tx,
    );
    return { converted: true, request_id: requestId };
  }

  /** Is this kind a store confirmation (for read models)? */
  static isSellerConfirmation(kind: string): boolean {
    return SELLER_CONFIRM_KINDS.has(kind as never);
  }
}

function requestNotFound() {
  return new NotFoundException({
    code: 'IDENTITY_REQUEST_NOT_FOUND',
    message: 'Identity verification request not found',
  });
}
