import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  classifyGlobalIdentifier,
  DERIVED_KINDS,
  deriveFacts,
  EvidenceKind,
  EvidencePolarity,
  EvidenceScope,
  EvidenceStrength,
  factKey,
  GateLookups,
  GlobalIdentifierType,
  InForceEvidence,
  normalizeMpn,
  realBrandId,
} from './identity-gate';

export interface EvidenceActor {
  type: 'USER' | 'SYSTEM' | 'ENGINE';
  userId: string | null;
  /** OWNER | PLATFORM_ADMIN | a SYSTEM component name */
  role: string;
}

export const SYSTEM_GATE: EvidenceActor = {
  type: 'SYSTEM',
  userId: null,
  role: 'IDENTITY_GATE',
};

export interface NewEvidence {
  vendorOfferId: string;
  canonicalProductId: string;
  kind: EvidenceKind;
  polarity: EvidencePolarity;
  strength: EvidenceStrength;
  scope: EvidenceScope;
  offerVariantId?: string | null;
  canonicalVariantId?: string | null;
  payload?: Record<string, unknown>;
  requestId?: string | null;
}

const NOT_TARGETS = ['MERGED', 'ARCHIVED'] as const;

/**
 * VIA Phase 5 batch 2: the identity_evidence table (append-only - the DB
 * refuses UPDATE / DELETE / TRUNCATE). A row is "in force" until an
 * INVALIDATION row points at it.
 *
 * Data-derived facts (identifiers, brand, type, audience) are recomputed
 * from the rows every time a decision is made: a new fact is appended, a
 * fact that no longer holds is invalidated by the SYSTEM. A fact the
 * platform admin invalidated stays invalidated (sticky) - recomputing
 * the same fact never brings it back.
 */
@Injectable()
export class IdentityEvidenceService {
  async inForce(
    tx: Prisma.TransactionClient,
    offerId: string,
    canonicalProductId: string,
  ): Promise<InForceEvidence[]> {
    const rows = await tx.identityEvidence.findMany({
      where: {
        vendorOfferId: offerId,
        canonicalProductId,
        kind: { not: 'INVALIDATION' },
        invalidatedBy: { is: null },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        kind: true,
        polarity: true,
        strength: true,
        scope: true,
        offerVariantId: true,
        canonicalVariantId: true,
      },
    });
    return rows;
  }

  async record(
    tx: Prisma.TransactionClient,
    e: NewEvidence,
    actor: EvidenceActor,
    correlationId: string | null,
  ) {
    const offer = await tx.vendorOffer.findUnique({
      where: { id: e.vendorOfferId },
      select: { vendorId: true },
    });
    if (!offer) {
      throw new NotFoundException({
        code: 'VENDOR_OFFER_NOT_FOUND',
        message: 'Offer not found',
      });
    }
    return tx.identityEvidence.create({
      data: {
        vendorId: offer.vendorId,
        vendorOfferId: e.vendorOfferId,
        canonicalProductId: e.canonicalProductId,
        offerVariantId: e.offerVariantId ?? null,
        canonicalVariantId: e.canonicalVariantId ?? null,
        kind: e.kind,
        polarity: e.polarity,
        strength: e.strength,
        scope: e.scope,
        actorType: actor.type,
        actorUserId: actor.type === 'USER' ? actor.userId : null,
        actorRole: actor.role,
        payload: (e.payload ?? {}) as Prisma.InputJsonValue,
        requestId: e.requestId ?? null,
        correlationId,
      },
    });
  }

