import { gs1CheckDigit } from '../common/barcode.util';
import { NO_BRAND_SENTINEL_ID } from '../common/no-brand-sentinel';

/**
 * VIA Phase 5 batch 2 - the evidence gate, pure part (no database).
 *
 * What counts as evidence that an offer IS a given shared model (and,
 * optionally, a given exact variant of it), and when that evidence is
 * enough to link without the platform admin:
 *
 *   link (CORROBORATED) = the store's CURRENT confirmation
 *                       + at least one STRONG supporting fact
 *                       + NO opposing fact in force.
 *   link (VERIFIED)     = the platform admin's inspection (STRONG)
 *                       + NO opposing fact in force.
 *   an exact variant link additionally needs STRONG supporting evidence
 *   for THAT pair (offer variant -> canonical variant).
 *
 * Anything else waits for the admin (an identity verification request).
 */

export type EvidenceKind =
  | 'GTIN_VALID_MATCH'
  | 'GTIN_CHECKSUM_INVALID'
  | 'GTIN_CONFLICT'
  | 'BRAND_MPN_VARIANT'
  | 'BRAND_MPN_MODEL'
  | 'MPN_WITHOUT_BRAND'
  | 'VIA_CODE'
  | 'SUPPLIER_CODE_SCOPED'
  | 'STORE_CODE'
  | 'IMAGE_REUSE_PHASH'
  | 'IMAGE_EMBEDDING_SIM'
  | 'TEXT_SIM'
  | 'ATTRIBUTE_CONTRADICTION'
  | 'ENGINE_RANK'
  | 'SELLER_CONFIRM'
  | 'SELLER_CONFIRM_LEGACY'
  | 'SELLER_RECONFIRM'
  | 'SELLER_REJECT'
  | 'SELLER_WITHDRAW'
  | 'SECOND_SELLER_CONFIRM'
  | 'REPORT'
  | 'REVIEWER_RECOMMENDATION'
  | 'ADMIN_INSPECTION'
  | 'ADMIN_DECISION'
  | 'INVALIDATION';
export type EvidencePolarity = 'SUPPORTS' | 'OPPOSES' | 'NEUTRAL';
export type EvidenceStrength = 'STRONG' | 'MEDIUM' | 'WEAK' | 'NEUTRAL';
export type EvidenceScope = 'VARIANT' | 'PRODUCT' | 'NONE';

/** Facts the gate computes from the data itself (recomputed every time). */
export const DERIVED_KINDS: ReadonlySet<EvidenceKind> = new Set([
  'GTIN_VALID_MATCH',
  'GTIN_CHECKSUM_INVALID',
  'GTIN_CONFLICT',
  'BRAND_MPN_VARIANT',
  'BRAND_MPN_MODEL',
  'MPN_WITHOUT_BRAND',
  'STORE_CODE',
  'ATTRIBUTE_CONTRADICTION',
]);

/** The store's own current confirmation of THIS model. */
export const SELLER_CONFIRM_KINDS: ReadonlySet<EvidenceKind> = new Set([
  'SELLER_CONFIRM',
  'SELLER_RECONFIRM',
]);

// ------------------------------------------------------------ identifiers

export type GlobalIdentifierType = 'GTIN' | 'EAN' | 'UPC' | 'ISBN';

export type IdentifierClass =
  /** A real cross-store trade item number - may identify a variant. */
  | { kind: 'GLOBAL'; gtin13or14: string; lookup: string[] }
  /** Wrong length / characters / check digit: a typo or a misread. */
  | { kind: 'INVALID' }
  /** GS1 restricted circulation (in-store, variable weight, coupons) or
   *  the platform's own codes: valid only inside one store - NEVER a
   *  cross-store identifier. */
  | { kind: 'STORE_CODE' };

const LENGTHS: Record<GlobalIdentifierType, number[]> = {
  GTIN: [8, 12, 13, 14],
  EAN: [8, 13],
  UPC: [12],
  ISBN: [10, 13],
};

