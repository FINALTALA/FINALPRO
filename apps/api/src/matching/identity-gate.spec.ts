import { gs1CheckDigit } from '../common/barcode.util';
import {
  classifyGlobalIdentifier,
  decideForAdmin,
  decideForSeller,
  deriveFacts,
  evidenceFingerprint,
  GateLookups,
  InForceEvidence,
  normalizeMpn,
  realBrandId,
  reassessPlan,
  variantLinkSupported,
} from './identity-gate';
import { NO_BRAND_SENTINEL_ID } from '../common/no-brand-sentinel';

const withCheck = (body: string) => `${body}${gs1CheckDigit(body)}`;
const GTIN13 = withCheck('590123412345'); // prefix 590: a real GS1 country prefix
const STORE13 = withCheck('290000000001'); // 2x: restricted circulation

describe('identity gate - identifiers', () => {
  it('accepts a GTIN-13 with the right check digit and refuses a wrong one', () => {
    expect(classifyGlobalIdentifier('GTIN', GTIN13).kind).toBe('GLOBAL');
    const wrong = `${GTIN13.slice(0, 12)}${(Number(GTIN13[12]) + 1) % 10}`;
    expect(classifyGlobalIdentifier('GTIN', wrong).kind).toBe('INVALID');
    expect(classifyGlobalIdentifier('EAN', 'ABC').kind).toBe('INVALID');
    expect(classifyGlobalIdentifier('UPC', GTIN13).kind).toBe('INVALID'); // length
  });

  it('treats GS1 restricted-circulation codes as store codes, never global', () => {
    expect(classifyGlobalIdentifier('EAN', STORE13).kind).toBe('STORE_CODE');
    expect(
      classifyGlobalIdentifier('EAN', withCheck('020000000001')).kind,
    ).toBe('STORE_CODE');
    expect(classifyGlobalIdentifier('EAN', withCheck('0400000')).kind).toBe(
      'STORE_CODE',
    ); // EAN-8 0x
    expect(classifyGlobalIdentifier('UPC', withCheck('40000000001')).kind).toBe(
      'STORE_CODE',
    ); // UPC 4
  });

  it('a UPC-A and its EAN-13 spelling look up the same item', () => {
    const upc = withCheck('03600029145');
    const c = classifyGlobalIdentifier('UPC', upc);
    expect(c.kind).toBe('GLOBAL');
    if (c.kind === 'GLOBAL')
      expect(c.lookup).toEqual(expect.arrayContaining([upc, `0${upc}`]));
  });

  it('validates ISBN-10 (mod 11) and ISBN-13 (978/979)', () => {
    expect(classifyGlobalIdentifier('ISBN', '0-306-40615-2').kind).toBe(
      'GLOBAL',
    );
    expect(classifyGlobalIdentifier('ISBN', '0306406153').kind).toBe('INVALID');
    expect(
      classifyGlobalIdentifier('ISBN', withCheck('978030640615')).kind,
    ).toBe('GLOBAL');
    expect(classifyGlobalIdentifier('ISBN', GTIN13).kind).toBe('INVALID');
  });

  it('the "No brand" sentinel is no brand - never a match, never a contradiction', () => {
    expect(realBrandId(NO_BRAND_SENTINEL_ID)).toBeNull();
    expect(realBrandId(null)).toBeNull();
    expect(realBrandId('B')).toBe('B');
  });

  it('normalises MPNs case- and separator-insensitively', () => {
    expect(normalizeMpn(' ab-12_c.d/3 ')).toBe('AB12CD3');
  });
});