  /** Neutralises one row (append-only: a new INVALIDATION row). */
  async invalidate(
    tx: Prisma.TransactionClient,
    evidenceId: string,
    actor: EvidenceActor,
    reason: string,
    correlationId: string | null,
    requestId: string | null = null,
  ) {
    const target = await tx.identityEvidence.findUnique({
      where: { id: evidenceId },
      select: {
        id: true,
        vendorId: true,
        vendorOfferId: true,
        canonicalProductId: true,
        kind: true,
        invalidatedBy: { select: { id: true } },
      },
    });
    if (!target || target.kind === 'INVALIDATION') {
      throw new NotFoundException({
        code: 'IDENTITY_EVIDENCE_NOT_FOUND',
        message: 'No evidence row with this id',
      });
    }
    if (target.invalidatedBy) return target.invalidatedBy; // already
    return tx.identityEvidence.create({
      data: {
        vendorId: target.vendorId,
        vendorOfferId: target.vendorOfferId,
        canonicalProductId: target.canonicalProductId,
        kind: 'INVALIDATION',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'NONE',
        actorType: actor.type,
        actorUserId: actor.type === 'USER' ? actor.userId : null,
        actorRole: actor.role,
        payload: { reason } as Prisma.InputJsonValue,
        invalidatesEvidenceId: target.id,
        requestId,
        correlationId,
      },
    });
  }

  /** Invalidates every in-force row of the pair matching `kinds`. */
  async invalidateKinds(
    tx: Prisma.TransactionClient,
    offerId: string,
    canonicalProductId: string,
    kinds: EvidenceKind[],
    actor: EvidenceActor,
    reason: string,
    correlationId: string | null,
    filter: (e: InForceEvidence) => boolean = () => true,
  ): Promise<number> {
    const rows = (await this.inForce(tx, offerId, canonicalProductId)).filter(
      (e) => kinds.includes(e.kind) && filter(e),
    );
    for (const r of rows) {
      await this.invalidate(tx, r.id, actor, reason, correlationId);
    }
    return rows.length;
  }

  /**
   * Recomputes the data-derived facts for (offer, model) and brings the
   * table in line: new facts appended, gone facts invalidated by the
   * SYSTEM, admin-invalidated facts left invalidated.
   */
  async refreshDerived(
    tx: Prisma.TransactionClient,
    offerId: string,
    canonicalProductId: string,
    correlationId: string | null,
  ): Promise<InForceEvidence[]> {
    const [offer, product] = await Promise.all([
      tx.vendorOffer.findUnique({
        where: { id: offerId },
        select: {
          brandId: true,
          productTypeCode: true,
          audiences: { select: { audience: true } },
          variants: {
            select: { id: true, identifierType: true, identifierValue: true },
            orderBy: { id: 'asc' },
          },
        },
      }),
      tx.canonicalProduct.findUnique({
        where: { id: canonicalProductId },
        select: {
          id: true,
          brandId: true,
          variants: {
            where: { mergedIntoVariantId: null },
            select: { id: true, gtin: true, mpn: true },
          },
        },
      }),
    ]);
    if (!offer || !product) {
      throw new NotFoundException({
        code: 'IDENTITY_PAIR_NOT_FOUND',
        message: 'Offer or shared product not found',
      });
    }
    const trusted = await tx.vendorOffer.findMany({
      where: {
        canonicalProductId,
        identityTrust: { not: null },
        id: { not: offerId },
      },
      select: {
        productTypeCode: true,
        audiences: { select: { audience: true } },
      },
    });
    const profile = {
      productTypeCodes: [
        ...new Set(
          trusted.map((t) => t.productTypeCode).filter((c): c is string => !!c),
        ),
      ],
      audiences: [
        ...new Set(trusted.flatMap((t) => t.audiences.map((a) => a.audience))),
      ],
    };
    const offerBrand = realBrandId(offer.brandId);
    const lookups = await this.lookups(tx, offerBrand, offer.variants);
    const facts = deriveFacts(
      {
        brandId: offerBrand,
        productTypeCode: offer.productTypeCode,
        audiences: offer.audiences.map((a) => a.audience),
        variants: offer.variants,
      },
      { ...product, brandId: realBrandId(product.brandId), profile },
      lookups,
    );

    const existing = await tx.identityEvidence.findMany({
      where: {
        vendorOfferId: offerId,
        canonicalProductId,
        kind: { in: [...DERIVED_KINDS] as EvidenceKind[] },
      },
      select: {
        id: true,
        kind: true,
        polarity: true,
        scope: true,
        offerVariantId: true,
        canonicalVariantId: true,
        payload: true,
        invalidatedBy: { select: { actorType: true } },
      },
    });
    const inForceByKey = new Map<string, string>();
    const sticky = new Set<string>();
    for (const row of existing) {
      const key = factKey(row);
      if (!row.invalidatedBy) inForceByKey.set(key, row.id);
      else if (row.invalidatedBy.actorType === 'USER') sticky.add(key);
    }
    const factKeys = new Set(facts.map(factKey));
    for (const f of facts) {
      const key = factKey(f);
      if (inForceByKey.has(key) || sticky.has(key)) continue;
      await this.record(
        tx,
        {
          vendorOfferId: offerId,
          canonicalProductId,
          kind: f.kind,
          polarity: f.polarity,
          strength: f.strength,
          scope: f.scope,
          offerVariantId: f.offerVariantId,
          canonicalVariantId: f.canonicalVariantId,
          payload: f.payload,
        },
        SYSTEM_GATE,
        correlationId,
      );
    }
    for (const [key, id] of inForceByKey) {
      if (!factKeys.has(key)) {
        await this.invalidate(
          tx,
          id,
          SYSTEM_GATE,
          'FACT_NO_LONGER_HOLDS',
          correlationId,
        );
      }
    }
    return this.inForce(tx, offerId, canonicalProductId);
  }