function isbn10Valid(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const c = d[i];
    const v = c === 'X' || c === 'x' ? 10 : c.charCodeAt(0) - 48;
    if (v < 0 || v > 10 || (v === 10 && i !== 9)) return false;
    sum += v * (10 - i);
  }
  return sum % 11 === 0;
}

function gs1Valid(d: string): boolean {
  return gs1CheckDigit(d.slice(0, -1)) === d.charCodeAt(d.length - 1) - 48;
}

/** GS1 restricted-circulation prefixes, read on the 13-digit form:
 * 02x / 04x (in-store), 05x (coupons), 2xx (variable measure / in-store -
 * the platform's own generated codes start with 29). GTIN-8 starting with
 * 0 or 2 is restricted as well. */
function restricted(d: string): boolean {
  if (d.length === 8) return d[0] === '0' || d[0] === '2';
  const thirteen = d.length === 14 ? d.slice(1) : d.length === 12 ? `0${d}` : d;
  return (
    thirteen[0] === '2' ||
    thirteen.startsWith('02') ||
    thirteen.startsWith('04') ||
    thirteen.startsWith('05')
  );
}

/**
 * Classifies a GTIN / EAN / UPC / ISBN as the store typed it. Spaces and
 * hyphens are ignored. `lookup` are the spellings a canonical variant's
 * gtin may be stored under (UPC-A and its EAN-13 form are the same item).
 */
export function classifyGlobalIdentifier(
  type: GlobalIdentifierType,
  raw: string,
): IdentifierClass {
  const value = raw.replace(/[\s-]/g, '');
  if (type === 'ISBN' && value.length === 10) {
    if (!/^\d{9}[\dXx]$/.test(value) || !isbn10Valid(value)) {
      return { kind: 'INVALID' };
    }
    const body = `978${value.slice(0, 9)}`;
    const isbn13 = `${body}${gs1CheckDigit(body)}`;
    return { kind: 'GLOBAL', gtin13or14: isbn13, lookup: [value, isbn13] };
  }
  if (!/^\d+$/.test(value) || !LENGTHS[type].includes(value.length)) {
    return { kind: 'INVALID' };
  }
  if (!gs1Valid(value)) return { kind: 'INVALID' };
  if (type === 'ISBN' && !/^97[89]/.test(value)) return { kind: 'INVALID' };
  if (restricted(value)) return { kind: 'STORE_CODE' };
  const lookup = new Set([value]);
  if (value.length === 12) lookup.add(`0${value}`);
  if (value.length === 13 && value.startsWith('0')) lookup.add(value.slice(1));
  if (value.length === 14 && value.startsWith('0')) {
    lookup.add(value.slice(1));
    if (value.startsWith('00')) lookup.add(value.slice(2));
  }
  const gtin13or14 = value.length === 12 ? `0${value}` : value;
  return { kind: 'GLOBAL', gtin13or14, lookup: [...lookup] };
}

/** The "No brand" sentinel is the ABSENCE of a brand - never a brand
 * that could match or contradict another one. */
export function realBrandId(brandId: string | null | undefined): string | null {
  return brandId && brandId !== NO_BRAND_SENTINEL_ID ? brandId : null;
}

/** MPNs are compared case- and separator-insensitively, inside a brand. */
export function normalizeMpn(raw: string): string {
  return raw.replace(/[\s\-_./]/g, '').toUpperCase();
}

// ---------------------------------------------------------- derivation

export interface DerivedFact {
  kind: EvidenceKind;
  polarity: EvidencePolarity;
  strength: EvidenceStrength;
  scope: EvidenceScope;
  offerVariantId: string | null;
  canonicalVariantId: string | null;
  /** Never another store's private code - only what the decision needs. */
  payload: Record<string, string | number | boolean | null>;
}

/** Same fact = same key (rows are compared by it, never by id). */
export function factKey(f: {
  kind: string;
  polarity: string;
  scope: string;
  offerVariantId: string | null;
  canonicalVariantId: string | null;
  payload: unknown;
}): string {
  const p = (f.payload ?? {}) as Record<string, unknown>;
  const stable = Object.keys(p)
    .sort()
    .map((k) => `${k}=${String(p[k])}`)
    .join(',');
  return [
    f.kind,
    f.polarity,
    f.scope,
    f.offerVariantId ?? '-',
    f.canonicalVariantId ?? '-',
    stable,
  ].join('|');
}

