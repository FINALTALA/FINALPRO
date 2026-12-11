import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PLATFORM_ROLES_KEY } from '../auth/platform-role.decorator';
import { PlatformRoleGuard } from '../auth/platform-role.guard';
import { SessionAuthGuard } from '../auth/session-auth.guard';
import { sessionHash, WORKSPACE_HEADER } from '../auth/workspace-session';
import {
  colorPrimaryPhoto,
  offerReasons,
  TryOnOfferFacts,
} from './try-on-eligibility';
import {
  AdminTryOnController,
  ShopperTryOnController,
} from './try-on.controller';
import { TryOnApprovalsService } from './try-on-approvals.service';

/**
 * «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1: per-colour try-on
 * decisions by a PLATFORM_ADMIN, for colours of products in the PUBLISHED
 * trend.look only. The data layer is an in-memory store (offers, colours,
 * media, holds, stores, the TRENDING page, approvals); the subscription
 * rule is the fake FulfilmentEligibilityService, the flag the fake
 * FeatureFlagsService.
 */

type Media = {
  id: string;
  url: string;
  kind: string;
  mediaType: string;
  sortOrder: number;
};
type Color = { id: string; nameAr: string; media: Media[] };
type Offer = {
  id: string;
  vendorId: string;
  titleAr: string;
  status: string;
  held: boolean;
  categoryTemplate: string | null;
  categories: string[];
  audiences: string[];
  colors: Color[];
};
type Approval = {
  id: string;
  vendorId: string;
  vendorOfferId: string;
  offerColorId: string;
  garmentImageUrl: string;
  status: string;
  startedById: string;
  startedAt: Date;
  decidedById: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  revokedById: string | null;
  revokedAt: Date | null;
  revokeNote: string | null;
};

const ADMIN = 'admin-1';
const photo = (id: string, kind = 'PRIMARY', mediaType = 'IMAGE'): Media => ({
  id,
  url: `http://api.test/uploads/${id}.jpg`,
  kind,
  mediaType,
  sortOrder: kind === 'PRIMARY' ? 0 : 1,
});
const color = (id: string, media: Media[]): Color => ({
  id,
  nameAr: `لون ${id}`,
  media,
});
const lookDoc = (ids: (string | null)[], enabled = true) => ({
  schemaVersion: 1,
  sections: [
    {
      id: 'look',
      key: 'trend.look',
      enabled,
      fields: {
        heading: { ar: 'إطلالة الأسبوع', en: 'Look of the week' },
        subline: null,
      },
      items: ids.map((id, i) => ({
        id: `p${i}`,
        fields: { product: id ? { refType: 'product', refId: id } : null },
      })),
    },
  ],
});

