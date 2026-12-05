import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import {
  EvidenceActor,
  IdentityEvidenceService,
} from './identity-evidence.service';
import { DERIVED_KINDS, EvidenceKind } from './identity-gate';
import { IdentityRecheckService } from './identity-recheck.service';

interface NewProductInput {
  brandId: string;
  categoryId: string;
  modelName: string;
}

type Pair = { loser_variant_id: string; survivor_variant_id: string };

/**
 * Phase 5 batch 3: everything one merge moved, with the values it found
 * and left - the revert restores it under compare-and-set.
 */
export interface MergeManifest {
  loser_status_before: string;
  variant_pairs: Pair[];
  /** offers moved from the loser (offers already on the survivor are not) */
  offers: { offer_id: string; revision_after: number }[];
  exact_links: { offer_variant_id: string; from: string; to: string }[];
  proposals: { offer_variant_id: string; from: string; to: string }[];
  candidates_repointed: { candidate_id: string; from: string; to: string }[];
  /** a pending candidate whose survivor twin already existed */
  candidates_closed: { candidate_id: string; duplicate_of: string }[];
  reviews: string[];
  favorites_moved: string[];
  favorites_merged: {
    removed: { id: string; user_id: string; created_at: string };
    kept_id: string;
    kept_created_at_before: string;
  }[];
  comparison_items_moved: string[];
  comparison_items_merged: {
    removed: { id: string; comparison_set_id: string; added_at: string };
    kept_id: string;
    kept_added_at_before: string;
  }[];
  collection_items_moved: string[];
  collection_items_merged: {
    removed: {
      id: string;
      collection_id: string;
      sort_order: number;
      added_by_id: string;
      created_at: string;
    };
    kept_id: string;
  }[];
  /** fingerprint: the guide's name, versions, content and applicability
   * as the merge left them (string entries: records made before it). */
  size_guides_moved: ({ id: string; fingerprint: string } | string)[];
  requests_moved: {
    request_id: string;
    from_links: Prisma.JsonValue;
  }[];
  requests_superseded: { request_id: string; kept_request_id: string }[];
  evidence_carried: { evidence_id: string; from_evidence_id: string }[];
}

export interface MergeRevertConflict {
  kind: string;
  id: string;
  reason: string;
}

const iso = (d: Date) => d.toISOString();

/**
 * Phase 5 batch 3: a size guide as it stands - name, every version with
 * its state, measurements, rows, cells and applicability (not its product,
 * which a merge / revert itself changes). Equal fingerprints = nobody
 * touched the guide in between.
 */
export async function sizeGuideFingerprint(
  tx: Prisma.TransactionClient,
  guideId: string,
): Promise<string | null> {
  const guide = await tx.sizeGuide.findUnique({
    where: { id: guideId },
    select: {
      code: true,
      nameAr: true,
      nameEn: true,
      kind: true,
      vendorOfferId: true,
      updatedAt: true,
    },
  });
  if (!guide) return null;
  const versions = await tx.sizeGuideVersion.findMany({
    where: { guideId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      version: true,
      status: true,
      basis: true,
      notesAr: true,
      notesEn: true,
      createdAt: true,
      publishedAt: true,
      publishedById: true,
      retiredAt: true,
    },
  });
  const versionIds = versions.map((v) => v.id);
  const measurements = await tx.sizeGuideMeasurement.findMany({
    where: { versionId: { in: versionIds } },
    orderBy: { id: 'asc' },
  });
  const rows = await tx.sizeGuideRow.findMany({
    where: { versionId: { in: versionIds } },
    orderBy: { id: 'asc' },
  });
  const cells = await tx.sizeGuideCell.findMany({
    where: { rowId: { in: rows.map((r) => r.id) } },
    orderBy: { id: 'asc' },
  });
  const applicability = await tx.sizeGuideApplicability.findMany({
    where: { guideId },
    orderBy: [{ categoryCode: 'asc' }, { audience: 'asc' }],
    select: { categoryCode: true, audience: true, isDefault: true },
  });
  return createHash('sha256')
    .update(
      JSON.stringify({
        guide,
        versions,
        measurements,
        rows,
        cells,
        applicability,
      }),
    )
    .digest('hex');
}

/** Evidence the merge / split carries to the new model: everything a
 * person (or the gate on their behalf) decided - never the data-derived
 * facts, which are recomputed from the identifiers, nor invalidations. */
function carriable(kind: string): boolean {
  return kind !== 'INVALIDATION' && !DERIVED_KINDS.has(kind as EvidenceKind);
}

/**
 * Sprint 17b (FR-MATCH-006/L-24): merge and split, both admin-picked-
 * survivor, zero manual mapping, all-or-nothing.
 *
 * Lock order (review-round-verified against the only two existing
 * write paths to canonicalVariantId/canonicalProductId -
 * MatchReviewController.decide() and
 * VendorOffersController.confirmMatch() - see each of those methods'
 * own comment, both citing CanonicalNamingService): CanonicalProduct ->
 * VendorOffer -> OfferVariant -> CanonicalProductVariant. Neither
 * existing path ever explicitly locks CanonicalProductVariant (only a
 * plain read), but both perform an OfferVariant UPDATE (an implicit
 * write-lock) only AFTER already holding the VendorOffer lock - so the
 * real, effective order already in production is CanonicalProduct ->
 * VendorOffer -> OfferVariant. This service's own additional
 * CanonicalProductVariant lock goes last, since nothing else ever locks
 * it at all.
 *
 * Review-round fix: CanonicalProduct is locked FIRST, before ANY
 * discovery - never the other way around (see merge()).
 *
 * Phase 5 batch 3: the data hanging on a product follows a merge in the
 * same transaction - product reviews (their purchase source, the order
 * line's pinned snapshot, never changes), product favourites, comparison
 * and collection items (a user's / collection's duplicate is merged into
 * the one already there, recorded - never silently deleted), the product
 * size guide, pending proposals, review candidates and identity requests,
 * and the evidence behind each moved link (carried as new rows; the loser
 * variants' identifiers count for their survivor twins). Orders, carts,
 * prices, stock and history never move. Everything moved is listed in a
 * CanonicalProductMerge record, so a wrong merge can be reverted.
 * Writers that add such data (favourite, comparison item, collection
 * item, review) take FOR SHARE on the product first, so they serialise
 * against this FOR UPDATE and never land on a product merged meanwhile.
 */
@Injectable()
export class CanonicalProductMergeService {
  constructor(
    private readonly auditLog: AuditLogService,
    private readonly evidence: IdentityEvidenceService,
    private readonly recheck: IdentityRecheckService,
  ) {}

