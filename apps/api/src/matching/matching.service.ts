import { Injectable } from '@nestjs/common';
import { OfferIdentifierType, Prisma } from '../../generated/prisma/client';
import { optionalName } from '../common/text/optional-name';
import { PrismaService } from '../prisma/prisma.service';
import { brandMpnRows } from './identity-evidence.service';
import {
  classifyGlobalIdentifier,
  GlobalIdentifierType,
  normalizeMpn,
  realBrandId,
} from './identity-gate';

export interface MatchCandidateResult {
  canonicalVariantId: string | null;
  canonicalProductId: string | null;
}

/**
 * BR-001 / FR-MATCH-002: finds the unambiguous `CanonicalProductVariant`
 * an exact product identifier match on a vendor offer would link to.
 *
 * Sprint 3 remediation (FR-MATCH-012, S3-B03): even an exact identifier
 * match is only ever a *proposal* now, never an immediate link with no
 * human review - "the vendor must explicitly confirm a proposed match...
 * Exact identifier matches can be proposed automatically" (approved-
 * product-decisions-2026-09.md, Sec 3.2 - not PDR-012, which is
 * unrelated/covers store sections). This method still only *finds* the
 * candidate; VendorOffersController.createVariant() stores it as a
 * pending proposal, and confirmMatch() is the only place that ever
 * turns it into a real `canonicalVariantId` link, on the store owner's
 * explicit decision. A non-exact-match offer variant simply stays
 * unmatched until/unless the owner acts on a candidate from
 * searchNonExactCandidates() below (RB-MATCH-002, Sprint 6) - a
 * genuinely separate mechanism, not a replacement for this one.
 *
 * GTIN/EAN/UPC/ISBN are treated as the same "global barcode" lookup,
 * checked against `CanonicalProductVariant.gtin` (which carries a
 * global unique constraint - see its schema comment). MPN is checked
 * against `.mpn`, which is only unique *within* a canonical product
 * (Part 3) - a bare MPN could in principle collide across unrelated
 * products, so an MPN lookup that returns more than one row is treated
 * as ambiguous and deliberately left unproposed, not surfaced as a
 * candidate: only an identifier that unambiguously identifies one
 * variant is ever proposed at all.
 */
/**
 * The offer's text for the similarity signal. Phase A+: an empty (or
 * whitespace-only) part - typically a product without an English name -
 * is left out explicitly, never a blank token.
 */
export function offerMatchingText(
  parts: (string | null | undefined)[],
): string {
  return parts
    .map(optionalName)
    .filter((t): t is string => t !== null)
    .join(' ');
}