export interface GateOfferInput {
  brandId: string | null;
  productTypeCode: string | null;
  audiences: string[];
  variants: {
    id: string;
    identifierType: string | null;
    identifierValue: string | null;
  }[];
}

export interface GateProductInput {
  id: string;
  /** null = no real brand (unset or the "No brand" sentinel) */
  brandId: string | null;
  variants: { id: string; gtin: string | null; mpn: string | null }[];
  /** Types and audiences of the OTHER offers trusted on this model. */
  profile: { productTypeCodes: string[]; audiences: string[] };
}

export interface GateLookups {
  /** canonical variant holding each GLOBAL gtin spelling (any product). */
  gtinOwner: Map<
    string,
    { canonicalVariantId: string; canonicalProductId: string }
  >;
  /** normalised MPN -> products of the OFFER's brand that carry it. */
  mpnProductsOfBrand: Map<string, string[]>;
}

/**
 * The data-derived facts about "this offer is this model". Pure: the
 * caller loads the rows (GateOfferInput / GateProductInput / lookups).
 */
export function deriveFacts(
  offer: GateOfferInput,
  product: GateProductInput,
  lookups: GateLookups,
): DerivedFact[] {
  const facts: DerivedFact[] = [];
  const push = (f: DerivedFact) => {
    if (!facts.some((x) => factKey(x) === factKey(f))) facts.push(f);
  };

  for (const v of offer.variants) {
    if (!v.identifierType || !v.identifierValue) continue;
    if (v.identifierType === 'MPN') {
      const mpn = normalizeMpn(v.identifierValue);
      if (!mpn) continue;
      const inTarget = product.variants.filter(
        (cv) => cv.mpn !== null && normalizeMpn(cv.mpn) === mpn,
      );
      if (!offer.brandId) {
        // An MPN means nothing across brands: weak support at most.
        if (inTarget.length > 0) {
          push({
            kind: 'MPN_WITHOUT_BRAND',
            polarity: 'SUPPORTS',
            strength: 'WEAK',
            scope: 'PRODUCT',
            offerVariantId: v.id,
            canonicalVariantId: null,
            payload: {},
          });
        }
        continue;
      }
      // another (or no) brand on the model: the brand fact below decides
      if (offer.brandId !== product.brandId) continue;
      if (inTarget.length === 1) {
        push({
          kind: 'BRAND_MPN_VARIANT',
          polarity: 'SUPPORTS',
          strength: 'STRONG',
          scope: 'VARIANT',
          offerVariantId: v.id,
          canonicalVariantId: inTarget[0].id,
          payload: {},
        });
      } else if (inTarget.length > 1) {
        push({
          kind: 'BRAND_MPN_MODEL',
          polarity: 'SUPPORTS',
          strength: 'MEDIUM',
          scope: 'PRODUCT',
          offerVariantId: v.id,
          canonicalVariantId: null,
          payload: {},
        });
      } else {
        const elsewhere = (lookups.mpnProductsOfBrand.get(mpn) ?? []).filter(
          (id) => id !== product.id,
        );
        if (elsewhere.length > 0) {
          // The same brand's MPN belongs to ANOTHER model of the brand.
          push({
            kind: 'ATTRIBUTE_CONTRADICTION',
            polarity: 'OPPOSES',
            strength: 'MEDIUM',
            scope: 'PRODUCT',
            offerVariantId: v.id,
            canonicalVariantId: null,
            payload: { field: 'mpn' },
          });
        }
      }
      continue;
    }

    const cls = classifyGlobalIdentifier(
      v.identifierType as GlobalIdentifierType,
      v.identifierValue,
    );
    if (cls.kind === 'INVALID') {
      push({
        kind: 'GTIN_CHECKSUM_INVALID',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'NONE',
        offerVariantId: v.id,
        canonicalVariantId: null,
        payload: {},
      });
      continue;
    }
    if (cls.kind === 'STORE_CODE') {
      // the code itself is the store's own - never copied into evidence
      push({
        kind: 'STORE_CODE',
        polarity: 'NEUTRAL',
        strength: 'NEUTRAL',
        scope: 'NONE',
        offerVariantId: v.id,
        canonicalVariantId: null,
        payload: {},
      });
      continue;
    }
    const owner = cls.lookup
      .map((g) => lookups.gtinOwner.get(g))
      .find((o) => o !== undefined);
    if (!owner) continue;
    if (owner.canonicalProductId === product.id) {
      push({
        kind: 'GTIN_VALID_MATCH',
        polarity: 'SUPPORTS',
        strength: 'STRONG',
        scope: 'VARIANT',
        offerVariantId: v.id,
        canonicalVariantId: owner.canonicalVariantId,
        payload: {},
      });
    } else {
      push({
        kind: 'GTIN_CONFLICT',
        polarity: 'OPPOSES',
        strength: 'STRONG',
        scope: 'PRODUCT',
        offerVariantId: v.id,
        canonicalVariantId: null,
        payload: { other_canonical_product_id: owner.canonicalProductId },
      });
    }
  }

  if (offer.brandId && product.brandId && offer.brandId !== product.brandId) {
    push({
      kind: 'ATTRIBUTE_CONTRADICTION',
      polarity: 'OPPOSES',
      strength: 'STRONG',
      scope: 'PRODUCT',
      offerVariantId: null,
      canonicalVariantId: null,
      payload: { field: 'brand' },
    });
  }
  if (
    offer.productTypeCode &&
    product.profile.productTypeCodes.length > 0 &&
    !product.profile.productTypeCodes.includes(offer.productTypeCode)
  ) {
    push({
      kind: 'ATTRIBUTE_CONTRADICTION',
      polarity: 'OPPOSES',
      strength: 'MEDIUM',
      scope: 'PRODUCT',
      offerVariantId: null,
      canonicalVariantId: null,
      payload: { field: 'product_type' },
    });
  }
  if (
    offer.audiences.length > 0 &&
    product.profile.audiences.length > 0 &&
    !offer.audiences.some((a) => product.profile.audiences.includes(a))
  ) {
    push({
      kind: 'ATTRIBUTE_CONTRADICTION',
      polarity: 'OPPOSES',
      strength: 'MEDIUM',
      scope: 'PRODUCT',
      offerVariantId: null,
      canonicalVariantId: null,
      payload: { field: 'audience' },
    });
  }
  return facts;
}

