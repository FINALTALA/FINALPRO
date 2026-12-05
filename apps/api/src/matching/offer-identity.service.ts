import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { enqueueFavoriteNotification } from '../favorites/favorite-alerts.util';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { IdentityEvidenceService } from './identity-evidence.service';
import { TRUST_RANK, trustHolds, variantLinkSupported } from './identity-gate';

/**
 * VIA Phase 5 (simplified identity, 2026-12-03): the ONE writer of an
 * offer's identity links.
 *
 *  - VendorOffer.canonicalProductId: the confirmed MODEL link (source of
 *    truth). Null = an independent offer, shown on its own card.
 *  - OfferVariant.canonicalVariantId: optional EXACT colour/size link,
 *    always inside the offer's own model (DB trigger, checked at commit).
 *
 * Proposals (OfferVariant.matchProposalStatus, MatchReviewCandidate) are
 * kept apart: they record what was suggested and what the store decided,
 * and are never rewritten here. Every change is one audit row with the
 * before/after snapshot and the offer's identityRevision, which makes a
 * later rollback a compare-and-set (revert()).
 *
 * Lock order (the same one CanonicalNamingService / merge / split use):
 * canonical_products (sorted) -> vendor_offers -> offer_variants (sorted).
 * Price, stock, holds, carts and orders are never touched here.
 *
 * Batch 2 (evidence gate): link() is the gate's last line - EVERY caller,
 * the platform admin included, must name the trust it claims and the
 * evidence in force must carry it (identity-gate.ts), and each new exact
 * variant link needs strong evidence for that very pair. unlink() clears
 * the trust with the link (DB check: no trust without a link).
 */
export type IdentityTrustLevel = 'CORROBORATED' | 'VERIFIED';

export type IdentityActorRole = 'OWNER' | 'PLATFORM_ADMIN' | 'SYSTEM';

export interface IdentityActor {
  userId: string | null;
  role: IdentityActorRole;
  /** OWNER only: the store acting - may only touch its own offers. */
  vendorId?: string;
}

export interface VariantLinkInput {
  offerVariantId: string;
  canonicalVariantId: string;
}

export interface IdentitySnapshot {
  canonical_product_id: string | null;
  /** batch 2: CORROBORATED | VERIFIED; null while linked = legacy link */
  identity_trust: IdentityTrustLevel | null;
  identity_revision: number;
  variant_links: { offer_variant_id: string; canonical_variant_id: string }[];
}

export interface IdentityChangeResult {
  changed: boolean;
  before: IdentitySnapshot;
  after: IdentitySnapshot;
  auditLogId: string | null;
}

export type RevertResult =
  | { applied: true; result: IdentityChangeResult }
  | {
      applied: false;
      conflict: { code: string; message: string; auditLogId: string };
    };

/** Where a link came from - stored in the audit row, never inferred. */
export type IdentityLinkSource =
  | 'SELLER_CONFIRMED_EXACT_PROPOSAL'
  | 'SELLER_APPROVED_REVIEW_CANDIDATE'
  | 'ADMIN'
  | 'ADMIN_REVERT'
  | 'APPROVED_MANIFEST'
  // batch 2
  | 'SELLER_RECONFIRMED'
  | 'ADMIN_VERIFIED';

export const IDENTITY_AUDIT_ACTIONS = [
  'vendor_offer.identity_linked',
  'vendor_offer.identity_unlinked',
  'vendor_offer.identity_variant_unlinked',
  'vendor_offer.identity_reverted',
] as const;

const NOT_LINKABLE_STATUSES = new Set(['MERGED', 'ARCHIVED']);

@Injectable()
export class OfferIdentityService {
  constructor(
    private readonly auditLog: AuditLogService,
    private readonly outbox: OutboxEventService,
    private readonly evidence: IdentityEvidenceService,
  ) {}