function setup() {
  const stores: Record<
    string,
    { status: string; published: boolean; subscription: boolean }
  > = {
    'store-a': { status: 'ACTIVE', published: true, subscription: true },
    'store-b': { status: 'ACTIVE', published: true, subscription: true },
  };
  const base = { status: 'ACTIVE', held: false, audiences: ['WOMEN'] };
  const offers: Record<string, Offer> = {
    // a jacket: two colours, one without any photo
    jacket: {
      ...base,
      id: 'jacket',
      vendorId: 'store-a',
      titleAr: 'جاكيت',
      categoryTemplate: 'COATS_JACKETS',
      categories: ['JACKETS'],
      colors: [
        color('jk-black', [photo('jk-b-2', 'ADDITIONAL'), photo('jk-b-1')]),
        color('jk-red', []),
      ],
    },
    // a blouse
    blouse: {
      ...base,
      id: 'blouse',
      vendorId: 'store-b',
      titleAr: 'بلوزة',
      categoryTemplate: 'TOPS_SHIRTS',
      categories: ['TOPS'],
      colors: [color('bl-white', [photo('bl-w-1')])],
    },
    // a kids' top (the KIDS audience)
    kids: {
      ...base,
      id: 'kids',
      vendorId: 'store-a',
      titleAr: 'بلوزة أطفال',
      audiences: ['KIDS'],
      categoryTemplate: 'TOPS_SHIRTS',
      categories: ['TOPS'],
      colors: [color('kd-pink', [photo('kd-p-1')])],
    },
    // a dress (not an upper garment)
    dress: {
      ...base,
      id: 'dress',
      vendorId: 'store-a',
      titleAr: 'فستان',
      categoryTemplate: 'DRESSES',
      categories: ['DRESSES_WOMEN'],
      colors: [color('dr-blue', [photo('dr-b-1')])],
    },
    // a coat that is NOT in the look (only in the draft)
    coat: {
      ...base,
      id: 'coat',
      vendorId: 'store-b',
      titleAr: 'معطف',
      categoryTemplate: 'COATS_JACKETS',
      categories: ['COATS'],
      colors: [color('ct-grey', [photo('ct-g-1')])],
    },
  };
  const page = {
    draft: lookDoc(['coat']),
    publishedRevision: {
      number: 3,
      document: lookDoc([
        'jacket',
        'blouse',
        'jacket',
        'kids',
        'dress',
        null,
      ]) as unknown,
    },
  };
  const approvals: Approval[] = [];
  const memberships: { userId: string; vendorId: string }[] = [];
  const audit: Record<string, unknown>[] = [];
  let flag = false;
  let seq = 0;

  const offerRow = (o: Offer) => ({
    id: o.id,
    vendorId: o.vendorId,
    titleAr: o.titleAr,
    titleEn: '',
    status: o.status,
    categoryTemplate: o.categoryTemplate,
    vendor: {
      slug: o.vendorId,
      displayName: `متجر ${o.vendorId}`,
      legalName: 'legal',
      status: stores[o.vendorId].status,
      storefrontPublished: stores[o.vendorId].published,
    },
    platformHolds: o.held ? [{ id: 'h', action: 'HIDE' }] : [],
    audiences: o.audiences.map((audience) => ({ audience })),
    categories: o.categories.map((categoryCode) => ({ categoryCode })),
    colors: o.colors.map((c) => ({
      id: c.id,
      nameAr: c.nameAr,
      nameEn: null,
      hex: null,
      familyCode: 'BLACK',
      variants: [{ media: c.media }],
    })),
  });
  const matches = (a: Approval, w: Record<string, any>) =>
    Object.entries(w).every(([k, v]) => {
      const val = (a as any)[k];
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(val);
      if (v && typeof v === 'object' && 'notIn' in v)
        return !v.notIn.includes(val);
      return val === v;
    });

  const prisma: any = {
    contentPage: {
      findUnique: jest.fn(async () => ({
        publishedRevision: page.publishedRevision,
      })),
    },
    vendorOffer: {
      findUnique: jest.fn(async ({ where }: any) =>
        offers[where.id]
          ? { id: where.id, vendorId: offers[where.id].vendorId }
          : null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        where.id.in
          .filter((id: string) => offers[id])
          .map((id: string) => offerRow(offers[id])),
      ),
    },
    vendorUser: {
      findMany: jest.fn(async ({ where }: any) =>
        memberships.filter((m) => m.userId === where.userId),
      ),
      findFirst: jest.fn(
        async ({ where }: any) =>
          memberships.find(
            (m) => m.userId === where.userId && m.vendorId === where.vendorId,
          ) ?? null,
      ),
    },
    tryOnApproval: {
      findMany: jest.fn(async ({ where }: any) =>
        approvals.filter((a) => matches(a, where)).map((a) => ({ ...a })),
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const a = approvals.find((x) => matches(x, where));
        return a ? { ...a } : null;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => ({
        ...approvals.find((a) => a.id === where.id)!,
      })),
      create: jest.fn(async ({ data }: any) => {
        const live = approvals.find(
          (a) =>
            a.offerColorId === data.offerColorId &&
            ['PENDING', 'APPROVED'].includes(a.status),
        );
        if (live) throw new Error('unique index');
        const row: Approval = {
          id: `ap-${++seq}`,
          status: 'PENDING',
          startedAt: new Date(2026, 11, seq),
          decidedById: null,
          decidedAt: null,
          decisionNote: null,
          revokedById: null,
          revokedAt: null,
          revokeNote: null,
          ...data,
        };
        approvals.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const a = approvals.find((x) => x.id === where.id)!;
        Object.assign(a, data);
        return { ...a };
      }),
    },
    $queryRaw: jest.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('?').includes('try_on_approvals')) {
          return approvals
            .filter((a) => a.id === values[0])
            .map((a) => ({ id: a.id }));
        }
        return [];
      },
    ),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const fulfilment = {
    purchasableVendorIds: jest.fn(
      async (ids: string[]) =>
        new Set(
          ids.filter(
            (id) =>
              stores[id].status === 'ACTIVE' &&
              stores[id].published &&
              stores[id].subscription,
          ),
        ),
    ),
  };
  const flags = { isEnabled: jest.fn(async () => flag) };
  const auditLog = {
    record: jest.fn(
      async (row: Record<string, unknown>) => void audit.push(row),
    ),
  };
  const service = new TryOnApprovalsService(
    prisma,
    auditLog as any,
    fulfilment as any,
    flags as any,
  );
  return {
    service,
    offers,
    stores,
    page,
    approvals,
    memberships,
    audit,
    setFlag: (v: boolean) => (flag = v),
  };
}