// ------------------------------------------------------------ decision

export interface InForceEvidence {
  id: string;
  kind: EvidenceKind;
  polarity: EvidencePolarity;
  strength: EvidenceStrength;
  scope: EvidenceScope;
  offerVariantId: string | null;
  canonicalVariantId: string | null;
}

export type MissingReason =
  | 'STRONG_EVIDENCE'
  | 'OPPOSING_EVIDENCE'
  | 'CURRENT_SELLER_CONFIRMATION'
  | 'ADMIN_DECISION';

export interface GateDecision {
  /** null = not enough: the link waits for the admin. */
  trust: 'CORROBORATED' | 'VERIFIED' | null;
  missing: MissingReason[];
  opposing: InForceEvidence[];
}

/** Store path: CORROBORATED needs current confirmation + strong + no opposing. */
export function decideForSeller(evidence: InForceEvidence[]): GateDecision {
  const opposing = evidence.filter((e) => e.polarity === 'OPPOSES');
  const strong = evidence.some(
    (e) =>
      e.polarity === 'SUPPORTS' &&
      e.strength === 'STRONG' &&
      DERIVED_KINDS.has(e.kind),
  );
  const confirmed = evidence.some(
    (e) => SELLER_CONFIRM_KINDS.has(e.kind) && e.polarity === 'SUPPORTS',
  );
  const missing: MissingReason[] = [];
  if (!confirmed) missing.push('CURRENT_SELLER_CONFIRMATION');
  if (!strong) missing.push('STRONG_EVIDENCE');
  if (opposing.length > 0) missing.push('OPPOSING_EVIDENCE');
  return {
    trust: missing.length === 0 ? 'CORROBORATED' : null,
    missing,
    opposing,
  };
}