  async snapshot(
    tx: Prisma.TransactionClient,
    offerId: string,
  ): Promise<IdentitySnapshot> {
    const offer = await tx.vendorOffer.findUnique({
      where: { id: offerId },
      select: {
        canonicalProductId: true,
        identityTrust: true,
        identityRevision: true,
        variants: {
          where: { canonicalVariantId: { not: null } },
          select: { id: true, canonicalVariantId: true },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!offer) throw offerNotFound();
    return {
      canonical_product_id: offer.canonicalProductId,
      identity_trust: offer.identityTrust,
      identity_revision: offer.identityRevision,
      variant_links: offer.variants.map((v) => ({
        offer_variant_id: v.id,
        canonical_variant_id: v.canonicalVariantId!,
      })),
    };
  }

  /**
   * Locks the products, then the offer, then its variants. `productIds`
   * must already include the offer's current product (read before the
   * lock); if the offer moved meanwhile, the caller's view is stale and
   * this refuses (409) instead of acting on it.
   */
  private async lock(
    tx: Prisma.TransactionClient,
    offerId: string,
    productIds: (string | null)[],
    expectedCurrentProductId: string | null,
  ) {
    for (const id of [...new Set(productIds.filter(isId))].sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${id} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${offerId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM offer_variants WHERE "vendorOfferId" = ${offerId} ORDER BY id FOR UPDATE`;
    const offer = await tx.vendorOffer.findUnique({ where: { id: offerId } });
    if (!offer) throw offerNotFound();
    if (offer.canonicalProductId !== expectedCurrentProductId) {
      throw new ConflictException({
        code: 'IDENTITY_CHANGED_CONCURRENTLY',
        message:
          "The offer's identity changed while this request was running - reload and try again",
      });
    }
    return offer;
  }

  private async currentProductOf(
    tx: Prisma.TransactionClient,
    offerId: string,
  ) {
    const offer = await tx.vendorOffer.findUnique({
      where: { id: offerId },
      select: { canonicalProductId: true, vendorId: true },
    });
    if (!offer) throw offerNotFound();
    return offer;
  }

  private assertActorMayTouch(actor: IdentityActor, vendorId: string) {
    if (actor.role === 'OWNER' && actor.vendorId !== vendorId) {
      // A store can never change a competitor's link.
      throw new ForbiddenException({
        code: 'IDENTITY_NOT_YOUR_OFFER',
        message: "A store may only change its own offer's identity",
      });
    }
  }

  private assertRevision(revision: number, expected?: number) {
    if (expected !== undefined && expected !== revision) {
      throw new ConflictException({
        code: 'IDENTITY_REVISION_MISMATCH',
        message: `The offer's identity is at revision ${revision}, not ${expected} - reload and try again`,
        details: { current_revision: revision, expected_revision: expected },
      });
    }
  }

  /**
   * Links the offer to a model (if not yet linked) and sets the given exact
   * variant links. Idempotent: repeating the same link changes nothing and
   * writes no second audit row. A different model is refused
   * (OFFER_ALREADY_LINKED): correcting a link is an explicit unlink + link.
   */
  async link(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      canonicalProductId: string;
      variantLinks?: VariantLinkInput[];
      actor: IdentityActor;
      source: IdentityLinkSource;
      /** batch 2: the trust this link claims - checked against evidence */
      trust: IdentityTrustLevel;
      reason?: string | null;
      evidence?: Record<string, unknown> | null;
      correlationId: string;
      expectedRevision?: number;
    },
  ): Promise<IdentityChangeResult> {
    const pre = await this.currentProductOf(tx, input.offerId);
    this.assertActorMayTouch(input.actor, pre.vendorId);
    const offer = await this.lock(
      tx,
      input.offerId,
      [input.canonicalProductId, pre.canonicalProductId],
      pre.canonicalProductId,
    );
    this.assertRevision(offer.identityRevision, input.expectedRevision);

    const product = await tx.canonicalProduct.findUnique({
      where: { id: input.canonicalProductId },
      select: { id: true, status: true },
    });
    if (!product) {
      throw new NotFoundException({
        code: 'CANONICAL_PRODUCT_NOT_FOUND',
        message: 'Canonical product not found',
      });
    }
    if (NOT_LINKABLE_STATUSES.has(product.status)) {
      throw new ConflictException({
        code: 'IDENTITY_TARGET_NOT_LINKABLE',
        message: `A ${product.status} product cannot receive new links`,
      });
    }
    if (
      offer.canonicalProductId &&
      offer.canonicalProductId !== input.canonicalProductId
    ) {
      throw new ConflictException({
        code: 'OFFER_ALREADY_LINKED',
        message:
          'This offer is already linked to a different model - unlink it first (an explicit, audited correction)',
      });
    }

    const variantLinks = input.variantLinks ?? [];
    const offerVariantIds = variantLinks.map((l) => l.offerVariantId);
    if (new Set(offerVariantIds).size !== offerVariantIds.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_VARIANT_LINK',
        message: 'Each offer variant may appear once',
      });
    }
    const [offerVariants, canonicalVariants] = await Promise.all([
      tx.offerVariant.findMany({
        where: { id: { in: offerVariantIds } },
        select: { id: true, vendorOfferId: true, canonicalVariantId: true },
      }),
      tx.canonicalProductVariant.findMany({
        where: { id: { in: variantLinks.map((l) => l.canonicalVariantId) } },
        select: {
          id: true,
          canonicalProductId: true,
          mergedIntoVariantId: true,
        },
      }),
    ]);
    const ovById = new Map(offerVariants.map((v) => [v.id, v]));
    const cvById = new Map(canonicalVariants.map((v) => [v.id, v]));
    const toWrite: VariantLinkInput[] = [];
    for (const l of variantLinks) {
      const ov = ovById.get(l.offerVariantId);
      if (!ov || ov.vendorOfferId !== input.offerId) {
        throw new NotFoundException({
          code: 'OFFER_VARIANT_NOT_FOUND',
          message: 'Offer variant not found for this offer',
        });
      }
      const cv = cvById.get(l.canonicalVariantId);
      if (!cv) {
        throw new NotFoundException({
          code: 'CANONICAL_VARIANT_NOT_FOUND',
          message: 'Canonical variant not found',
        });
      }
      if (cv.canonicalProductId !== input.canonicalProductId) {
        // Never spread one offer over two models.
        throw new UnprocessableEntityException({
          code: 'VARIANT_LINK_OUTSIDE_MODEL',
          message:
            "An exact variant link must be a variant of the offer's model",
        });
      }
      if (cv.mergedIntoVariantId) {
        throw new ConflictException({
          code: 'IDENTITY_TARGET_NOT_LINKABLE',
          message: 'This canonical variant was merged away',
        });
      }
      if (ov.canonicalVariantId === l.canonicalVariantId) continue;
      if (ov.canonicalVariantId) {
        throw new ConflictException({
          code: 'VARIANT_ALREADY_LINKED',
          message:
            'This offer variant is linked to another exact variant - unlink that variant first',
        });
      }
      toWrite.push(l);
    }