const url = (id: string) => `http://api.test/uploads/${id}.jpg`;
async function expectError(
  p: Promise<unknown>,
  type: any,
  code: string,
  reasons?: string[],
) {
  try {
    await p;
  } catch (e: any) {
    expect(e).toBeInstanceOf(type);
    const body = e.getResponse();
    expect(body.code).toBe(code);
    if (reasons)
      expect(body.details.map((d: any) => d.reason)).toEqual(reasons);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe('try-on eligibility rules', () => {
  const f = (o: Partial<TryOnOfferFacts>): TryOnOfferFacts => ({
    inLook: true,
    status: 'ACTIVE',
    held: false,
    storeActive: true,
    storePublished: true,
    subscriptionActive: true,
    categoryTemplate: 'TOPS_SHIRTS',
    categoryCodes: ['TOPS'],
    audiences: ['WOMEN'],
    ...o,
  });

  it("a blouse/top and a jacket/coat are eligible; men's tops too", () => {
    expect(offerReasons(f({}))).toEqual([]);
    expect(
      offerReasons(
        f({ categoryTemplate: 'COATS_JACKETS', categoryCodes: ['JACKETS'] }),
      ),
    ).toEqual([]);
    expect(
      offerReasons(
        f({
          categoryTemplate: 'COATS_JACKETS',
          categoryCodes: ['COATS', 'JACKETS'],
        }),
      ),
    ).toEqual([]);
    expect(
      offerReasons(f({ audiences: ['MEN'], categoryCodes: ['BLOUSES_MEN'] })),
    ).toEqual([]);
  });

  it('other garments are not: dress, T-shirt, shirt, a top mixed with another category, no category', () => {
    for (const facts of [
      f({ categoryTemplate: 'DRESSES', categoryCodes: ['DRESSES_WOMEN'] }),
      f({ categoryCodes: ['TSHIRTS'] }),
      f({ categoryCodes: ['SHIRTS'] }),
      f({ categoryCodes: ['TOPS', 'TWO_PIECE_SETS'] }),
      f({ categoryCodes: [] }),
      f({ categoryTemplate: null }),
      f({ categoryTemplate: 'DRESSES', categoryCodes: ['TOPS'] }),
    ]) {
      expect(offerReasons(facts)).toEqual(['CATEGORY_NOT_SUPPORTED']);
    }
  });

  it("a kids' product never is (the KIDS audience or the kids template)", () => {
    expect(offerReasons(f({ audiences: ['WOMEN', 'KIDS'] }))).toEqual([
      'KIDS_PRODUCT',
    ]);
    expect(offerReasons(f({ categoryTemplate: 'KIDS_CLOTHING' }))).toEqual([
      'KIDS_PRODUCT',
      'CATEGORY_NOT_SUPPORTED',
    ]);
  });

  it('not public, not in the look: each reason named', () => {
    expect(offerReasons(f({ inLook: false }))).toEqual(['NOT_IN_LOOK']);
    expect(offerReasons(f({ status: 'INACTIVE' }))).toEqual([
      'OFFER_NOT_ACTIVE',
    ]);
    expect(offerReasons(f({ held: true }))).toEqual(['OFFER_HELD']);
    expect(offerReasons(f({ storePublished: false }))).toEqual([
      'STORE_NOT_PUBLIC',
    ]);
    expect(offerReasons(f({ storeActive: false }))).toEqual([
      'STORE_NOT_PUBLIC',
    ]);
    expect(offerReasons(f({ subscriptionActive: false }))).toEqual([
      'SUBSCRIPTION_INACTIVE',
    ]);
  });

  it("a colour's photo is its first version's PRIMARY image - never an additional image or a video", () => {
    expect(
      colorPrimaryPhoto([{ media: [photo('a', 'ADDITIONAL'), photo('b')] }]),
    ).toBe(url('b'));
    expect(colorPrimaryPhoto([{ media: [] }, { media: [photo('c')] }])).toBe(
      url('c'),
    );
    expect(
      colorPrimaryPhoto([{ media: [photo('a', 'ADDITIONAL')] }]),
    ).toBeNull();
    expect(
      colorPrimaryPhoto([{ media: [photo('v', 'PRIMARY', 'VIDEO')] }]),
    ).toBeNull();
    expect(colorPrimaryPhoto([])).toBeNull();
  });
});

describe('TryOnApprovalsService - the admin list', () => {
  it('lists the PUBLISHED look only (never the draft), in order, once each, with the reasons', async () => {
    const { service } = setup();
    const o = await service.overview(ADMIN);
    expect(o.look).toEqual({
      published: true,
      section_enabled: true,
      revision: 3,
      count: 4,
    });
    expect(o.feature_enabled).toBe(false);
    expect(o.candidates.map((c) => c.offer_id)).toEqual([
      'jacket',
      'blouse',
      'kids',
      'dress',
    ]);
    const by = Object.fromEntries(o.candidates.map((c) => [c.offer_id, c]));
    expect(by.jacket.eligible).toBe(true);
    expect(
      by.jacket.colors.map((c) => [
        c.color_id,
        c.eligible,
        c.reasons,
        c.primary_image_url,
      ]),
    ).toEqual([
      ['jk-black', true, [], url('jk-b-1')],
      ['jk-red', false, ['NO_PRIMARY_PHOTO'], null],
    ]);
    expect(by.blouse.colors[0].eligible).toBe(true);
    expect(by.kids.reasons).toEqual(['KIDS_PRODUCT']);
    expect(by.kids.colors[0].eligible).toBe(false);
    expect(by.dress.reasons).toEqual(['CATEGORY_NOT_SUPPORTED']);
    // nothing internal: no SKU or barcode anywhere in the answer
    expect(JSON.stringify(o)).not.toMatch(/sku|barcode/i);
  });

  it('no published TRENDING, or the look switched off: no candidate', async () => {
    const s = setup();
    s.page.publishedRevision.document = lookDoc(['jacket'], false);
    expect((await s.service.overview(ADMIN)).candidates).toEqual([]);
    (s.page as any).publishedRevision = null;
    const o = await s.service.overview(ADMIN);
    expect(o.look.published).toBe(false);
    expect(o.candidates).toEqual([]);
  });
});

describe('TryOnApprovalsService - decisions', () => {
  const start = (
    s: ReturnType<typeof setup>,
    offer_id: string,
    color_id: string,
    image: string,
  ) =>
    s.service.start(ADMIN, 'corr', {
      offer_id,
      color_id,
      image_url: url(image),
    });

  it('a jacket colour and a blouse colour can be put up and approved; the audit has no image or person data', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    expect(a.status).toBe('PENDING');
    expect(s.approvals[0]).toMatchObject({
      garmentImageUrl: url('jk-b-1'),
      vendorId: 'store-a',
      startedById: ADMIN,
    });
    const ok = await s.service.approve(ADMIN, 'corr', a.id);
    expect(ok).toMatchObject({
      status: 'APPROVED',
      valid: true,
      decided_by_id: ADMIN,
    });
    const b = await start(s, 'blouse', 'bl-white', 'bl-w-1');
    await s.service.approve(ADMIN, 'corr', b.id);
    expect(s.audit.map((r) => r.action)).toEqual([
      'try_on.review_started',
      'try_on.approved',
      'try_on.review_started',
      'try_on.approved',
    ]);
    for (const r of s.audit) {
      expect(r).toMatchObject({ actorId: ADMIN, entityType: 'TryOnApproval' });
      expect(JSON.stringify(r)).not.toMatch(/uploads|http|phone|email/);
    }
  });

  it("refuses a product outside the published look (draft only), a colour with no photo, a kids' product, a dress", async () => {
    const s = setup();
    await expectError(
      start(s, 'coat', 'ct-grey', 'ct-g-1'),
      ConflictException,
      'TRY_ON_NOT_ELIGIBLE',
      ['NOT_IN_LOOK'],
    );
    await expectError(
      s.service.start(ADMIN, 'c', {
        offer_id: 'jacket',
        color_id: 'jk-red',
        image_url: 'x',
      }),
      ConflictException,
      'TRY_ON_NOT_ELIGIBLE',
      ['NO_PRIMARY_PHOTO'],
    );
    await expectError(
      start(s, 'kids', 'kd-pink', 'kd-p-1'),
      ConflictException,
      'TRY_ON_NOT_ELIGIBLE',
      ['KIDS_PRODUCT'],
    );
    await expectError(
      start(s, 'dress', 'dr-blue', 'dr-b-1'),
      ConflictException,
      'TRY_ON_NOT_ELIGIBLE',
      ['CATEGORY_NOT_SUPPORTED'],
    );
    expect(s.approvals).toHaveLength(0);
    expect(s.audit).toHaveLength(0);
  });

  it("refuses a photo that is not the colour's current main photo, a colour of another product, an unknown product", async () => {
    const s = setup();
    await expectError(
      start(s, 'jacket', 'jk-black', 'jk-b-2'),
      ConflictException,
      'TRY_ON_PHOTO_CHANGED',
    );
    await expectError(
      start(s, 'jacket', 'bl-white', 'bl-w-1'),
      NotFoundException,
      'TRY_ON_COLOR_NOT_FOUND',
    );
    await expectError(
      start(s, 'nope', 'x', 'x'),
      NotFoundException,
      'OFFER_NOT_FOUND',
    );
  });

  it('one live review per colour', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    await expectError(
      start(s, 'jacket', 'jk-black', 'jk-b-1'),
      ConflictException,
      'TRY_ON_ALREADY_LIVE',
    );
    await s.service.approve(ADMIN, 'corr', a.id);
    await expectError(
      start(s, 'jacket', 'jk-black', 'jk-b-1'),
      ConflictException,
      'TRY_ON_ALREADY_LIVE',
    );
  });

  it('a hold, a stopped product, store or subscription, or leaving the look: the approval lapses at once, and returns when fixed', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    await s.service.approve(ADMIN, 'corr', a.id);
    const state = async () => (await s.service.overview(ADMIN)).approvals[0];
    const cases: [string, () => void, () => void][] = [
      [
        'OFFER_HELD',
        () => (s.offers.jacket.held = true),
        () => (s.offers.jacket.held = false),
      ],
      [
        'OFFER_NOT_ACTIVE',
        () => (s.offers.jacket.status = 'INACTIVE'),
        () => (s.offers.jacket.status = 'ACTIVE'),
      ],
      [
        'STORE_NOT_PUBLIC',
        () => (s.stores['store-a'].published = false),
        () => (s.stores['store-a'].published = true),
      ],
      [
        'SUBSCRIPTION_INACTIVE',
        () => (s.stores['store-a'].subscription = false),
        () => (s.stores['store-a'].subscription = true),
      ],
      [
        'NOT_IN_LOOK',
        () => (s.page.publishedRevision.document = lookDoc(['blouse'])),
        () => (s.page.publishedRevision.document = lookDoc(['jacket'])),
      ],
    ];
    for (const [reason, br, fix] of cases) {
      br();
      expect(await state()).toMatchObject({
        status: 'APPROVED',
        valid: false,
        lapse_reasons: [reason],
      });
      expect(await s.service.available('jacket', 'jk-black')).toBe(false);
      fix();
      expect(await state()).toMatchObject({ valid: true, lapse_reasons: [] });
    }
    // the row itself never changed
    expect(s.approvals[0].status).toBe('APPROVED');
  });

  it('a new main photo for the colour lapses the approval (PHOTO_CHANGED); losing it entirely too', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    await s.service.approve(ADMIN, 'corr', a.id);
    s.offers.jacket.colors[0].media = [photo('jk-b-new')];
    expect((await s.service.overview(ADMIN)).approvals[0]).toMatchObject({
      valid: false,
      lapse_reasons: ['PHOTO_CHANGED'],
    });
    s.offers.jacket.colors[0].media = [];
    expect((await s.service.overview(ADMIN)).approvals[0]).toMatchObject({
      valid: false,
      lapse_reasons: ['NO_PRIMARY_PHOTO'],
    });
  });

  it('a PENDING review that no longer holds cannot be approved, only rejected (note required)', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    s.offers.jacket.held = true;
    await expectError(
      s.service.approve(ADMIN, 'c', a.id),
      ConflictException,
      'TRY_ON_NOT_ELIGIBLE',
      ['OFFER_HELD'],
    );
    await expectError(
      s.service.reject(ADMIN, 'c', a.id, '  '),
      BadRequestException,
      'TRY_ON_NOTE_REQUIRED',
    );
    const r = await s.service.reject(
      ADMIN,
      'c',
      a.id,
      'الصورة غير مناسبة للتجربة',
    );
    expect(r).toMatchObject({
      status: 'REJECTED',
      decision_note: 'الصورة غير مناسبة للتجربة',
    });
    await expectError(
      s.service.approve(ADMIN, 'c', a.id),
      ConflictException,
      'TRY_ON_NOT_PENDING',
    );
    expect(
      (await s.service.overview(ADMIN)).history.map((h) => h.status),
    ).toEqual(['REJECTED']);
  });

  it('revoke: only an APPROVED one (valid or lapsed), with a note; then the colour can be reviewed again', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    await expectError(
      s.service.revoke(ADMIN, 'c', a.id, 'سبب كافٍ'),
      ConflictException,
      'TRY_ON_NOT_APPROVED',
    );
    await s.service.approve(ADMIN, 'c', a.id);
    s.offers.jacket.colors[0].media = [photo('jk-b-new')]; // lapsed
    await expectError(
      s.service.revoke(ADMIN, 'c', a.id, 'x'),
      BadRequestException,
      'TRY_ON_NOTE_REQUIRED',
    );
    const r = await s.service.revoke(ADMIN, 'c', a.id, 'تغيّرت صورة اللون');
    expect(r).toMatchObject({
      status: 'REVOKED',
      revoke_note: 'تغيّرت صورة اللون',
      revoked_by_id: ADMIN,
    });
    await expectError(
      s.service.revoke(ADMIN, 'c', a.id, 'مرة ثانية'),
      ConflictException,
      'TRY_ON_NOT_APPROVED',
    );
    const again = await start(s, 'jacket', 'jk-black', 'jk-b-new');
    expect(again.status).toBe('PENDING');
    expect(s.audit.map((x) => x.action)).toEqual([
      'try_on.review_started',
      'try_on.approved',
      'try_on.revoked',
      'try_on.review_started',
    ]);
    await expectError(
      s.service.approve(ADMIN, 'c', 'missing'),
      NotFoundException,
      'TRY_ON_APPROVAL_NOT_FOUND',
    );
  });

  it("an admin who belongs to the product's store cannot decide on it", async () => {
    const s = setup();
    s.memberships.push({ userId: ADMIN, vendorId: 'store-a' });
    await expectError(
      start(s, 'jacket', 'jk-black', 'jk-b-1'),
      ForbiddenException,
      'PLATFORM_VENDOR_CONFLICT_OF_INTEREST',
    );
    const b = await start(s, 'blouse', 'bl-white', 'bl-w-1');
    expect(b.status).toBe('PENDING');
    expect(
      (await s.service.overview(ADMIN)).candidates.find(
        (c) => c.offer_id === 'jacket',
      )!.self_conflict,
    ).toBe(true);
  });

  it('the shopper read: { available } false while the flag is off, true only for a valid approval', async () => {
    const s = setup();
    const a = await start(s, 'jacket', 'jk-black', 'jk-b-1');
    expect(await s.service.available('jacket', 'jk-black')).toBe(false); // pending
    await s.service.approve(ADMIN, 'c', a.id);
    expect(await s.service.available('jacket', 'jk-black')).toBe(false); // flag off
    s.setFlag(true);
    expect(await s.service.available('jacket', 'jk-black')).toBe(true);
    expect(await s.service.available('jacket', 'jk-red')).toBe(false);
    expect(await s.service.available('blouse', 'bl-white')).toBe(false);
    s.offers.jacket.held = true;
    expect(await s.service.available('jacket', 'jk-black')).toBe(false);
  });
});