@Injectable()
export class MatchingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Phase 5 batch 2 (evidence gate):
   *  - a GTIN/EAN/UPC/ISBN is proposed only when its check digit is right
   *    and it is not a GS1 restricted-circulation (in-store) code - a
   *    store's own code never links two stores;
   *  - an MPN is proposed only INSIDE the offer's brand (`brandId`); no
   *    brand, no MPN proposal;
   *  - merged variants and MERGED / ARCHIVED models are never proposed.
   */
  async findExactMatch(
    identifierType: OfferIdentifierType,
    identifierValue: string,
    tx?: Prisma.TransactionClient,
    brandId?: string | null,
  ): Promise<MatchCandidateResult> {
    const client = (tx ?? this.prisma) as Prisma.TransactionClient;
    const none = { canonicalVariantId: null, canonicalProductId: null };

    if (identifierType === OfferIdentifierType.MPN) {
      const mpn = normalizeMpn(identifierValue);
      const brand = realBrandId(brandId); // "No brand" = no brand
      if (!brand || !mpn) return none;
      const candidates = await brandMpnRows(client, brand, [mpn]);
      if (candidates.length !== 1) return none;
      return {
        canonicalVariantId: candidates[0].id,
        canonicalProductId: candidates[0].canonical_product_id,
      };
    }

    const cls = classifyGlobalIdentifier(
      identifierType as GlobalIdentifierType,
      identifierValue,
    );
    if (cls.kind !== 'GLOBAL') return none;
    // GTIN/EAN/UPC/ISBN share the globally-unique gtin lookup.
    const variants = await client.canonicalProductVariant.findMany({
      where: {
        gtin: { in: cls.lookup },
        mergedIntoVariantId: null,
        canonicalProduct: { status: { notIn: ['MERGED', 'ARCHIVED'] } },
      },
      select: { id: true, canonicalProductId: true },
      take: 2,
    });
    if (variants.length !== 1) return none;
    return {
      canonicalVariantId: variants[0].id,
      canonicalProductId: variants[0].canonicalProductId,
    };
  }

  // ---------------------------------------------------------------
  // Sprint 6 (RB-MATCH-002): non-exact match review queue - ranks
  // CanonicalProductVariant candidates for an OfferVariant that has no
  // exact-identifier match, using structured-attribute + text-
  // similarity signals only (no image-similarity - RB-MATCH-002b,
  // Should, not this sprint).
  // ---------------------------------------------------------------

  private static readonly CANDIDATE_SCORE_THRESHOLD = 0.15;
  private static readonly MAX_CANDIDATES = 10;

  private normalizeTokens(text: string): Set<string> {
    return new Set(
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 0),
    );
  }

  /** Token-set Jaccard similarity - |A∩B| / |A∪B|, deterministic, no
   * external library. 0 when either side has no tokens at all. */
  private textSimilarity(a: string, b: string): number {
    const tokensA = this.normalizeTokens(a);
    const tokensB = this.normalizeTokens(b);
    if (tokensA.size === 0 || tokensB.size === 0) {
      return 0;
    }
    let intersection = 0;
    for (const t of tokensA) {
      if (tokensB.has(t)) {
        intersection += 1;
      }
    }
    const union = tokensA.size + tokensB.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }

  /** Fraction of the canonical variant's own structuralAttributes
   * values (flattened to strings) that appear as a substring somewhere
   * in the offer's free text - a deliberately simple, deterministic
   * stand-in for the per-offer structured-attribute schema this
   * codebase does not have yet (BL-CAT-004, deferred - see
   * OfferVariant's own specsText comment). 0 when there are no
   * attributes to check at all, not 1 - an empty attribute set is not
   * evidence of a match. */
  private structuredAttributeOverlap(
    structuralAttributes: unknown,
    offerText: string,
  ): number {
    if (
      typeof structuralAttributes !== 'object' ||
      structuralAttributes === null
    ) {
      return 0;
    }
    const values = Object.values(
      structuralAttributes as Record<string, unknown>,
    )
      .filter((v) => v !== null && v !== undefined)
      .map((v) => String(v).toLowerCase().trim())
      .filter((v) => v.length > 0);
    if (values.length === 0) {
      return 0;
    }
    const haystack = offerText.toLowerCase();
    const found = values.filter((v) => haystack.includes(v)).length;
    return found / values.length;
  }

  /**
   * Computes and persists ranked MatchReviewCandidate rows for one
   * OfferVariant. Deterministic score = 0.5 * text-similarity (offer
   * title/specs vs. brand name + canonical model name) + 0.5 *
   * structured-attribute overlap (see the two private helpers above for
   * the exact formulas) - documented here, not a black box, the same
   * "deterministic and documented" bar PDR-014 sets for the (unrelated)
   * storefront ranking. Only candidates scoring above
   * CANDIDATE_SCORE_THRESHOLD are kept, capped at MAX_CANDIDATES,
   * ranked highest first.
   *
   * "Request re-search" (RB-MATCH-002) is just calling this again - a
   * re-run recomputes and upserts, refreshing any existing PENDING
   * row's score rather than creating a duplicate (the model's own
   * @@unique([offerVariantId, canonicalVariantId]) backs this). A
   * candidate the owner already APPROVED or REJECTED is left alone,
   * never silently reset back to PENDING by a later re-search.
   */
  async searchNonExactCandidates(
    vendorId: string,
    offerVariantId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const client = tx ?? this.prisma;

    const variant = await client.offerVariant.findUniqueOrThrow({
      where: { id: offerVariantId },
      include: { vendorOffer: { include: { brand: true } } },
    });

    // Sprint 17b, Guard A (N.2: "a used/refurbished offer... must never
    // be allowed to inflate a match score"): non-NEW condition gets
    // zero candidates generated, full stop - independent of the scoring
    // formula entirely, not a score penalty. Falls through to the
    // existing manual/unmatched path (FR-MATCH-009); a reviewer must
    // search and assign by hand. Deliberately does not touch any
    // pre-existing candidate rows from an earlier search while the
    // variant was still NEW - this guard only stops NEW candidate
    // generation, it is not a retroactive cleanup.
    if (variant.condition !== 'NEW') {
      return [];
    }

    // Sprint 17 (item 1 of the final review round): brand name,
    // colour/size, and the four PDR-036 template attribute VALUES now
    // feed the text signal - editing them and re-running search is
    // otherwise a complete no-op, since nothing else in this offer's
    // data would have changed. The "No brand" sentinel is deliberately
    // excluded (it carries no matching signal); "N/A" template values
    // are excluded the same way. Still no image/media signal of any
    // kind - see this method's own doc comment.
    const brandText =
      variant.vendorOffer.brand && !variant.vendorOffer.brand.isNoBrandSentinel
        ? variant.vendorOffer.brand.name
        : '';
    const templateValues =
      variant.vendorOffer.templateAttributes &&
      typeof variant.vendorOffer.templateAttributes === 'object' &&
      !Array.isArray(variant.vendorOffer.templateAttributes)
        ? Object.values(
            variant.vendorOffer.templateAttributes as Record<string, string>,
          ).filter((v) => v !== 'N/A')
        : [];
    const offerText = offerMatchingText([
      variant.vendorOffer.titleAr,
      variant.vendorOffer.titleEn,
      variant.specsTextAr,
      variant.specsTextEn,
      brandText,
      variant.colour,
      variant.size,
      ...templateValues,
    ]);

    // Sprint 17b, Guard B (N.2: "a bundle... never matched against a
    // component, no matter how high the title-similarity score"):
    // BUNDLE-type canonical products are excluded from candidate
    // generation entirely, before scoring - a vendor offer can only
    // ever be linked to one by manual admin assignment. Guard C
    // (FR-CAT-006, forward-looking restriction): a restricted product,
    // or one whose category is restricted, is excluded from NEW
    // candidate generation the same way - existing confirmed links are
    // never touched by this (see CanonicalProductsController.restrict()'s
    // own comment), this only stops a NEW vendor offer from getting
    // newly linked to it.
    // Phase 5 (5.2-a R-4): only live identities are candidates - never a
    // variant merged away, never a MERGED or ARCHIVED product.
    const canonicalVariants = await client.canonicalProductVariant.findMany({
      where: {
        mergedIntoVariantId: null,
        canonicalProduct: {
          status: { notIn: ['MERGED', 'ARCHIVED'] },
          productType: { not: 'BUNDLE' },
          isRestricted: false,
          category: { isRestricted: false },
        },
      },
      include: { canonicalProduct: { include: { brand: true } } },
    });

    const scored = canonicalVariants
      .map((cv) => {
        const canonicalText = `${cv.canonicalProduct.brand.name} ${cv.canonicalProduct.modelName}`;
        const score =
          0.5 * this.textSimilarity(offerText, canonicalText) +
          0.5 *
            this.structuredAttributeOverlap(cv.structuralAttributes, offerText);
        return { canonicalVariantId: cv.id, score };
      })
      .filter((c) => c.score > MatchingService.CANDIDATE_SCORE_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, MatchingService.MAX_CANDIDATES);

    const results = [];
    for (const candidate of scored) {
      const key = {
        offerVariantId_canonicalVariantId: {
          offerVariantId,
          canonicalVariantId: candidate.canonicalVariantId,
        },
      };
      // Prisma's upsert() would run its `update` clause unconditionally
      // on any existing row, APPROVED/REJECTED included - checked
      // explicitly first so a re-search can never resurrect or
      // re-score a candidate the owner already decided on.
      const existing = await client.matchReviewCandidate.findUnique({
        where: key,
      });
      if (existing && existing.status !== 'PENDING') {
        continue;
      }
      const row = await client.matchReviewCandidate.upsert({
        where: key,
        update: { score: candidate.score },
        create: {
          vendorId,
          offerVariantId,
          canonicalVariantId: candidate.canonicalVariantId,
          score: candidate.score,
        },
      });
      results.push(row);
    }
    return results.sort((a, b) => b.score - a.score);
  }
}