    // batch 2: the evidence in force must carry the claimed trust ...
    const inForce = await this.evidence.inForce(
      tx,
      input.offerId,
      input.canonicalProductId,
    );
    const decision = trustHolds(inForce, input.trust);
    if (!decision.trust) {
      throw new ConflictException({
        code: 'IDENTITY_EVIDENCE_INSUFFICIENT',
        message:
          'The evidence in force does not support this link - it waits for the platform admin',
        details: {
          trust: input.trust,
          missing: decision.missing,
          opposing_evidence_ids: decision.opposing.map((e) => e.id),
        },
      });
    }
    // ... and every NEW exact link needs strong evidence for that pair.
    for (const l of toWrite) {
      if (
        !variantLinkSupported(inForce, l.offerVariantId, l.canonicalVariantId)
      ) {
        throw new ConflictException({
          code: 'IDENTITY_VARIANT_EVIDENCE_MISSING',
          message:
            "An exact variant link needs strong evidence for that very variant (a valid GTIN, a brand MPN or the admin's inspection)",
          details: { offer_variant_id: l.offerVariantId },
        });
      }
    }

    const before = await this.snapshot(tx, input.offerId);
    const newModelLink = offer.canonicalProductId === null;
    // a link only ever gains trust (CORROBORATED -> VERIFIED; legacy -> any)
    const nextTrust =
      offer.identityTrust &&
      TRUST_RANK[offer.identityTrust] >= TRUST_RANK[input.trust]
        ? offer.identityTrust
        : input.trust;
    const trustChanged = nextTrust !== offer.identityTrust;
    if (!newModelLink && toWrite.length === 0 && !trustChanged) {
      return { changed: false, before, after: before, auditLogId: null };
    }
    if (newModelLink || trustChanged) {
      await tx.vendorOffer.update({
        where: { id: input.offerId },
        data: {
          canonicalProductId: input.canonicalProductId,
          identityTrust: nextTrust,
        },
      });
    }
    for (const l of toWrite) {
      await tx.offerVariant.update({
        where: { id: l.offerVariantId },
        data: { canonicalVariantId: l.canonicalVariantId },
      });
    }
    const after = await this.snapshot(tx, input.offerId);
    const audit = await this.auditLog.record(
      {
        actorId: input.actor.userId,
        correlationId: input.correlationId,
        action: 'vendor_offer.identity_linked',
        entityType: 'VendorOffer',
        entityId: input.offerId,
        beforeState: before,
        afterState: {
          ...after,
          source: input.source,
          actor_role: input.actor.role,
          reason: input.reason ?? null,
          evidence: input.evidence ?? null,
        },
      },
      tx,
    );
    if (newModelLink) {
      // FR-FAV-006: once per offer joining a model.
      await enqueueFavoriteNotification(tx, this.outbox, {
        eventType: 'favorite.new_offer_matched',
        alertType: 'NEW_OFFER',
        canonicalProductId: input.canonicalProductId,
        payload: {
          vendor_id: offer.vendorId,
          canonical_product_id: input.canonicalProductId,
          vendor_offer_id: input.offerId,
          ...(variantLinks.length === 1
            ? { offer_variant_id: variantLinks[0].offerVariantId }
            : {}),
        },
      });
    }
    return { changed: true, before, after, auditLogId: audit.id };
  }

  /** Ends the offer's model link and all its exact links: it is shown on
   * its own again, with its price, stock and orders untouched. */
  async unlink(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      actor: IdentityActor;
      reason: string | null;
      correlationId: string;
      expectedRevision?: number;
    },
  ): Promise<IdentityChangeResult> {
    const pre = await this.currentProductOf(tx, input.offerId);
    this.assertActorMayTouch(input.actor, pre.vendorId);
    const offer = await this.lock(
      tx,
      input.offerId,
      [pre.canonicalProductId],
      pre.canonicalProductId,
    );
    this.assertRevision(offer.identityRevision, input.expectedRevision);
    const before = await this.snapshot(tx, input.offerId);
    if (
      before.canonical_product_id === null &&
      before.variant_links.length === 0
    ) {
      return { changed: false, before, after: before, auditLogId: null };
    }
    await tx.offerVariant.updateMany({
      where: {
        vendorOfferId: input.offerId,
        canonicalVariantId: { not: null },
      },
      data: { canonicalVariantId: null },
    });
    await tx.vendorOffer.update({
      where: { id: input.offerId },
      data: { canonicalProductId: null, identityTrust: null },
    });
    const after = await this.snapshot(tx, input.offerId);
    const audit = await this.auditLog.record(
      {
        actorId: input.actor.userId,
        correlationId: input.correlationId,
        action: 'vendor_offer.identity_unlinked',
        entityType: 'VendorOffer',
        entityId: input.offerId,
        beforeState: before,
        afterState: {
          ...after,
          actor_role: input.actor.role,
          reason: input.reason,
        },
      },
      tx,
    );
    return { changed: true, before, after, auditLogId: audit.id };
  }

  /** Removes ONE wrong exact link; the model link and every other
   * variant link stay. */
  async unlinkVariant(
    tx: Prisma.TransactionClient,
    input: {
      offerId: string;
      offerVariantId: string;
      actor: IdentityActor;
      reason: string | null;
      correlationId: string;
      expectedRevision?: number;
    },
  ): Promise<IdentityChangeResult> {
    const pre = await this.currentProductOf(tx, input.offerId);
    this.assertActorMayTouch(input.actor, pre.vendorId);
    const offer = await this.lock(
      tx,
      input.offerId,
      [pre.canonicalProductId],
      pre.canonicalProductId,
    );
    this.assertRevision(offer.identityRevision, input.expectedRevision);
    const variant = await tx.offerVariant.findUnique({
      where: { id: input.offerVariantId },
      select: { vendorOfferId: true, canonicalVariantId: true },
    });
    if (!variant || variant.vendorOfferId !== input.offerId) {
      throw new NotFoundException({
        code: 'OFFER_VARIANT_NOT_FOUND',
        message: 'Offer variant not found for this offer',
      });
    }
    const before = await this.snapshot(tx, input.offerId);
    if (!variant.canonicalVariantId) {
      return { changed: false, before, after: before, auditLogId: null };
    }
    await tx.offerVariant.update({
      where: { id: input.offerVariantId },
      data: { canonicalVariantId: null },
    });
    const after = await this.snapshot(tx, input.offerId);
    const audit = await this.auditLog.record(
      {
        actorId: input.actor.userId,
        correlationId: input.correlationId,
        action: 'vendor_offer.identity_variant_unlinked',
        entityType: 'VendorOffer',
        entityId: input.offerId,
        beforeState: before,
        afterState: {
          ...after,
          offer_variant_id: input.offerVariantId,
          actor_role: input.actor.role,
          reason: input.reason,
        },
      },
      tx,
    );
    return { changed: true, before, after, auditLogId: audit.id };
  }

  /**
   * Rolls one recorded identity change back - only while the offer is
   * still exactly as that change left it (same revision and links). A
   * newer change is never overwritten: the conflict is RECORDED (its own
   * audit row) and reported, so the caller must commit and answer 409.
   */
  async revert(
    tx: Prisma.TransactionClient,
    input: {
      auditLogId: string;
      actor: IdentityActor;
      reason: string;
      correlationId: string;
    },
  ): Promise<RevertResult> {
    if (input.actor.role !== 'PLATFORM_ADMIN') {
      throw new ForbiddenException({
        code: 'IDENTITY_REVERT_ADMIN_ONLY',
        message: 'Only the platform admin can roll identity changes back',
      });
    }
    const entry = await tx.auditLog.findUnique({
      where: { id: input.auditLogId },
    });
    if (
      !entry ||
      entry.entityType !== 'VendorOffer' ||
      !(IDENTITY_AUDIT_ACTIONS as readonly string[]).includes(entry.action)
    ) {
      throw new NotFoundException({
        code: 'IDENTITY_CHANGE_NOT_FOUND',
        message: 'No identity change with this id',
      });
    }
    const target = asSnapshot(entry.beforeState);
    const recorded = asSnapshot(entry.afterState);
    const offerId = entry.entityId;
    const pre = await this.currentProductOf(tx, offerId);
    await this.lock(
      tx,
      offerId,
      [pre.canonicalProductId, target.canonical_product_id],
      pre.canonicalProductId,
    );
    const current = await this.snapshot(tx, offerId);
    const conflict = async (code: string, message: string) => {
      const row = await this.auditLog.record(
        {
          actorId: input.actor.userId,
          correlationId: input.correlationId,
          action: 'vendor_offer.identity_revert_conflict',
          entityType: 'VendorOffer',
          entityId: offerId,
          beforeState: current,
          afterState: {
            reverted_audit_id: input.auditLogId,
            code,
            reason: input.reason,
          },
        },
        tx,
      );
      return {
        applied: false as const,
        conflict: { code, message, auditLogId: row.id },
      };
    };
    if (
      current.identity_revision !== recorded.identity_revision ||
      !sameLinks(current, recorded)
    ) {
      return conflict(
        'IDENTITY_CHANGED_SINCE',
        'The offer changed after this change was made - a rollback would overwrite a newer decision',
      );
    }
    if (target.canonical_product_id) {
      const product = await tx.canonicalProduct.findUnique({
        where: { id: target.canonical_product_id },
        select: { status: true },
      });
      const variants = await tx.canonicalProductVariant.findMany({
        where: {
          id: { in: target.variant_links.map((l) => l.canonical_variant_id) },
        },
        select: { canonicalProductId: true, mergedIntoVariantId: true },
      });
      if (
        !product ||
        NOT_LINKABLE_STATUSES.has(product.status) ||
        variants.length !== target.variant_links.length ||
        variants.some(
          (v) =>
            v.mergedIntoVariantId !== null ||
            v.canonicalProductId !== target.canonical_product_id,
        )
      ) {
        return conflict(
          'IDENTITY_TARGET_GONE',
          'The model this change came from was merged, archived or reshaped since - restore it by hand',
        );
      }
    }
    // Apply the recorded "before" exactly: variants first cleared, then
    // the model, then the exact links (the trigger checks at commit).
    await tx.offerVariant.updateMany({
      where: { vendorOfferId: offerId, canonicalVariantId: { not: null } },
      data: { canonicalVariantId: null },
    });
    // batch 2: the recorded trust comes back with the link (a change
    // recorded before batch 2 has none: the link comes back as legacy).
    await tx.vendorOffer.update({
      where: { id: offerId },
      data: {
        canonicalProductId: target.canonical_product_id,
        identityTrust: target.canonical_product_id
          ? target.identity_trust
          : null,
      },
    });
    for (const l of target.variant_links) {
      await tx.offerVariant.update({
        where: { id: l.offer_variant_id },
        data: { canonicalVariantId: l.canonical_variant_id },
      });
    }
    const after = await this.snapshot(tx, offerId);
    const row = await this.auditLog.record(
      {
        actorId: input.actor.userId,
        correlationId: input.correlationId,
        action: 'vendor_offer.identity_reverted',
        entityType: 'VendorOffer',
        entityId: offerId,
        beforeState: current,
        afterState: {
          ...after,
          reverted_audit_id: input.auditLogId,
          source: 'ADMIN_REVERT',
          actor_role: input.actor.role,
          reason: input.reason,
        },
      },
      tx,
    );
    return {
      applied: true,
      result: { changed: true, before: current, after, auditLogId: row.id },
    };
  }
}