  private async lookups(
    tx: Prisma.TransactionClient,
    brandId: string | null,
    variants: {
      identifierType: string | null;
      identifierValue: string | null;
    }[],
  ): Promise<GateLookups> {
    const spellings = new Set<string>();
    const mpns = new Set<string>();
    for (const v of variants) {
      if (!v.identifierType || !v.identifierValue) continue;
      if (v.identifierType === 'MPN') {
        const m = normalizeMpn(v.identifierValue);
        if (m) mpns.add(m);
        continue;
      }
      const cls = classifyGlobalIdentifier(
        v.identifierType as GlobalIdentifierType,
        v.identifierValue,
      );
      if (cls.kind === 'GLOBAL') cls.lookup.forEach((g) => spellings.add(g));
    }
    const gtinOwner: GateLookups['gtinOwner'] = new Map();
    if (spellings.size > 0) {
      // Phase 5 batch 3: a merged variant's identifiers belong to the
      // variant it was merged into (to the end of the chain) - a merge
      // never takes the strong evidence away from the links it moved.
      const rows = await tx.canonicalProductVariant.findMany({
        where: { gtin: { in: [...spellings] } },
        select: { id: true, gtin: true, mergedIntoVariantId: true },
      });
      const live = await liveVariantsOf(tx, rows);
      for (const r of rows) {
        const owner = live.get(r.id);
        if (owner) gtinOwner.set(r.gtin!, owner);
      }
    }
    const mpnProductsOfBrand: GateLookups['mpnProductsOfBrand'] = new Map();
    if (brandId && mpns.size > 0) {
      const rows = await brandMpnRowsFollowingMerges(tx, brandId, [...mpns]);
      for (const r of rows) {
        const list = mpnProductsOfBrand.get(r.mpn) ?? [];
        if (!list.includes(r.canonical_product_id))
          list.push(r.canonical_product_id);
        mpnProductsOfBrand.set(r.mpn, list);
      }
    }
    return { gtinOwner, mpnProductsOfBrand };
  }
}

/**
 * Phase 5 batch 3: where each variant's identifiers live now - itself, or
 * (merged away) the variant it was merged into, followed to the end of the
 * chain; only variants of a live model (not MERGED / ARCHIVED) count.
 */
export async function liveVariantsOf(
  tx: Prisma.TransactionClient,
  rows: { id: string; mergedIntoVariantId: string | null }[],
): Promise<
  Map<string, { canonicalVariantId: string; canonicalProductId: string }>