  async merge(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    actorId: string,
    correlationId: string,
  ): Promise<{
    survivorId: string;
    loserId: string;
    mergeId: string;
    mergedVariantPairs: Pair[];
    repointedVendorOfferIds: string[];
    recheckJobIds: string[];
    manifest: MergeManifest;
  }> {
    if (loserId === survivorId) {
      throw new BadRequestException({
        code: 'MERGE_SAME_PRODUCT',
        message: 'A product cannot be merged into itself',
      });
    }

    // --- Review-round fix: lock CanonicalProduct(s) FIRST, fixed id
    // order, BEFORE any discovery at all. decide()/confirmMatch() - the
    // only two existing writers of canonicalVariantId/canonicalProductId
    // - both lock CanonicalProduct before touching anything else (see
    // this service's own top comment), so once both locks below are
    // held, nothing else can add, move, or repoint a variant/offer into
    // or out of either product's graph until this transaction ends.
    for (const id of [survivorId, loserId].sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${id} FOR UPDATE`;
    }

    const survivor = await tx.canonicalProduct.findUnique({
      where: { id: survivorId },
    });
    const loser = await tx.canonicalProduct.findUnique({
      where: { id: loserId },
    });
    if (!survivor || !loser) {
      throw new NotFoundException({
        code: 'CANONICAL_PRODUCT_NOT_FOUND',
        message: 'survivor or loser canonical product not found',
      });
    }
    if (survivor.status === 'MERGED') {
      throw new ConflictException({
        code: 'SURVIVOR_ALREADY_MERGED',
        message: 'The survivor product is itself already merged away',
      });
    }
    if (loser.status === 'MERGED') {
      throw new ConflictException({
        code: 'LOSER_ALREADY_MERGED',
        message: 'This product is already merged away',
      });
    }

    // --- Discovery, only now safe (see comment above) ---
    const variants = await tx.canonicalProductVariant.findMany({
      where: { canonicalProductId: { in: [survivorId, loserId] } },
    });
    const variantIds = variants.map((v) => v.id);
    const offerVariants = await tx.offerVariant.findMany({
      where: { canonicalVariantId: { in: variantIds } },
    });
    // Phase 5: the offer's model link is the source of truth - an offer
    // linked to either product WITHOUT any exact variant link moves too.
    const modelLinkedOffers = await tx.vendorOffer.findMany({
      where: { canonicalProductId: { in: [survivorId, loserId] } },
      select: { id: true, canonicalProductId: true },
    });
    const vendorOfferIds = [
      ...new Set([
        ...offerVariants.map((ov) => ov.vendorOfferId),
        ...modelLinkedOffers.map((o) => o.id),
      ]),
    ];

    // --- Lock the freshly-discovered sets, fixed order ---
    for (const id of vendorOfferIds.sort()) {
      await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${id} FOR UPDATE`;
    }
    for (const id of offerVariants.map((ov) => ov.id).sort()) {
      await tx.$queryRaw`SELECT id FROM offer_variants WHERE id = ${id} FOR UPDATE`;
    }
    for (const id of variantIds.sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_product_variants WHERE id = ${id} FOR UPDATE`;
    }

    const loserVariants = variants.filter(
      (v) => v.canonicalProductId === loserId,
    );
    const loserVariantIds = new Set(loserVariants.map((v) => v.id));

    // --- Deterministic 1:1 pairing - canonical JSONB equality done IN
    // POSTGRES, never JS deep-equal (key order/whitespace/number-
    // formatting fragility). ---
    const pairingRows = await tx.$queryRaw<Pair[]>`
      SELECT lv.id AS loser_variant_id, sv.id AS survivor_variant_id
      FROM canonical_product_variants lv
      JOIN canonical_product_variants sv
        ON sv."canonicalProductId" = ${survivorId}
       AND sv."structuralAttributes" = lv."structuralAttributes"
      WHERE lv."canonicalProductId" = ${loserId}
    `;
    const matchesByLoserVariant = new Map<string, string[]>();
    for (const row of pairingRows) {
      const arr = matchesByLoserVariant.get(row.loser_variant_id) ?? [];
      arr.push(row.survivor_variant_id);
      matchesByLoserVariant.set(row.loser_variant_id, arr);
    }
    const unmatched: { loser_variant_id: string; match_count: number }[] = [];
    for (const lv of loserVariants) {
      const matches = matchesByLoserVariant.get(lv.id) ?? [];
      if (matches.length !== 1) {
        unmatched.push({
          loser_variant_id: lv.id,
          match_count: matches.length,
        });
      }
    }
    if (unmatched.length > 0) {
      // No writes at all above this point - safe to reject outright.
      throw new UnprocessableEntityException({
        code: 'MERGE_VARIANT_UNMATCHED',
        message:
          'Every loser variant must match exactly one survivor variant by structural attributes - this merge has unmatched or ambiguous variants',
        details: unmatched,
      });
    }

    const manifest: MergeManifest = {
      loser_status_before: loser.status,
      variant_pairs: [],
      offers: [],
      exact_links: [],
      proposals: [],
      candidates_repointed: [],
      candidates_closed: [],
      reviews: [],
      favorites_moved: [],
      favorites_merged: [],
      comparison_items_moved: [],
      comparison_items_merged: [],
      collection_items_moved: [],
      collection_items_merged: [],
      size_guides_moved: [],
      requests_moved: [],
      requests_superseded: [],
      evidence_carried: [],
    };
    const twin = new Map<string, string>();

    // --- All-or-nothing writes ---
    for (const [loserVariantId, matches] of matchesByLoserVariant) {
      const survivorVariantId = matches[0];
      twin.set(loserVariantId, survivorVariantId);
      await tx.canonicalProductVariant.update({
        where: { id: loserVariantId },
        data: { mergedIntoVariantId: survivorVariantId },
      });
      for (const ov of offerVariants.filter(
        (x) => x.canonicalVariantId === loserVariantId,
      )) {
        manifest.exact_links.push({
          offer_variant_id: ov.id,
          from: loserVariantId,
          to: survivorVariantId,
        });
      }
      await tx.offerVariant.updateMany({
        where: { canonicalVariantId: loserVariantId },
        data: { canonicalVariantId: survivorVariantId },
      });
      manifest.variant_pairs.push({
        loser_variant_id: loserVariantId,
        survivor_variant_id: survivorVariantId,
      });
    }
    await tx.canonicalProduct.update({
      where: { id: loserId },
      data: { status: 'MERGED', mergedIntoId: survivorId },
    });
    // Every vendor offer that touched either side now points entirely
    // at the survivor - safe unconditionally because of the
    // pre-existing "a VendorOffer's variants never span two different
    // canonical products" invariant.
    const movedFromLoser = new Set(
      modelLinkedOffers
        .filter((o) => o.canonicalProductId === loserId)
        .map((o) => o.id),
    );
    for (const ov of offerVariants) {
      if (loserVariantIds.has(ov.canonicalVariantId!))
        movedFromLoser.add(ov.vendorOfferId);
    }
    for (const vendorOfferId of vendorOfferIds) {
      await tx.vendorOffer.update({
        where: { id: vendorOfferId },
        data: { canonicalProductId: survivorId },
      });
    }

    // --- Phase 5 batch 3: the data hanging on the loser follows ---
    await this.carryEvidence(
      tx,
      [...movedFromLoser],
      loserId,
      survivorId,
      twin,
      { type: 'SYSTEM', userId: null, role: 'CATALOG_MERGE' },
      { by: 'MERGE', loser_id: loserId, actor_id: actorId },
      correlationId,
      manifest,
    );
    // every request pending on the loser - also of offers not linked yet
    // (a request waiting for the admin is exactly that)
    await this.moveRequests(tx, null, loserId, survivorId, twin, manifest);
    await this.moveProposalsAndCandidates(tx, twin, manifest);
    await this.moveReviews(tx, loserId, survivorId, manifest);
    await this.moveFavorites(tx, loserId, survivorId, manifest);
    await this.moveComparisonItems(tx, loserId, survivorId, manifest);
    await this.moveCollectionItems(tx, loserId, survivorId, manifest);
    await this.moveSizeGuide(tx, loserId, survivorId, manifest);

    // revisions AFTER every write - the revert's compare-and-set
    const revisions = await tx.vendorOffer.findMany({
      where: { id: { in: [...movedFromLoser] } },
      select: { id: true, identityRevision: true },
      orderBy: { id: 'asc' },
    });
    manifest.offers = revisions.map((r) => ({
      offer_id: r.id,
      revision_after: r.identityRevision,
    }));

    const record = await tx.canonicalProductMerge.create({
      data: {
        loserId,
        survivorId,
        manifest: manifest as unknown as Prisma.InputJsonValue,
        actorId,
        correlationId,
      },
      select: { id: true },
    });
    // the moved links are re-checked once this commits (durable jobs)
    const recheckJobIds: string[] = [];
    for (const offerId of [...movedFromLoser].sort()) {
      recheckJobIds.push(
        await this.recheck.enqueueRecheck(
          tx,
          offerId,
          'a catalog merge',
          correlationId,
        ),
      );
    }

    await this.auditLog.record(
      {
        actorId,
        correlationId,
        action: 'canonical_product.merged',
        entityType: 'CanonicalProduct',
        entityId: loserId,
        beforeState: {
          loser_status: loser.status,
          loser_variant_count: loserVariants.length,
        },
        afterState: {
          survivor_id: survivorId,
          merge_id: record.id,
          merged_variant_pairs: manifest.variant_pairs,
          repointed_vendor_offer_ids: vendorOfferIds,
          moved: {
            reviews: manifest.reviews.length,
            favorites: manifest.favorites_moved.length,
            favorites_merged_duplicates: manifest.favorites_merged.length,
            comparison_items: manifest.comparison_items_moved.length,
            comparison_items_merged_duplicates:
              manifest.comparison_items_merged.length,
            collection_items: manifest.collection_items_moved.length,
            collection_items_merged_duplicates:
              manifest.collection_items_merged.length,
            identity_requests: manifest.requests_moved.length,
            carried_evidence: manifest.evidence_carried.length,
          },
        },
      },
      tx,
    );

    return {
      survivorId,
      loserId,
      mergeId: record.id,
      mergedVariantPairs: manifest.variant_pairs,
      repointedVendorOfferIds: vendorOfferIds,
      recheckJobIds,
      manifest,
    };
  }

  // ------------------------------------------------ merge: dependents

  /** The store's / admin's decisions behind each moved link, as new rows
   * on the new model (append-only: the originals stay on the old one). */
  private async carryEvidence(
    tx: Prisma.TransactionClient,
    offerIds: string[],
    fromProductId: string,
    toProductId: string,
    twin: Map<string, string>,
    actor: EvidenceActor,
    carriedBy: Record<string, unknown>,
    correlationId: string,
    manifest: Pick<MergeManifest, 'evidence_carried'>,
  ) {
    for (const offerId of [...offerIds].sort()) {
      const rows = await tx.identityEvidence.findMany({
        where: {
          vendorOfferId: offerId,
          canonicalProductId: fromProductId,
          invalidatedBy: { is: null },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      for (const e of rows.filter((r) => carriable(r.kind))) {
        const created = await this.evidence.record(
          tx,
          {
            vendorOfferId: offerId,
            canonicalProductId: toProductId,
            kind: e.kind as EvidenceKind,
            polarity: e.polarity,
            strength: e.strength,
            scope: e.scope,
            offerVariantId: e.offerVariantId,
            canonicalVariantId: e.canonicalVariantId
              ? (twin.get(e.canonicalVariantId) ?? e.canonicalVariantId)
              : null,
            payload: {
              ...((e.payload as Record<string, unknown>) ?? {}),
              carried: {
                ...carriedBy,
                from_evidence_id: e.id,
                from_product_id: fromProductId,
                original_actor: {
                  type: e.actorType,
                  user_id: e.actorUserId,
                  role: e.actorRole,
                },
              },
            },
          },
          actor,
          correlationId,
        );
        manifest.evidence_carried.push({
          evidence_id: created.id,
          from_evidence_id: e.id,
        });
      }
    }
  }

  /** A pending identity request on the old model now asks for the new
   * one; if one is already pending there, the old one is superseded.
   * offerIds null = every offer's request. No offer lock is needed: a
   * request is written only under its model's lock, which is held here. */
  private async moveRequests(
    tx: Prisma.TransactionClient,
    offerIds: string[] | null,
    fromProductId: string,
    toProductId: string,
    twin: Map<string, string>,
    manifest: Pick<MergeManifest, 'requests_moved' | 'requests_superseded'>,
  ) {
    if (offerIds && offerIds.length === 0) return;
    const pending = await tx.identityVerificationRequest.findMany({
      where: {
        ...(offerIds ? { vendorOfferId: { in: offerIds } } : {}),
        canonicalProductId: fromProductId,
        status: 'PENDING',
      },
      orderBy: { id: 'asc' },
    });
    for (const r of pending) {
      await tx.$queryRaw`SELECT id FROM identity_verification_requests WHERE id = ${r.id} FOR UPDATE`;
      const there = await tx.identityVerificationRequest.findFirst({
        where: {
          vendorOfferId: r.vendorOfferId,
          canonicalProductId: toProductId,
          status: 'PENDING',
        },
        select: { id: true },
      });
      if (there) {
        await tx.identityVerificationRequest.update({
          where: { id: r.id },
          data: {
            status: 'SUPERSEDED',
            decidedAt: new Date(),
            decisionNote: `superseded by a catalog merge into ${toProductId} (request ${there.id} already pending there)`,
          },
        });
        manifest.requests_superseded.push({
          request_id: r.id,
          kept_request_id: there.id,
        });
        continue;
      }
      const links = Array.isArray(r.variantLinks)
        ? (r.variantLinks as { canonical_variant_id?: string }[]).map((l) => ({
            ...l,
            canonical_variant_id: l.canonical_variant_id
              ? (twin.get(l.canonical_variant_id) ?? l.canonical_variant_id)
              : l.canonical_variant_id,
          }))
        : r.variantLinks;
      await tx.identityVerificationRequest.update({
        where: { id: r.id },
        data: {
          canonicalProductId: toProductId,
          variantLinks: links as Prisma.InputJsonValue,
        },
      });
      manifest.requests_moved.push({
        request_id: r.id,
        from_links: r.variantLinks,
      });
    }
  }

  /** Pending store decisions about a loser variant now ask about its
   * survivor twin; a decided one is history and stays. */
  private async moveProposalsAndCandidates(
    tx: Prisma.TransactionClient,
    twin: Map<string, string>,
    manifest: Pick<
      MergeManifest,
      'proposals' | 'candidates_repointed' | 'candidates_closed'
    >,
  ) {
    const loserVariantIds = [...twin.keys()];
    if (loserVariantIds.length === 0) return;
    const proposals = await tx.offerVariant.findMany({
      where: {
        proposedCanonicalVariantId: { in: loserVariantIds },
        matchProposalStatus: 'PENDING',
      },
      select: { id: true, proposedCanonicalVariantId: true },
      orderBy: { id: 'asc' },
    });
    for (const p of proposals) {
      const to = twin.get(p.proposedCanonicalVariantId!)!;
      await tx.offerVariant.update({
        where: { id: p.id },
        data: { proposedCanonicalVariantId: to },
      });
      manifest.proposals.push({
        offer_variant_id: p.id,
        from: p.proposedCanonicalVariantId!,
        to,
      });
    }
    const candidates = await tx.matchReviewCandidate.findMany({
      where: { canonicalVariantId: { in: loserVariantIds }, status: 'PENDING' },
      select: { id: true, offerVariantId: true, canonicalVariantId: true },
      orderBy: { id: 'asc' },
    });
    for (const c of candidates) {
      const to = twin.get(c.canonicalVariantId)!;
      const existing = await tx.matchReviewCandidate.findUnique({
        where: {
          offerVariantId_canonicalVariantId: {
            offerVariantId: c.offerVariantId,
            canonicalVariantId: to,
          },
        },
        select: { id: true },
      });
      if (existing) {
        // the same question already exists for the survivor twin - this
        // one is closed as its duplicate (recorded; the revert reopens it)
        await tx.matchReviewCandidate.update({
          where: { id: c.id },
          data: { status: 'REJECTED', decidedAt: new Date() },
        });
        manifest.candidates_closed.push({
          candidate_id: c.id,
          duplicate_of: existing.id,
        });
        continue;
      }
      await tx.matchReviewCandidate.update({
        where: { id: c.id },
        data: { canonicalVariantId: to },
      });
      manifest.candidates_repointed.push({
        candidate_id: c.id,
        from: c.canonicalVariantId,
        to,
      });
    }
  }

  /** Product reviews count for the surviving product. The purchase each
   * one came from (the order line and its pinned snapshot) never moves;
   * one review per purchase, so nothing is counted twice. */
  private async moveReviews(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    manifest: Pick<MergeManifest, 'reviews'>,
  ) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE reviews SET "canonicalProductId" = ${survivorId}
      WHERE "canonicalProductId" = ${loserId} AND "targetType" = 'PRODUCT'
      RETURNING id`;
    manifest.reviews = rows.map((r) => r.id).sort();
  }

  /** A customer's product favourite follows; if they had favourited both
   * products, the two become one - the earlier date is kept and the
   * duplicate is recorded in full (the revert recreates it). */
  private async moveFavorites(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    manifest: Pick<MergeManifest, 'favorites_moved' | 'favorites_merged'>,
  ) {
    const rows = await tx.favorite.findMany({
      where: { canonicalProductId: loserId },
      orderBy: { id: 'asc' },
    });
    for (const fav of rows) {
      const kept = await tx.favorite.findUnique({
        where: {
          userId_canonicalProductId: {
            userId: fav.userId,
            canonicalProductId: survivorId,
          },
        },
      });
      if (!kept) {
        await tx.favorite.update({
          where: { id: fav.id },
          data: { canonicalProductId: survivorId },
        });
        manifest.favorites_moved.push(fav.id);
        continue;
      }
      await tx.favorite.delete({ where: { id: fav.id } });
      if (fav.createdAt < kept.createdAt) {
        await tx.favorite.update({
          where: { id: kept.id },
          data: { createdAt: fav.createdAt },
        });
      }
      manifest.favorites_merged.push({
        removed: {
          id: fav.id,
          user_id: fav.userId,
          created_at: iso(fav.createdAt),
        },
        kept_id: kept.id,
        kept_created_at_before: iso(kept.createdAt),
      });
    }
  }

  private async moveComparisonItems(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    manifest: Pick<
      MergeManifest,
      'comparison_items_moved' | 'comparison_items_merged'
    >,
  ) {
    const rows = await tx.comparisonSetItem.findMany({
      where: { canonicalProductId: loserId },
      orderBy: { id: 'asc' },
    });
    for (const item of rows) {
      const kept = await tx.comparisonSetItem.findUnique({
        where: {
          comparisonSetId_canonicalProductId: {
            comparisonSetId: item.comparisonSetId,
            canonicalProductId: survivorId,
          },
        },
      });
      if (!kept) {
        await tx.comparisonSetItem.update({
          where: { id: item.id },
          data: { canonicalProductId: survivorId },
        });
        manifest.comparison_items_moved.push(item.id);
        continue;
      }
      await tx.comparisonSetItem.delete({ where: { id: item.id } });
      if (item.addedAt < kept.addedAt) {
        await tx.comparisonSetItem.update({
          where: { id: kept.id },
          data: { addedAt: item.addedAt },
        });
      }
      manifest.comparison_items_merged.push({
        removed: {
          id: item.id,
          comparison_set_id: item.comparisonSetId,
          added_at: iso(item.addedAt),
        },
        kept_id: kept.id,
        kept_added_at_before: iso(kept.addedAt),
      });
    }
  }

  private async moveCollectionItems(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    manifest: Pick<
      MergeManifest,
      'collection_items_moved' | 'collection_items_merged'
    >,
  ) {
    const rows = await tx.platformCollectionItem.findMany({
      where: { canonicalProductId: loserId },
      orderBy: { id: 'asc' },
    });
    for (const item of rows) {
      const kept = await tx.platformCollectionItem.findUnique({
        where: {
          collectionId_canonicalProductId: {
            collectionId: item.collectionId,
            canonicalProductId: survivorId,
          },
        },
        select: { id: true },
      });
      if (!kept) {
        await tx.platformCollectionItem.update({
          where: { id: item.id },
          data: { canonicalProductId: survivorId },
        });
        manifest.collection_items_moved.push(item.id);
        continue;
      }
      await tx.platformCollectionItem.delete({ where: { id: item.id } });
      manifest.collection_items_merged.push({
        removed: {
          id: item.id,
          collection_id: item.collectionId,
          sort_order: item.sortOrder,
          added_by_id: item.addedById,
          created_at: iso(item.createdAt),
        },
        kept_id: kept.id,
      });
    }
  }

  /** The loser's own size guide serves the survivor unless the survivor
   * already has one (then it stays, recorded on the merged product). */
  private async moveSizeGuide(
    tx: Prisma.TransactionClient,
    loserId: string,
    survivorId: string,
    manifest: Pick<MergeManifest, 'size_guides_moved'>,
  ) {
    const has = await tx.sizeGuide.count({
      where: { canonicalProductId: survivorId, kind: 'PRODUCT' },
    });
    if (has > 0) return;
    const guides = await tx.sizeGuide.findMany({
      where: { canonicalProductId: loserId, kind: 'PRODUCT' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const g of guides) {
      // the editors' lock (SizeGuidesService.lockGuide) - then the snapshot
      await tx.$queryRaw`SELECT id FROM size_guides WHERE id = ${g.id} FOR UPDATE`;
      await tx.sizeGuide.update({
        where: { id: g.id },
        data: { canonicalProductId: survivorId },
      });
      manifest.size_guides_moved.push({
        id: g.id,
        fingerprint: (await sizeGuideFingerprint(tx, g.id))!,
      });
    }
  }

  // ------------------------------------------------------------ revert

  /**
   * Phase 5 batch 3: undoes a wrong merge - everything the merge moved goes
   * back, in ONE transaction (approved policy: asymmetric revert):
   * - catalog / identity: the products, variants, offers (identityRevision),
   *   exact links, proposals, candidates, requests, reviews and moved size
   *   guides (content fingerprint) must be exactly as the merge left them,
   *   and nothing identity-relevant may have been recorded since for the
   *   offers the merge touched (evidence, an identity request, a shopper
   *   report, an open identity job - the revision alone does not show
   *   those). Anything else is a DECLARED conflict: nothing at all is
   *   written but the conflict's audit entry;
   * - a customer's / admin's own later action on a favourite, comparison
   *   or collection item is respected: such an item is not restored and is
   *   listed as skipped with the reason. A later removal is recognised from
   *   its audit entry; an item gone with no such record is not restored
   *   either (never guessed) and is listed as such.
   * Lock order: canonical_products -> the merge -> vendor_offers ->
   * offer_variants -> size_guides -> comparison_sets -> platform_collections
   * -> favourites. Every writer of these takes the same order (or locks
   * fewer of them), so nothing can change between the checks and the
   * writes. The evidence the merge carried is invalidated (append-only).
   */
  async revertMerge(
    tx: Prisma.TransactionClient,
    mergeId: string,
    actorId: string,
    reason: string,
    correlationId: string,
  ): Promise<
    | {
        applied: true;
        loserId: string;
        survivorId: string;
        restored: Record<string, number>;
        skipped: MergeRevertConflict[];
        recheckJobIds: string[];
      }
    | {
        applied: false;
        conflicts: MergeRevertConflict[];
        auditLogId: string;
      }
  > {
    const pre = await tx.canonicalProductMerge.findUnique({
      where: { id: mergeId },
      select: { loserId: true, survivorId: true },
    });
    if (!pre) {
      throw new NotFoundException({
        code: 'MERGE_NOT_FOUND',
        message: 'No merge with this id',
      });
    }
    for (const id of [pre.loserId, pre.survivorId].sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${id} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM canonical_product_merges WHERE id = ${mergeId} FOR UPDATE`;
    const merge = await tx.canonicalProductMerge.findUniqueOrThrow({
      where: { id: mergeId },
    });
    if (merge.status !== 'APPLIED') {
      throw new ConflictException({
        code: 'MERGE_ALREADY_REVERTED',
        message: 'This merge was already reverted',
      });
    }
    const m = merge.manifest as unknown as MergeManifest;
    const loserId = merge.loserId;
    const survivorId = merge.survivorId;
    const since = merge.createdAt;
    const offerIds = m.offers.map((o) => o.offer_id).sort();
    for (const id of offerIds) {
      await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${id} FOR UPDATE`;
    }
    const ovIds = [
      ...new Set([
        ...m.exact_links.map((l) => l.offer_variant_id),
        ...m.proposals.map((p) => p.offer_variant_id),
      ]),
    ].sort();
    for (const id of ovIds) {
      await tx.$queryRaw`SELECT id FROM offer_variants WHERE id = ${id} FOR UPDATE`;
    }
    const guideIds = m.size_guides_moved
      .map((g) => (typeof g === 'string' ? g : g.id))
      .sort();
    for (const id of guideIds) {
      await tx.$queryRaw`SELECT id FROM size_guides WHERE id = ${id} FOR UPDATE`;
    }
    const setIds = [
      ...new Set([
        ...(m.comparison_items_moved.length
          ? (
              await tx.comparisonSetItem.findMany({
                where: { id: { in: m.comparison_items_moved } },
                select: { comparisonSetId: true },
              })
            ).map((i) => i.comparisonSetId)
          : []),
        ...m.comparison_items_merged.map((c) => c.removed.comparison_set_id),
      ]),
    ].sort();
    for (const id of setIds) {
      await tx.$queryRaw`SELECT id FROM comparison_sets WHERE id = ${id} FOR UPDATE`;
    }
    const collectionIds = [
      ...new Set([
        ...(m.collection_items_moved.length
          ? (
              await tx.platformCollectionItem.findMany({
                where: { id: { in: m.collection_items_moved } },
                select: { collectionId: true },
              })
            ).map((i) => i.collectionId)
          : []),
        ...m.collection_items_merged.map((c) => c.removed.collection_id),
      ]),
    ].sort();
    for (const id of collectionIds) {
      await tx.$queryRaw`SELECT id FROM platform_collections WHERE id = ${id} FOR UPDATE`;
    }
    const favIds = [
      ...new Set([
        ...m.favorites_moved,
        ...m.favorites_merged.map((x) => x.kept_id),
      ]),
    ].sort();
    for (const id of favIds) {
      await tx.$queryRaw`SELECT id FROM favorites WHERE id = ${id} FOR UPDATE`;
    }

    // --- compare: the catalog / identity rows must be as the merge left them
    const conflicts: MergeRevertConflict[] = [];
    const loser = await tx.canonicalProduct.findUniqueOrThrow({
      where: { id: loserId },
    });
    const survivor = await tx.canonicalProduct.findUniqueOrThrow({
      where: { id: survivorId },
    });
    if (loser.status !== 'MERGED' || loser.mergedIntoId !== survivorId)
      conflicts.push({
        kind: 'product',
        id: loserId,
        reason: 'the merged product changed since',
      });
    if (survivor.status === 'MERGED')
      conflicts.push({
        kind: 'product',
        id: survivorId,
        reason: 'the surviving product was itself merged away since',
      });
    const pairs = await tx.canonicalProductVariant.findMany({
      where: { id: { in: m.variant_pairs.map((p) => p.loser_variant_id) } },
      select: { id: true, mergedIntoVariantId: true, canonicalProductId: true },
    });
    for (const p of m.variant_pairs) {
      const row = pairs.find((x) => x.id === p.loser_variant_id);
      if (
        !row ||
        row.mergedIntoVariantId !== p.survivor_variant_id ||
        row.canonicalProductId !== loserId
      )
        conflicts.push({
          kind: 'canonical_variant',
          id: p.loser_variant_id,
          reason: 'the merged variant changed since',
        });
    }
    const offers = await tx.vendorOffer.findMany({
      where: { id: { in: offerIds } },
      select: { id: true, canonicalProductId: true, identityRevision: true },
    });
    for (const o of m.offers) {
      const row = offers.find((x) => x.id === o.offer_id);
      if (
        !row ||
        row.canonicalProductId !== survivorId ||
        row.identityRevision !== o.revision_after
      )
        conflicts.push({
          kind: 'offer',
          id: o.offer_id,
          reason:
            'the offer link changed after the merge (relinked, unlinked, disputed or re-checked)',
        });
    }
    const ovRows = await tx.offerVariant.findMany({
      where: { id: { in: ovIds } },
      select: {
        id: true,
        vendorOfferId: true,
        canonicalVariantId: true,
        proposedCanonicalVariantId: true,
        matchProposalStatus: true,
      },
    });
    for (const l of m.exact_links) {
      const row = ovRows.find((x) => x.id === l.offer_variant_id);
      if (!row || row.canonicalVariantId !== l.to)
        conflicts.push({
          kind: 'exact_link',
          id: l.offer_variant_id,
          reason: 'the exact link changed after the merge',
        });
    }
    for (const p of m.proposals) {
      const row = ovRows.find((x) => x.id === p.offer_variant_id);
      if (
        !row ||
        row.proposedCanonicalVariantId !== p.to ||
        row.matchProposalStatus !== 'PENDING'
      )
        conflicts.push({
          kind: 'proposal',
          id: p.offer_variant_id,
          reason: 'the store decided this proposal after the merge',
        });
    }
    const candidateIds = [
      ...m.candidates_repointed.map((c) => c.candidate_id),
      ...m.candidates_closed.map((c) => c.candidate_id),
    ];
    const candidates = await tx.matchReviewCandidate.findMany({
      where: { id: { in: candidateIds } },
      select: {
        id: true,
        canonicalVariantId: true,
        status: true,
        offerVariant: { select: { vendorOfferId: true } },
      },
    });
    for (const c of m.candidates_repointed) {
      const row = candidates.find((x) => x.id === c.candidate_id);
      if (!row || row.canonicalVariantId !== c.to || row.status !== 'PENDING')
        conflicts.push({
          kind: 'review_candidate',
          id: c.candidate_id,
          reason: 'the store decided this candidate after the merge',
        });
    }
    for (const c of m.candidates_closed) {
      const row = candidates.find((x) => x.id === c.candidate_id);
      if (!row || row.status !== 'REJECTED')
        conflicts.push({
          kind: 'review_candidate',
          id: c.candidate_id,
          reason: 'the closed duplicate candidate changed since',
        });
    }
    const requestIds = [
      ...m.requests_moved.map((r) => r.request_id),
      ...m.requests_superseded.map((r) => r.request_id),
    ];
    const requests = await tx.identityVerificationRequest.findMany({
      where: { id: { in: requestIds } },
      select: {
        id: true,
        status: true,
        canonicalProductId: true,
        vendorOfferId: true,
      },
    });
    for (const r of m.requests_moved) {
      const row = requests.find((x) => x.id === r.request_id);
      if (
        !row ||
        row.status !== 'PENDING' ||
        row.canonicalProductId !== survivorId
      )
        conflicts.push({
          kind: 'identity_request',
          id: r.request_id,
          reason: 'the identity request was decided after the merge',
        });
    }
    for (const r of m.requests_superseded) {
      const row = requests.find((x) => x.id === r.request_id);
      if (!row || row.status !== 'SUPERSEDED')
        conflicts.push({
          kind: 'identity_request',
          id: r.request_id,
          reason: 'the superseded identity request changed since',
        });
    }
    if (m.reviews.length > 0) {
      const moved = await tx.review.count({
        where: { id: { in: m.reviews }, canonicalProductId: survivorId },
      });
      if (moved !== m.reviews.length)
        conflicts.push({
          kind: 'reviews',
          id: survivorId,
          reason: 'moved reviews are no longer on the surviving product',
        });
    }

    // Identity activity since the merge for every offer it touched - things
    // the identityRevision does not show (a report, its evidence and admin
    // request, an open job that would write some later). The merge's own
    // re-check (its correlation id) is part of the merge, not activity.
    const touched = [
      ...new Set([
        ...offerIds,
        ...requests.map((r) => r.vendorOfferId),
        ...ovRows.map((r) => r.vendorOfferId),
        ...candidates.map((c) => c.offerVariant.vendorOfferId),
      ]),
    ];
    if (touched.length > 0) {
      const notTheMerge = {
        OR: [
          { correlationId: null },
          { correlationId: { not: merge.correlationId } },
        ],
      };
      const evidence = await tx.identityEvidence.findMany({
        where: {
          vendorOfferId: { in: touched },
          createdAt: { gt: since },
          ...notTheMerge,
        },
        select: { id: true, kind: true },
        orderBy: { id: 'asc' },
      });
      for (const e of evidence)
        conflicts.push({
          kind: 'identity_evidence',
          id: e.id,
          reason: `${e.kind} evidence was recorded after the merge`,
        });
      const newRequests = await tx.identityVerificationRequest.findMany({
        where: { vendorOfferId: { in: touched }, createdAt: { gt: since } },
        select: { id: true, origin: true },
        orderBy: { id: 'asc' },
      });
      for (const r of newRequests)
        conflicts.push({
          kind: 'identity_request',
          id: r.id,
          reason: `a ${r.origin} identity request was opened after the merge`,
        });
      const reports = await tx.$queryRaw<{ id: string }[]>`
        SELECT mr.id
          FROM match_reports mr
          JOIN match_review_candidates c ON c.id = mr."candidateId"
          JOIN offer_variants ov ON ov.id = c."offerVariantId"
         WHERE ov."vendorOfferId" = ANY(${touched}::text[])
           AND mr."createdAt" > ${since}
         ORDER BY mr.id`;
      for (const r of reports)
        conflicts.push({
          kind: 'match_report',
          id: r.id,
          reason: 'a shopper reported this match after the merge',
        });
      const jobs = await tx.identityRecheckJob.findMany({
        where: {
          vendorOfferId: { in: touched },
          status: { in: ['PENDING', 'PROCESSING', 'FAILED', 'DEAD'] },
          OR: [
            { kind: 'REPORT' },
            { correlationId: { not: merge.correlationId } },
          ],
        },
        select: { id: true, kind: true, status: true },
        orderBy: { id: 'asc' },
      });
      for (const j of jobs)
        conflicts.push({
          kind: 'identity_job',
          id: j.id,
          reason: `an identity ${j.kind === 'REPORT' ? 'report escalation' : 're-check'} is still ${j.status} - it would write after the revert`,
        });
    }

    // Moved size guides: content, versions and applicability exactly as the
    // merge left them (editors lock the guide row first - held here).
    for (const g of m.size_guides_moved) {
      const id = typeof g === 'string' ? g : g.id;
      const row = await tx.sizeGuide.findUnique({
        where: { id },
        select: { canonicalProductId: true },
      });
      const now = await sizeGuideFingerprint(tx, id);
      if (
        !row ||
        row.canonicalProductId !== survivorId ||
        typeof g === 'string' ||
        now !== g.fingerprint
      )
        conflicts.push({
          kind: 'size_guide',
          id,
          reason: !row
            ? 'the size guide no longer exists'
            : row.canonicalProductId !== survivorId
              ? 'the size guide was moved after the merge'
              : 'the size guide was edited after the merge (name, versions, content or applicability)',
        });
    }

    if (conflicts.length > 0) {
      const row = await this.auditLog.record(
        {
          actorId,
          correlationId,
          action: 'canonical_product.merge_revert_conflict',
          entityType: 'CanonicalProductMerge',
          entityId: mergeId,
          beforeState: { loser_id: loserId, survivor_id: survivorId },
          afterState: {
            reason,
            conflicts,
          } as unknown as Prisma.InputJsonValue,
        },
        tx,
      );
      return { applied: false, conflicts, auditLogId: row.id };
    }

    // --- set: everything back, one transaction ---
    const restored: Record<string, number> = {
      offers: m.offers.length,
      exact_links: m.exact_links.length,
      proposals: m.proposals.length,
      review_candidates:
        m.candidates_repointed.length + m.candidates_closed.length,
      identity_requests: m.requests_moved.length + m.requests_superseded.length,
      reviews: m.reviews.length,
      evidence_invalidated: m.evidence_carried.length,
      size_guides: guideIds.length,
      favorites: 0,
      comparison_items: 0,
      collection_items: 0,
    };
    for (const p of m.variant_pairs) {
      await tx.canonicalProductVariant.update({
        where: { id: p.loser_variant_id },
        data: { mergedIntoVariantId: null },
      });
    }
    await tx.canonicalProduct.update({
      where: { id: loserId },
      data: {
        status: m.loser_status_before as never,
        mergedIntoId: null,
      },
    });
    for (const o of m.offers) {
      await tx.vendorOffer.update({
        where: { id: o.offer_id },
        data: { canonicalProductId: loserId },
      });
    }
    for (const l of m.exact_links) {
      await tx.offerVariant.update({
        where: { id: l.offer_variant_id },
        data: { canonicalVariantId: l.from },
      });
    }
    for (const p of m.proposals) {
      await tx.offerVariant.update({
        where: { id: p.offer_variant_id },
        data: { proposedCanonicalVariantId: p.from },
      });
    }
    for (const c of m.candidates_repointed) {
      await tx.matchReviewCandidate.update({
        where: { id: c.candidate_id },
        data: { canonicalVariantId: c.from },
      });
    }
    for (const c of m.candidates_closed) {
      await tx.matchReviewCandidate.update({
        where: { id: c.candidate_id },
        data: { status: 'PENDING', decidedAt: null },
      });
    }
    for (const r of m.requests_moved) {
      await tx.identityVerificationRequest.update({
        where: { id: r.request_id },
        data: {
          canonicalProductId: loserId,
          variantLinks: r.from_links as Prisma.InputJsonValue,
        },
      });
    }
    for (const r of m.requests_superseded) {
      await tx.identityVerificationRequest.update({
        where: { id: r.request_id },
        data: { status: 'PENDING', decidedAt: null, decisionNote: null },
      });
    }
    if (m.reviews.length > 0) {
      await tx.review.updateMany({
        where: { id: { in: m.reviews } },
        data: { canonicalProductId: loserId },
      });
    }
    for (const id of guideIds) {
      await tx.sizeGuide.update({
        where: { id },
        data: { canonicalProductId: loserId },
      });
    }
    const evidenceActor: EvidenceActor = {
      type: 'USER',
      userId: actorId,
      role: 'PLATFORM_ADMIN',
    };
    for (const e of m.evidence_carried) {
      await this.evidence.invalidate(
        tx,
        e.evidence_id,
        evidenceActor,
        `MERGE_REVERTED: ${reason}`,
        correlationId,
      );
    }

    // --- customers' / admins' own data: restored only where nobody acted since
    const skipped: MergeRevertConflict[] = [];
    const skip = (kind: string, id: string, why: string) =>
      skipped.push({ kind, id, reason: why });
    const removedSince = async (
      entries: { entityType: string; entityId: string; actions: string[] }[],
    ) =>
      (await tx.auditLog.count({
        where: {
          occurredAt: { gte: since },
          OR: entries.map((e) => ({
            entityType: e.entityType,
            entityId: e.entityId,
            action: { in: e.actions },
          })),
        },
      })) > 0;
    const UNKNOWN =
      'gone after the merge with no record of why - not restored (never guessed)';

    for (const id of m.favorites_moved) {
      const row = await tx.favorite.findUnique({ where: { id } });
      if (row && row.canonicalProductId === survivorId) {
        await tx.favorite.update({
          where: { id },
          data: { canonicalProductId: loserId },
        });
        restored.favorites += 1;
      } else if (row) {
        skip('favorite', id, 'changed after the merge - left as it is');
      } else if (
        await removedSince([
          {
            entityType: 'Favorite',
            entityId: id,
            actions: ['favorite.removed'],
          },
        ])
      ) {
        skip(
          'favorite',
          id,
          'removed by the customer after the merge - not restored',
        );
      } else skip('favorite', id, UNKNOWN);
    }
    for (const x of m.favorites_merged) {
      const kept = await tx.favorite.findUnique({ where: { id: x.kept_id } });
      if (kept && kept.canonicalProductId === survivorId) {
        const clash = await tx.favorite.findUnique({
          where: {
            userId_canonicalProductId: {
              userId: x.removed.user_id,
              canonicalProductId: loserId,
            },
          },
          select: { id: true },
        });
        if (clash) {
          skip(
            'favorite',
            x.removed.id,
            'the customer has that favourite again - not duplicated',
          );
          continue;
        }
        await tx.favorite.create({
          data: {
            id: x.removed.id,
            userId: x.removed.user_id,
            targetType: 'PRODUCT',
            canonicalProductId: loserId,
            createdAt: new Date(x.removed.created_at),
          },
        });
        await tx.favorite.update({
          where: { id: kept.id },
          data: { createdAt: new Date(x.kept_created_at_before) },
        });
        restored.favorites += 1;
      } else if (kept) {
        skip(
          'favorite',
          x.removed.id,
          'the merged favourite changed after the merge - left as it is',
        );
      } else if (
        await removedSince([
          {
            entityType: 'Favorite',
            entityId: x.kept_id,
            actions: ['favorite.removed'],
          },
        ])
      ) {
        // the one favourite left stood for both products - removing it removed both
        skip(
          'favorite',
          x.removed.id,
          'removed by the customer after the merge - not restored',
        );
      } else skip('favorite', x.removed.id, UNKNOWN);
    }

    // (deleting a whole set records a removal for each of its items)
    const itemRemoved = (itemId: string) =>
      removedSince([
        {
          entityType: 'ComparisonSetItem',
          entityId: itemId,
          actions: ['comparison_set_item.removed'],
        },
      ]);
    for (const id of m.comparison_items_moved) {
      const row = await tx.comparisonSetItem.findUnique({ where: { id } });
      if (row && row.canonicalProductId === survivorId) {
        await tx.comparisonSetItem.update({
          where: { id },
          data: { canonicalProductId: loserId },
        });
        restored.comparison_items += 1;
      } else if (row)
        skip('comparison_item', id, 'changed after the merge - left as it is');
      else if (await itemRemoved(id))
        skip(
          'comparison_item',
          id,
          'removed by the customer after the merge - not restored',
        );
      else skip('comparison_item', id, UNKNOWN);
    }
    for (const x of m.comparison_items_merged) {
      const kept = await tx.comparisonSetItem.findUnique({
        where: { id: x.kept_id },
      });
      if (kept && kept.canonicalProductId === survivorId) {
        const clash = await tx.comparisonSetItem.findUnique({
          where: {
            comparisonSetId_canonicalProductId: {
              comparisonSetId: x.removed.comparison_set_id,
              canonicalProductId: loserId,
            },
          },
          select: { id: true },
        });
        if (clash) {
          skip(
            'comparison_item',
            x.removed.id,
            'the set has that product again - not duplicated',
          );
          continue;
        }
        await tx.comparisonSetItem.create({
          data: {
            id: x.removed.id,
            comparisonSetId: x.removed.comparison_set_id,
            canonicalProductId: loserId,
            addedAt: new Date(x.removed.added_at),
          },
        });
        await tx.comparisonSetItem.update({
          where: { id: kept.id },
          data: { addedAt: new Date(x.kept_added_at_before) },
        });
        restored.comparison_items += 1;
      } else if (kept) {
        skip(
          'comparison_item',
          x.removed.id,
          'the merged item changed after the merge - left as it is',
        );
      } else if (await itemRemoved(x.kept_id)) {
        skip(
          'comparison_item',
          x.removed.id,
          'removed by the customer after the merge - not restored',
        );
      } else skip('comparison_item', x.removed.id, UNKNOWN);
    }

    // a collection item list is replaced whole on every admin edit, and
    // every edit is audited on the collection: an edit since the merge means
    // the admin's list stands as it is
    const editedSince = (collectionId: string) =>
      removedSince([
        {
          entityType: 'PlatformCollection',
          entityId: collectionId,
          actions: [
            'platform_collection_item.added',
            'platform_collection_item.removed',
            'platform_collection_item.reordered',
            'platform_collection.deleted',
          ],
        },
      ]);
    const EDITED =
      'the collection was edited by an admin after the merge - left as the admin made it';
    const movedCollection = new Map(
      (
        await tx.platformCollectionItem.findMany({
          where: { id: { in: m.collection_items_moved } },
          select: { id: true, collectionId: true, canonicalProductId: true },
        })
      ).map((i) => [i.id, i]),
    );
    for (const id of m.collection_items_moved) {
      const row = movedCollection.get(id);
      if (row && (await editedSince(row.collectionId)))
        skip('collection_item', id, EDITED);
      else if (row && row.canonicalProductId === survivorId) {
        await tx.platformCollectionItem.update({
          where: { id },
          data: { canonicalProductId: loserId },
        });
        restored.collection_items += 1;
      } else if (row)
        skip('collection_item', id, 'changed after the merge - left as it is');
      else
        skip(
          'collection_item',
          id,
          'gone after the merge (the collection list was replaced) - left as the admin made it',
        );
    }
    for (const x of m.collection_items_merged) {
      if (await editedSince(x.removed.collection_id)) {
        skip('collection_item', x.removed.id, EDITED);
        continue;
      }
      const kept = await tx.platformCollectionItem.findUnique({
        where: { id: x.kept_id },
        select: { canonicalProductId: true },
      });
      const busy = await tx.platformCollectionItem.findFirst({
        where: {
          collectionId: x.removed.collection_id,
          OR: [
            { canonicalProductId: loserId },
            { sortOrder: x.removed.sort_order },
          ],
        },
        select: { id: true },
      });
      if (!kept || kept.canonicalProductId !== survivorId || busy) {
        skip('collection_item', x.removed.id, UNKNOWN);
        continue;
      }
      await tx.platformCollectionItem.create({
        data: {
          id: x.removed.id,
          collectionId: x.removed.collection_id,
          canonicalProductId: loserId,
          sortOrder: x.removed.sort_order,
          addedById: x.removed.added_by_id,
          createdAt: new Date(x.removed.created_at),
        },
      });
      restored.collection_items += 1;
    }

    await tx.canonicalProductMerge.update({
      where: { id: mergeId },
      data: {
        status: 'REVERTED',
        revertedAt: new Date(),
        revertedById: actorId,
        revertCorrelationId: correlationId,
      },
    });
    const recheckJobIds: string[] = [];
    for (const offerId of offerIds) {
      recheckJobIds.push(
        await this.recheck.enqueueRecheck(
          tx,
          offerId,
          'a reverted catalog merge',
          correlationId,
        ),
      );
    }
    await this.auditLog.record(
      {
        actorId,
        correlationId,
        action: 'canonical_product.merge_reverted',
        entityType: 'CanonicalProductMerge',
        entityId: mergeId,
        beforeState: {
          status: 'APPLIED',
          loser_id: loserId,
          survivor_id: survivorId,
          merge_correlation_id: merge.correlationId,
        },
        afterState: {
          status: 'REVERTED',
          loser_status: m.loser_status_before,
          reason,
          restored,
          skipped,
        } as unknown as Prisma.InputJsonValue,
      },
      tx,
    );
    return {
      applied: true,
      loserId,
      survivorId,
      restored,
      skipped,
      recheckJobIds,
    };
  }

  // ------------------------------------------------------------- split

  async split(
    tx: Prisma.TransactionClient,
    sourceProductId: string,
    variantIds: string[],
    newProduct: NewProductInput,
    actorId: string,
    correlationId: string,
  ): Promise<{
    newProductId: string;
    movedVariantIds: string[];
    movedVendorOfferIds: string[];
    recheckJobIds: string[];
  }> {
    if (variantIds.length === 0) {
      throw new BadRequestException({
        code: 'SPLIT_REQUIRES_AT_LEAST_ONE_VARIANT',
        message: 'Select at least one variant to split out',
      });
    }

    // --- Review-round fix: lock CanonicalProduct FIRST, before any
    // discovery at all - see merge()'s own comment above. ---
    await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${sourceProductId} FOR UPDATE`;

    const source = await tx.canonicalProduct.findUnique({
      where: { id: sourceProductId },
    });
    if (!source) {
      throw new NotFoundException({
        code: 'CANONICAL_PRODUCT_NOT_FOUND',
        message: 'Source canonical product not found',
      });
    }
    if (source.status === 'MERGED') {
      throw new ConflictException({
        code: 'SOURCE_ALREADY_MERGED',
        message: 'This product is already merged away and cannot be split',
      });
    }

    // --- Discovery, only now safe (see comment above) ---
    const allVariants = await tx.canonicalProductVariant.findMany({
      where: { canonicalProductId: sourceProductId },
    });
    const allVariantIds = new Set(allVariants.map((v) => v.id));
    if (!variantIds.every((id) => allVariantIds.has(id))) {
      throw new BadRequestException({
        code: 'SPLIT_VARIANT_NOT_IN_SOURCE',
        message: 'Every selected variant must belong to the source product',
      });
    }
    if (variantIds.length === allVariantIds.size) {
      throw new BadRequestException({
        code: 'SPLIT_CANNOT_MOVE_ALL_VARIANTS',
        message:
          'A split must leave at least one variant behind - moving all of them is a rename, not a split',
      });
    }
    const affectedOfferVariants = await tx.offerVariant.findMany({
      where: { canonicalVariantId: { in: [...allVariantIds] } },
    });
    const affectedVendorOfferIds = [
      ...new Set(affectedOfferVariants.map((ov) => ov.vendorOfferId)),
    ];

    // --- Lock the freshly-discovered sets, fixed order ---
    for (const id of affectedVendorOfferIds.sort()) {
      await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${id} FOR UPDATE`;
    }
    for (const id of affectedOfferVariants.map((ov) => ov.id).sort()) {
      await tx.$queryRaw`SELECT id FROM offer_variants WHERE id = ${id} FOR UPDATE`;
    }
    for (const id of [...allVariantIds].sort()) {
      await tx.$queryRaw`SELECT id FROM canonical_product_variants WHERE id = ${id} FOR UPDATE`;
    }

    // --- Span check: would this split leave a VendorOffer with
    // variants selected to move AND variants staying behind? ---
    const selectedSet = new Set(variantIds);
    const bucketsByVendorOffer = new Map<string, Set<'moving' | 'staying'>>();
    for (const ov of affectedOfferVariants) {
      if (!ov.canonicalVariantId) continue;
      const bucket = selectedSet.has(ov.canonicalVariantId)
        ? 'moving'
        : 'staying';
      const set = bucketsByVendorOffer.get(ov.vendorOfferId) ?? new Set();
      set.add(bucket);
      bucketsByVendorOffer.set(ov.vendorOfferId, set);
    }
    const spanningVendorOfferIds = [...bucketsByVendorOffer.entries()]
      .filter(([, set]) => set.size > 1)
      .map(([id]) => id);
    if (spanningVendorOfferIds.length > 0) {
      // No writes at all above this point - safe to reject outright.
      throw new UnprocessableEntityException({
        code: 'SPLIT_WOULD_SPAN_VENDOR_OFFER',
        message:
          'This split would leave a VendorOffer with variants split across two canonical products - not supported this sprint',
        details: spanningVendorOfferIds.map((id) => ({
          vendor_offer_id: id,
        })),
      });
    }

    // --- All-or-nothing writes ---
    const created = await tx.canonicalProduct.create({
      data: {
        brandId: newProduct.brandId,
        categoryId: newProduct.categoryId,
        modelName: newProduct.modelName,
        status: 'DRAFT',
      },
    });
    await tx.canonicalProductVariant.updateMany({
      where: { id: { in: variantIds } },
      data: { canonicalProductId: created.id },
    });
    const movingVendorOfferIds = [...bucketsByVendorOffer.entries()]
      .filter(([, set]) => set.has('moving'))
      .map(([id]) => id);
    for (const vendorOfferId of movingVendorOfferIds) {
      await tx.vendorOffer.update({
        where: { id: vendorOfferId },
        data: { canonicalProductId: created.id },
      });
    }

    // Phase 5 batch 3: the moved offers' links keep the decisions behind
    // them (the variants keep their ids - only the model changed), and a
    // pending request about the source now asks about the new model.
    // Reviews, favourites and comparison items stay with the source: the
    // purchase source is pinned and a product favourite meant the source.
    const carried = {
      evidence_carried: [] as MergeManifest['evidence_carried'],
    };
    await this.carryEvidence(
      tx,
      movingVendorOfferIds,
      sourceProductId,
      created.id,
      new Map(),
      { type: 'SYSTEM', userId: null, role: 'CATALOG_SPLIT' },
      { by: 'SPLIT', source_id: sourceProductId, actor_id: actorId },
      correlationId,
      carried,
    );
    const requests = {
      requests_moved: [] as MergeManifest['requests_moved'],
      requests_superseded: [] as MergeManifest['requests_superseded'],
    };
    await this.moveRequests(
      tx,
      movingVendorOfferIds,
      sourceProductId,
      created.id,
      new Map(),
      requests,
    );
    const recheckJobIds: string[] = [];
    for (const offerId of [...movingVendorOfferIds].sort()) {
      recheckJobIds.push(
        await this.recheck.enqueueRecheck(
          tx,
          offerId,
          'a catalog split',
          correlationId,
        ),
      );
    }

    await this.auditLog.record(
      {
        actorId,
        correlationId,
        action: 'canonical_product.split',
        entityType: 'CanonicalProduct',
        entityId: sourceProductId,
        beforeState: { source_variant_count: allVariants.length },
        afterState: {
          new_product_id: created.id,
          moved_variant_ids: variantIds,
          moved_vendor_offer_ids: movingVendorOfferIds,
          carried_evidence: carried.evidence_carried,
          identity_requests_moved: requests.requests_moved.map(
            (r) => r.request_id,
          ),
        },
      },
      tx,
    );

    return {
      newProductId: created.id,
      movedVariantIds: variantIds,
      movedVendorOfferIds: movingVendorOfferIds,
      recheckJobIds,
    };
  }
}