describe('try-on routes - who may use them', () => {
  const routes = [
    'overview',
    'pending',
    'start',
    'approve',
    'reject',
    'revoke',
  ] as const;

  it('every admin route needs a session and the PLATFORM_ADMIN role', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AdminTryOnController)).toEqual([
      SessionAuthGuard,
      PlatformRoleGuard,
    ]);
    for (const r of routes) {
      expect(
        Reflect.getMetadata(
          PLATFORM_ROLES_KEY,
          AdminTryOnController.prototype[r],
        ),
      ).toEqual(['PLATFORM_ADMIN']);
    }
  });

  it('PlatformRoleGuard refuses a store owner / employee / shopper (no platform role) and a verification reviewer', async () => {
    for (const platformRole of [null, 'VERIFICATION_REVIEWER']) {
      const prisma = {
        user: { findUnique: jest.fn(async () => ({ platformRole })) },
      };
      const guard = new PlatformRoleGuard(
        new Reflector(),
        prisma as any,
        {} as any,
      );
      const ctx = {
        getHandler: () => AdminTryOnController.prototype.approve,
        getClass: () => AdminTryOnController,
        switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
      };
      await expect(guard.canActivate(ctx as any)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
  });

  // ----- the shopper read: signed-in shoppers only (SessionAuthGuard alone)

  /** A real SessionAuthGuard over fakes, run against the shopper route. */
  function shopperGuard(opts: {
    token?: string;
    workspace?: 'VENDOR' | 'PLATFORM';
  }) {
    const SHOPPER_ID = 'user-shopper';
    const token = opts.token;
    const wsToken = 'ws-token-1';
    const sessions = {
      get: jest.fn(async (t: string) =>
        t === 'good-token'
          ? {
              userId: SHOPPER_ID,
              phone: '+970560000001',
              phoneVerifiedAt: null,
              sessionVersion: 0,
            }
          : null,
      ),
    };
    const prisma = {
      user: {
        findUnique: jest.fn(async () => ({
          sessionVersion: 0,
          suspendedAt: null,
        })),
      },
    };
    const redis = {
      get: jest.fn(async (key: string) =>
        opts.workspace && key.endsWith(wsToken)
          ? JSON.stringify({
              userId: SHOPPER_ID,
              sessionHash: sessionHash('good-token'),
              kind: opts.workspace,
              vendorId: opts.workspace === 'VENDOR' ? 'v1' : null,
              issuedAt: new Date().toISOString(),
            })
          : null,
      ),
      del: jest.fn(),
      expire: jest.fn(),
      set: jest.fn(),
    };
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (opts.workspace) headers[WORKSPACE_HEADER] = wsToken;
    const req = { header: (n: string) => headers[n.toLowerCase()] } as any;
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ShopperTryOnController.prototype.availability,
      getClass: () => ShopperTryOnController,
    };
    const guard = new SessionAuthGuard(
      sessions as any,
      prisma as any,
      redis as any,
    );
    return { run: () => guard.canActivate(ctx as any), req };
  }

  it('the shopper read sits behind SessionAuthGuard alone - no workspace guard, no platform role', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ShopperTryOnController),
    ).toEqual([SessionAuthGuard]);
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        ShopperTryOnController.prototype.availability,
      ),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(
        PLATFORM_ROLES_KEY,
        ShopperTryOnController.prototype.availability,
      ),
    ).toBeUndefined();
  });

  it('the shopper read: a visitor (no session, or a bad one) gets 401', async () => {
    await expect(shopperGuard({}).run()).rejects.toMatchObject({ status: 401 });
    await expect(
      shopperGuard({ token: 'bad-token' }).run(),
    ).rejects.toMatchObject({
      status: 401,
    });
  });

  it('the shopper read: a signed-in shopper passes and gets { available } and nothing else', async () => {
    const g = shopperGuard({ token: 'good-token' });
    await expect(g.run()).resolves.toBe(true);
    for (const value of [true, false]) {
      const svc = { available: jest.fn(async () => value) };
      const c = new ShopperTryOnController(svc as any);
      const body = await c.availability('o', 'c');
      expect(body).toEqual({ available: value });
      expect(Object.keys(body)).toEqual(['available']);
      expect(svc.available).toHaveBeenCalledWith('o', 'c');
    }
  });

  it.each([
    ['VENDOR', 'store owner / employee'],
    ['PLATFORM', 'platform admin'],
  ] as const)(
    'the shopper read: a %s workspace tab (%s) gets 403 SHOPPING_REQUIRED',
    async (workspace: 'VENDOR' | 'PLATFORM', ...who: string[]) => {
      void who;
      await expect(
        shopperGuard({ token: 'good-token', workspace }).run(),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'SHOPPING_REQUIRED' },
      });
    },
  );
});