describe('identity gate - derived facts', () => {
  const product = {
    id: 'P',
    brandId: 'B',
    variants: [
      { id: 'cv1', gtin: GTIN13, mpn: 'X-1' },
      { id: 'cv2', gtin: null, mpn: 'Y-2' },
      { id: 'cv3', gtin: null, mpn: 'Y-2' },
    ],
    profile: { productTypeCodes: ['T_SHIRT'], audiences: ['MEN'] },
  };
  const lookups = (extra: Partial<GateLookups> = {}): GateLookups => ({
    gtinOwner: new Map([
      [GTIN13, { canonicalVariantId: 'cv1', canonicalProductId: 'P' }],
    ]),
    mpnProductsOfBrand: new Map(),
    ...extra,
  });
  const offer = (
    variants: { id: string; identifierType: string; identifierValue: string }[],
    over = {},
  ) => ({
    brandId: 'B',
    productTypeCode: 'T_SHIRT',
    audiences: ['MEN'],
    variants,
    ...over,
  });

  it('a valid GTIN of the model is strong VARIANT evidence for that exact pair', () => {
    const facts = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'GTIN', identifierValue: GTIN13 }]),
      product,
      lookups(),
    );
    expect(facts).toEqual([
      expect.objectContaining({
        kind: 'GTIN_VALID_MATCH',
        strength: 'STRONG',
        scope: 'VARIANT',
        offerVariantId: 'ov1',
        canonicalVariantId: 'cv1',
      }),
    ]);
  });

  it('a GTIN of ANOTHER model opposes the link', () => {
    const facts = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'GTIN', identifierValue: GTIN13 }]),
      product,
      lookups({
        gtinOwner: new Map([
          [GTIN13, { canonicalVariantId: 'zz', canonicalProductId: 'OTHER' }],
        ]),
      }),
    );
    expect(facts).toEqual([
      expect.objectContaining({
        kind: 'GTIN_CONFLICT',
        polarity: 'OPPOSES',
        scope: 'PRODUCT',
      }),
    ]);
  });

  it('an invalid check digit and a store code are recorded as neutral - never support', () => {
    const facts = deriveFacts(
      offer([
        { id: 'ov1', identifierType: 'GTIN', identifierValue: '1234567890123' },
        { id: 'ov2', identifierType: 'EAN', identifierValue: STORE13 },
      ]),
      product,
      lookups(),
    );
    expect(facts.map((f) => [f.kind, f.polarity])).toEqual([
      ['GTIN_CHECKSUM_INVALID', 'NEUTRAL'],
      ['STORE_CODE', 'NEUTRAL'],
    ]);
    // the store's own code is never copied into evidence
    expect(JSON.stringify(facts)).not.toContain(STORE13);
  });

  it('MPN is brand-scoped: same brand + one variant = strong; several = model (medium); no brand = weak', () => {
    const one = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'MPN', identifierValue: 'x1' }]),
      product,
      lookups(),
    );
    expect(one).toEqual([
      expect.objectContaining({
        kind: 'BRAND_MPN_VARIANT',
        strength: 'STRONG',
        canonicalVariantId: 'cv1',
      }),
    ]);
    const many = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'MPN', identifierValue: 'Y2' }]),
      product,
      lookups(),
    );
    expect(many).toEqual([
      expect.objectContaining({
        kind: 'BRAND_MPN_MODEL',
        strength: 'MEDIUM',
        scope: 'PRODUCT',
      }),
    ]);
    const noBrand = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'MPN', identifierValue: 'X-1' }], {
        brandId: null,
      }),
      product,
      lookups(),
    );
    expect(noBrand).toEqual([
      expect.objectContaining({ kind: 'MPN_WITHOUT_BRAND', strength: 'WEAK' }),
    ]);
  });

  it("the same brand's MPN on another model opposes", () => {
    const facts = deriveFacts(
      offer([{ id: 'ov1', identifierType: 'MPN', identifierValue: 'Z-9' }]),
      product,
      lookups({ mpnProductsOfBrand: new Map([['Z9', ['OTHER']]]) }),
    );
    expect(facts).toEqual([
      expect.objectContaining({
        kind: 'ATTRIBUTE_CONTRADICTION',
        polarity: 'OPPOSES',
        payload: { field: 'mpn' },
      }),
    ]);
  });

  it('brand, type and audience contradictions oppose the link', () => {
    const facts = deriveFacts(
      offer([], {
        brandId: 'OTHER',
        productTypeCode: 'DRESS',
        audiences: ['WOMEN'],
      }),
      product,
      lookups(),
    );
    expect(facts.map((f) => f.payload.field)).toEqual([
      'brand',
      'product_type',
      'audience',
    ]);
    // a model without a real brand cannot contradict the offer's brand
    expect(
      deriveFacts(
        offer([], { brandId: 'OTHER' }),
        { ...product, brandId: null },
        lookups(),
      ),
    ).toEqual([]);
    expect(facts.every((f) => f.polarity === 'OPPOSES')).toBe(true);
    // no profile yet (first trusted offer): type/audience cannot contradict
    expect(
      deriveFacts(
        offer([], { productTypeCode: 'DRESS' }),
        { ...product, profile: { productTypeCodes: [], audiences: [] } },
        lookups(),
      ),
    ).toEqual([]);
  });
});