/** Admin path: VERIFIED needs the admin's inspection + no opposing. */
export function decideForAdmin(evidence: InForceEvidence[]): GateDecision {
  const opposing = evidence.filter((e) => e.polarity === 'OPPOSES');
  const inspected = evidence.some(
    (e) =>
      e.kind === 'ADMIN_INSPECTION' &&
      e.polarity === 'SUPPORTS' &&
      e.strength === 'STRONG' &&
      e.scope !== 'NONE',
  );
  const missing: MissingReason[] = [];
  if (!inspected) missing.push('ADMIN_DECISION');
  if (opposing.length > 0) missing.push('OPPOSING_EVIDENCE');
  return { trust: missing.length === 0 ? 'VERIFIED' : null, missing, opposing };
}

/** May this exact variant link stand? (strong evidence for THAT pair) */
export function variantLinkSupported(
  evidence: InForceEvidence[],
  offerVariantId: string,
  canonicalVariantId: string,
): boolean {
  return evidence.some(
    (e) =>
      e.polarity === 'SUPPORTS' &&
      e.strength === 'STRONG' &&
      e.scope === 'VARIANT' &&
      e.offerVariantId === offerVariantId &&
      e.canonicalVariantId === canonicalVariantId,
  );
}

/** Does the evidence in force still carry this trust level? */
export function trustHolds(
  evidence: InForceEvidence[],
  trust: 'CORROBORATED' | 'VERIFIED',
): GateDecision {
  return trust === 'VERIFIED'
    ? decideForAdmin(evidence)
    : decideForSeller(evidence);
}

/**
 * What a re-check of a LINKED offer must do, from the evidence in force
 * after the data-derived facts were refreshed:
 * - evidence against the link ends it (any trust, legacy included);
 * - a trusted link whose own condition no longer holds (CORROBORATED:
 *   current store confirmation + strong DATA evidence; VERIFIED: the
 *   admin's inspection) ends - trust never outlives its evidence;
 * - otherwise the model link stays, and only the exact links without
 *   strong evidence for their own pair end.
 * A legacy link (trust null) is left to D-1 unless evidence opposes it.
 */
export type ReassessPlan =
  | {
      endLink: true;
      reason: 'OPPOSING_EVIDENCE' | 'TRUST_NO_LONGER_HOLDS';
      missing: MissingReason[];
    }
  | { endLink: false; unlinkVariants: string[] };

export function reassessPlan(
  evidence: InForceEvidence[],
  trust: 'CORROBORATED' | 'VERIFIED' | null,
  variantLinks: { offerVariantId: string; canonicalVariantId: string }[],
): ReassessPlan {
  if (evidence.some((e) => e.polarity === 'OPPOSES')) {
    return {
      endLink: true,
      reason: 'OPPOSING_EVIDENCE',
      missing: ['OPPOSING_EVIDENCE'],
    };
  }
  if (trust === null) return { endLink: false, unlinkVariants: [] };
  const held = trustHolds(evidence, trust);
  if (!held.trust) {
    return {
      endLink: true,
      reason: 'TRUST_NO_LONGER_HOLDS',
      missing: held.missing,
    };
  }
  return {
    endLink: false,
    unlinkVariants: variantLinks
      .filter(
        (l) =>
          !variantLinkSupported(
            evidence,
            l.offerVariantId,
            l.canonicalVariantId,
          ),
      )
      .map((l) => l.offerVariantId),
  };
}

/** Rejection memory: what the evidence looked like at a decision. */
export function evidenceFingerprint(evidence: InForceEvidence[]): string {
  return evidence
    .filter((e) => DERIVED_KINDS.has(e.kind))
    .map((e) =>
      [
        e.kind,
        e.polarity,
        e.scope,
        e.offerVariantId ?? '-',
        e.canonicalVariantId ?? '-',
      ].join('|'),
    )
    .sort()
    .join(';');
}

export const TRUST_RANK = { CORROBORATED: 1, VERIFIED: 2 } as const;