> {
  const finalOf = new Map<string, string>();
  const next = new Map<string, string | null>(
    rows.map((r) => [r.id, r.mergedIntoVariantId]),
  );
  for (const r of rows) {
    let id = r.id;
    for (let hop = 0; hop < 10; hop += 1) {
      if (!next.has(id)) {
        const v = await tx.canonicalProductVariant.findUnique({
          where: { id },
          select: { mergedIntoVariantId: true },
        });
        next.set(id, v?.mergedIntoVariantId ?? null);
      }
      const to = next.get(id);
      if (!to) break;
      id = to;
    }
    finalOf.set(r.id, id);
  }
  const finals = await tx.canonicalProductVariant.findMany({
    where: {
      id: { in: [...new Set(finalOf.values())] },
      mergedIntoVariantId: null,
      canonicalProduct: { status: { notIn: [...NOT_TARGETS] } },
    },
    select: { id: true, canonicalProductId: true },
  });
  const byId = new Map(finals.map((v) => [v.id, v]));
  const out = new Map<
    string,
    { canonicalVariantId: string; canonicalProductId: string }
  >();
  for (const [from, to] of finalOf) {
    const v = byId.get(to);
    if (v)
      out.set(from, {
        canonicalVariantId: v.id,
        canonicalProductId: v.canonicalProductId,
      });
  }
  return out;
}

/** brandMpnRows for the evidence gate: a merged variant of the brand
 * counts as the live variant it was merged into. */
export async function brandMpnRowsFollowingMerges(
  tx: Prisma.TransactionClient,
  brandId: string,
  normalizedMpns: string[],
): Promise<{ id: string; canonical_product_id: string; mpn: string }[]> {
  const rows = await tx.$queryRaw<
    { id: string; merged_into: string | null; mpn: string }[]
  >`
    SELECT cpv.id, cpv."mergedIntoVariantId" AS merged_into,
           upper(regexp_replace(cpv.mpn, '[\\s\\-_./]', '', 'g')) AS mpn
      FROM canonical_product_variants cpv
      JOIN canonical_products cp ON cp.id = cpv."canonicalProductId"
     WHERE cp."brandId" = ${brandId}
       AND cpv.mpn IS NOT NULL
       AND upper(regexp_replace(cpv.mpn, '[\\s\\-_./]', '', 'g')) = ANY(${normalizedMpns}::text[])
     ORDER BY cpv.id`;
  const live = await liveVariantsOf(
    tx,
    rows.map((r) => ({ id: r.id, mergedIntoVariantId: r.merged_into })),
  );
  const out: { id: string; canonical_product_id: string; mpn: string }[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const v = live.get(r.id);
    if (!v || seen.has(`${v.canonicalVariantId}|${r.mpn}`)) continue;
    seen.add(`${v.canonicalVariantId}|${r.mpn}`);
    out.push({
      id: v.canonicalVariantId,
      canonical_product_id: v.canonicalProductId,
      mpn: r.mpn,
    });
  }
  return out;
}

/** Canonical variants of a brand's live models carrying these MPNs
 * (normalised the same way as normalizeMpn). */
export function brandMpnRows(
  tx: Prisma.TransactionClient,
  brandId: string,
  normalizedMpns: string[],
) {
  return tx.$queryRaw<
    { id: string; canonical_product_id: string; mpn: string }[]
  >`
    SELECT cpv.id, cpv."canonicalProductId" AS canonical_product_id,
           upper(regexp_replace(cpv.mpn, '[\\s\\-_./]', '', 'g')) AS mpn
      FROM canonical_product_variants cpv
      JOIN canonical_products cp ON cp.id = cpv."canonicalProductId"
     WHERE cp."brandId" = ${brandId}
       AND cp.status NOT IN ('MERGED', 'ARCHIVED')
       AND cpv."mergedIntoVariantId" IS NULL
       AND cpv.mpn IS NOT NULL
       AND upper(regexp_replace(cpv.mpn, '[\\s\\-_./]', '', 'g')) = ANY(${normalizedMpns}::text[])
     ORDER BY cpv.id`;
}