describe('identity gate - decisions', () => {
  const e = (over: Partial<InForceEvidence>): InForceEvidence => ({
    id: Math.random().toString(36),
    kind: 'GTIN_VALID_MATCH',
    polarity: 'SUPPORTS',
    strength: 'STRONG',
    scope: 'VARIANT',
    offerVariantId: 'ov1',
    canonicalVariantId: 'cv1',
    ...over,
  });
  const confirm = e({
    kind: 'SELLER_CONFIRM',
    strength: 'MEDIUM',
    scope: 'PRODUCT',
    offerVariantId: null,
    canonicalVariantId: null,
  });

  it('store: current confirmation + strong + nothing against = CORROBORATED', () => {
    expect(decideForSeller([confirm, e({})])).toMatchObject({
      trust: 'CORROBORATED',
      missing: [],
    });
  });

  it('store: weak evidence, no confirmation or anything against = waits for the admin', () => {
    expect(decideForSeller([confirm]).missing).toEqual(['STRONG_EVIDENCE']);
    expect(decideForSeller([e({})]).missing).toEqual([
      'CURRENT_SELLER_CONFIRMATION',
    ]);
    expect(
      decideForSeller([
        confirm,
        e({ kind: 'MPN_WITHOUT_BRAND', strength: 'WEAK' }),
      ]).trust,
    ).toBeNull();
    const against = decideForSeller([
      confirm,
      e({}),
      e({ kind: 'GTIN_CONFLICT', polarity: 'OPPOSES', scope: 'PRODUCT' }),
    ]);
    expect(against).toMatchObject({
      trust: null,
      missing: ['OPPOSING_EVIDENCE'],
    });
    // a legacy confirmation is not a CURRENT one
    expect(
      decideForSeller([
        e({}),
        e({
          kind: 'SELLER_CONFIRM_LEGACY',
          strength: 'WEAK',
          scope: 'PRODUCT',
        }),
      ]).trust,
    ).toBeNull();
    // an admin inspection is not strong DATA evidence for the store path
    expect(
      decideForSeller([
        confirm,
        e({ kind: 'ADMIN_INSPECTION', scope: 'PRODUCT' }),
      ]).trust,
    ).toBeNull();
  });

  it('admin: inspection + nothing against = VERIFIED; anything against blocks the admin too', () => {
    const insp = e({
      kind: 'ADMIN_INSPECTION',
      scope: 'PRODUCT',
      offerVariantId: null,
      canonicalVariantId: null,
    });
    expect(decideForAdmin([insp]).trust).toBe('VERIFIED');
    expect(decideForAdmin([]).missing).toEqual(['ADMIN_DECISION']);
    expect(
      decideForAdmin([
        insp,
        e({
          kind: 'ATTRIBUTE_CONTRADICTION',
          polarity: 'OPPOSES',
          scope: 'PRODUCT',
        }),
      ]).trust,
    ).toBeNull();
  });

  it('an exact link needs strong evidence for THAT pair', () => {
    const ev = [e({})];
    expect(variantLinkSupported(ev, 'ov1', 'cv1')).toBe(true);
    expect(variantLinkSupported(ev, 'ov1', 'cv2')).toBe(false);
    expect(variantLinkSupported([e({ scope: 'PRODUCT' })], 'ov1', 'cv1')).toBe(
      false,
    );
  });

  describe('re-check of a linked offer (reassessPlan)', () => {
    const link = { offerVariantId: 'ov1', canonicalVariantId: 'cv1' };
    const insp = e({
      kind: 'ADMIN_INSPECTION',
      scope: 'PRODUCT',
      offerVariantId: null,
      canonicalVariantId: null,
    });

    it('CORROBORATED whose only strong data evidence is gone: the link ends (trust does not outlive its evidence)', () => {
      expect(reassessPlan([confirm], 'CORROBORATED', [link])).toEqual({
        endLink: true,
        reason: 'TRUST_NO_LONGER_HOLDS',
        missing: ['STRONG_EVIDENCE'],
      });
    });

    it('one support gone, an independent strong one left: the model link stays; the exact link without its own evidence ends', () => {
      // ov2's GTIN still matches cv2: strong for the model; ov1 lost its own
      const left = e({ offerVariantId: 'ov2', canonicalVariantId: 'cv2' });
      expect(
        reassessPlan([confirm, left], 'CORROBORATED', [
          link,
          { offerVariantId: 'ov2', canonicalVariantId: 'cv2' },
        ]),
      ).toEqual({
        endLink: false,
        unlinkVariants: ['ov1'],
      });
      expect(
        reassessPlan([confirm, left, e({})], 'CORROBORATED', [link]),
      ).toEqual({ endLink: false, unlinkVariants: [] });
    });

    it('VERIFIED stands on the inspection: a data identifier gone does not end it; the inspection gone does', () => {
      expect(reassessPlan([insp], 'VERIFIED', [])).toEqual({
        endLink: false,
        unlinkVariants: [],
      });
      expect(reassessPlan([], 'VERIFIED', [])).toMatchObject({
        endLink: true,
        reason: 'TRUST_NO_LONGER_HOLDS',
        missing: ['ADMIN_DECISION'],
      });
    });

    it('evidence against ends any link, a legacy one too; a legacy link is otherwise left to D-1', () => {
      const against = e({
        kind: 'GTIN_CONFLICT',
        polarity: 'OPPOSES',
        scope: 'PRODUCT',
      });
      expect(reassessPlan([insp, against], 'VERIFIED', [])).toMatchObject({
        endLink: true,
        reason: 'OPPOSING_EVIDENCE',
      });
      expect(reassessPlan([against], null, [])).toMatchObject({
        endLink: true,
        reason: 'OPPOSING_EVIDENCE',
      });
      expect(reassessPlan([], null, [link])).toEqual({
        endLink: false,
        unlinkVariants: [],
      });
    });
  });

  it('the fingerprint covers data facts only (a new confirmation is not new evidence)', () => {
    const a = evidenceFingerprint([e({ id: 'x' }), confirm]);
    const b = evidenceFingerprint([e({ id: 'y' })]);
    expect(a).toBe(b);
    expect(evidenceFingerprint([e({ canonicalVariantId: 'cv2' })])).not.toBe(b);
  });
});