function isId(id: string | null): id is string {
  return typeof id === 'string' && id.length > 0;
}

function offerNotFound() {
  return new NotFoundException({
    code: 'VENDOR_OFFER_NOT_FOUND',
    message: 'Offer not found',
  });
}

function asSnapshot(value: Prisma.JsonValue | null): IdentitySnapshot {
  const v = (value ?? {}) as Record<string, unknown>;
  const links = Array.isArray(v.variant_links) ? v.variant_links : [];
  return {
    canonical_product_id:
      typeof v.canonical_product_id === 'string'
        ? v.canonical_product_id
        : null,
    identity_trust:
      v.identity_trust === 'CORROBORATED' || v.identity_trust === 'VERIFIED'
        ? v.identity_trust
        : null,
    identity_revision:
      typeof v.identity_revision === 'number' ? v.identity_revision : -1,
    variant_links: links
      .map((l) => l as Record<string, unknown>)
      .filter(
        (l) =>
          typeof l.offer_variant_id === 'string' &&
          typeof l.canonical_variant_id === 'string',
      )
      .map((l) => ({
        offer_variant_id: l.offer_variant_id as string,
        canonical_variant_id: l.canonical_variant_id as string,
      })),
  };
}

function sameLinks(a: IdentitySnapshot, b: IdentitySnapshot): boolean {
  if (a.canonical_product_id !== b.canonical_product_id) return false;
  if ((a.identity_trust ?? null) !== (b.identity_trust ?? null)) return false;
  const key = (s: IdentitySnapshot) =>
    s.variant_links
      .map((l) => `${l.offer_variant_id}=${l.canonical_variant_id}`)
      .sort()
      .join('|');
  return key(a) === key(b);
}
