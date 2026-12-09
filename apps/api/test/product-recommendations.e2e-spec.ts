import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import {
  OfferStatus,
  ProductAudience,
  ProductSeason,
  SubscriptionStatus,
  VendorStatus,
} from '../generated/prisma/client';
import { AppModule } from './../src/app.module';
import { SessionService } from './../src/auth/session.service';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { PrismaService } from './../src/prisma/prisma.service';
import { uniqueTestPhone } from './helpers/test-phone';

// «قد يعجبك أيضًا» - GET /storefronts/:slug/offers/:offerId/recommendations.
// Every fixture is inserted directly (classified offers whose versions are
// combinations, linked ones confirmed to a canonical product). Each test
// uses its own taxonomy category, so tests never see each other's products.
let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `${label}-${Date.now()}-${counter}`;
}

interface Store {
  vendor: { id: string; slug: string };
  branch: { id: string };
}

describe('Product page «قد يعجبك أيضًا» (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterEach(async () => {
    await app.close();
  });

  const http = () => app.getHttpServer();

  async function store(
    o: {
      published?: boolean;
      status?: VendorStatus;
      subscription?: SubscriptionStatus;
    } = {},
  ): Promise<Store> {
    const vendor = await prisma.vendor.create({
      data: {
        slug: unique('rec-store'),
        legalName: unique('Legal'),
        displayName: unique('متجر'),
        status: o.status ?? 'ACTIVE',
        subscriptionStatus: o.subscription ?? 'ACTIVE',
        storefrontPublished: o.published ?? true,
      },
    });
    const branch = await prisma.storeBranch.create({
      data: {
        vendorId: vendor.id,
        name: 'الفرع',
        verificationStatus: 'APPROVED',
      },
    });
    return { vendor, branch };
  }

  async function brand() {
    return prisma.brand.create({
      data: { name: unique('Brand'), normalizedName: unique('brand') },
    });
  }

  async function canonical() {
    const b = await brand();
    const category = await prisma.category.create({
      data: { nameAr: unique('فئة'), nameEn: unique('Category') },
    });
    return prisma.canonicalProduct.create({
      data: {
        brandId: b.id,
        categoryId: category.id,
        modelName: unique('Model'),
        canonicalNameEn: unique('item'),
        canonicalNameAr: unique('قطعة'),
        status: 'PUBLISHED',
      },
    });
  }

  /**
   * One store's product: unlinked unless `canonicalId` (then its versions
   * are confirmed to that canonical product). Classified unless
   * `unclassified`.
   */
  async function product(o: {
    store: Store;
    audience?: ProductAudience;
    category: string;
    canonicalId?: string;
    brandId?: string;
    color?: string;
    season?: ProductSeason | null;
    price?: number;
    qty?: number;
    status?: OfferStatus;
    unclassified?: boolean;
    addedAt?: Date;
  }) {
    const offer = await prisma.vendorOffer.create({
      data: {
        vendorId: o.store.vendor.id,
        canonicalProductId: o.canonicalId ?? null,
        brandId: o.brandId ?? null,
        titleAr: unique('منتج'),
        titleEn: unique('product'),
        status: 'DRAFT',
        season: o.season ?? null,
        taxonomyVersion: o.unclassified ? null : 1,
        requiresTaxonomy: !o.unclassified,
        ...(o.addedAt ? { createdAt: o.addedAt } : {}),
      },
    });
    await prisma.vendorOfferAudience.create({
      data: {
        vendorId: o.store.vendor.id,
        vendorOfferId: offer.id,
        audience: o.audience ?? 'WOMEN',
      },
    });
    await prisma.vendorOfferCategory.create({
      data: {
        vendorId: o.store.vendor.id,
        vendorOfferId: offer.id,
        categoryCode: o.category,
      },
    });
    const cv = o.canonicalId
      ? await prisma.canonicalProductVariant.create({
          data: {
            canonicalProductId: o.canonicalId,
            structuralAttributes: { n: unique('v') },
            platformProductBarcode: unique('PPB'),
          },
        })
      : null;
    const variant = await prisma.offerVariant.create({
      data: {
        vendorId: o.store.vendor.id,
        vendorOfferId: offer.id,
        sellerSku: unique('sku'),
        storeInventoryBarcode: unique('sib'),
        basePrice: o.price ?? 100,
        isCombination: true,
        colorCode: o.color ?? 'CREAM',
        sizeCode: 'M',
        canonicalVariantId: cv?.id ?? null,
        matchProposalStatus: cv ? 'CONFIRMED' : undefined,
      },
    });
    await prisma.branchStock.create({
      data: {
        vendorId: o.store.vendor.id,
        branchId: o.store.branch.id,
        offerVariantId: variant.id,
        quantity: o.qty ?? 5,
      },
    });
    await prisma.vendorOffer.update({
      where: { id: offer.id },
      data: { status: o.status ?? 'ACTIVE' },
    });
    return {
      offerId: offer.id,
      slug: o.store.vendor.slug,
      key: o.canonicalId ?? `offer:${offer.id}`,
    };
  }

  const rec = (p: { slug: string; offerId: string }, token?: string) => {
    const r = request(http()).get(
      `/api/v1/storefronts/${p.slug}/offers/${p.offerId}/recommendations`,
    );
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  const keysOf = (body: { items: any[] }): string[] =>
    body.items.map((c) => c.canonical_product_id ?? c.card_id);

  it('a linked product: never itself nor its comparison; an unlinked one shows as its store card', async () => {
    const category = 'SKIRTS';
    const [a, b, c, d] = [
      await store(),
      await store(),
      await store(),
      await store(),
    ];
    const p = await canonical();
    const pA = await product({ store: a, category, canonicalId: p.id });
    const pB = await product({ store: b, category, canonicalId: p.id });
    const q = await canonical();
    const qC = await product({ store: c, category, canonicalId: q.id });
    const u = await product({ store: d, category });

    for (const current of [pA, pB]) {
      const res = await rec(current).expect(200);
      const keys = keysOf(res.body);
      expect(keys).not.toContain(p.id);
      expect(keys.sort()).toEqual([qC.key, u.key].sort());
    }
    const res = await rec(pA).expect(200);
    const card = res.body.items.find((x: any) => x.card_id === u.key);
    expect(card.card_kind).toBe('STORE_OFFER');
    expect(card.canonical_product_id).toBeNull();
    expect(card.store_count).toBe(1);
    expect(card.cheapest_offer.offer_id).toBe(u.offerId);
    expect(card.cheapest_offer.vendor_slug).toBe(d.vendor.slug);

    // the unlinked product: never itself; the linked one as ONE canonical card
    const fromU = keysOf((await rec(u).expect(200)).body);
    expect(fromU).not.toContain(u.key);
    expect(fromU.filter((k) => k === p.id)).toHaveLength(1);
    expect(fromU).toContain(qC.key);
  });

  it('the same audience and the same category only', async () => {
    const s = await store();
    const current = await product({
      store: s,
      audience: 'WOMEN',
      category: 'TSHIRTS',
    });
    const same = await product({
      store: await store(),
      audience: 'WOMEN',
      category: 'TSHIRTS',
    });
    await product({
      store: await store(),
      audience: 'MEN',
      category: 'TSHIRTS',
    });
    await product({
      store: await store(),
      audience: 'WOMEN',
      category: 'SHIRTS',
    });
    const res = await rec(current).expect(200);
    expect(keysOf(res.body)).toEqual([same.key]);
  });

  it('orders by the same brand, then the closest price, colour and season inside a price band, then the newest', async () => {
    const category = 'CARDIGANS';
    const x = await brand();
    const t = (days: number) => new Date(Date.now() - days * 86_400_000);
    const current = await product({
      store: await store(),
      category,
      brandId: x.id,
      color: 'WHITE',
      season: 'WINTER',
      price: 100,
    });
    const sameBrandFar = await product({
      store: await store(),
      category,
      brandId: x.id,
      price: 300,
      addedAt: t(9),
    });
    const closeNewest = await product({
      store: await store(),
      category,
      color: 'BLUE',
      season: 'SUMMER',
      price: 102,
      addedAt: t(1),
    });
    const closeColour = await product({
      store: await store(),
      category,
      color: 'WHITE',
      season: 'SUMMER',
      price: 105,
      addedAt: t(3),
    });
    const closeBoth = await product({
      store: await store(),
      category,
      color: 'WHITE',
      season: 'WINTER',
      price: 98,
      addedAt: t(5),
    });
    const near = await product({
      store: await store(),
      category,
      color: 'BLUE',
      price: 120,
      addedAt: t(2),
    });
    const farBoosted = await product({
      store: await store(),
      category,
      color: 'WHITE',
      season: 'WINTER',
      price: 160,
      addedAt: t(1),
    });

    const res = await rec(current).expect(200);
    expect(keysOf(res.body)).toEqual([
      sameBrandFar.key, // the same real brand first, whatever its price
      closeBoth.key, // within 10%: colour + season
      closeColour.key, // within 10%: colour
      closeNewest.key, // within 10%: no boost
      near.key, // within 25%
      farBoosted.key, // 60% away: a boost never beats a closer price
    ]);
  });

  it('never a sold-out, archived, inactive, unclassified product, nor one of a suspended, unpublished or unsubscribed store', async () => {
    const category = 'LINGERIE';
    const s = await store();
    const current = await product({ store: s, category });
    const visible = await product({ store: await store(), category });
    await product({ store: await store(), category, qty: 0 });
    await product({ store: await store(), category, status: 'ARCHIVED' });
    await product({ store: await store(), category, status: 'INACTIVE' });
    await product({ store: await store(), category, unclassified: true });
    await product({ store: await store({ status: 'SUSPENDED' }), category });
    await product({ store: await store({ published: false }), category });
    await product({
      store: await store({ subscription: 'EXPIRED' }),
      category,
    });
    const res = await rec(current).expect(200);
    expect(keysOf(res.body)).toEqual([visible.key]);
  });

  it('at most 30 cards and 3 of one store', async () => {
    const category = 'HIJABS_SHAWLS';
    const current = await product({ store: await store(), category });
    const big = await store();
    for (let i = 0; i < 12; i += 1) await product({ store: big, category });
    for (let s = 0; s < 9; s += 1) {
      const st = await store();
      for (let i = 0; i < 3; i += 1) await product({ store: st, category });
    }
    const res = await rec(current).expect(200);
    expect(res.body.items).toHaveLength(30);
    const perStore = new Map<string, number>();
    for (const card of res.body.items) {
      const v = card.cheapest_offer.vendor_slug;
      perStore.set(v, (perStore.get(v) ?? 0) + 1);
    }
    expect(Math.max(...perStore.values())).toBe(3);
    expect(perStore.get(big.vendor.slug)).toBe(3);
  });

  it('too few others: a store may pass 3, and only the real candidates are shown', async () => {
    const category = 'MATERNITY';
    const current = await product({ store: await store(), category });
    const big = await store();
    const t = (days: number) => new Date(Date.now() - days * 86_400_000);
    const bigOnes = [];
    for (let i = 0; i < 5; i += 1) {
      bigOnes.push(await product({ store: big, category, addedAt: t(i + 1) }));
    }
    const other = await product({
      store: await store(),
      category,
      addedAt: t(10),
    });
    const keys = keysOf((await rec(current).expect(200)).body);
    expect(keys).toHaveLength(6);
    // the first three of the big store, the other store, then the held-back two
    expect(keys).toEqual([
      bigOnes[0].key,
      bigOnes[1].key,
      bigOnes[2].key,
      other.key,
      bigOnes[3].key,
      bigOnes[4].key,
    ]);
  });

  it('a visitor and a signed-in shopper get the same; nothing for an unclassified product; a hidden one is not found', async () => {
    const category = 'JUMPSUITS';
    const current = await product({ store: await store(), category });
    await product({ store: await store(), category });
    await product({ store: await store(), category });
    const phone = uniqueTestPhone();
    const user = await prisma.user.create({
      data: { phone, passwordHash: 'not-used', phoneVerifiedAt: new Date() },
    });
    await prisma.customerProfile.create({ data: { userId: user.id } });
    const token = await app.get(SessionService).create({
      userId: user.id,
      phone,
      phoneVerifiedAt: user.phoneVerifiedAt!.toISOString(),
      sessionVersion: user.sessionVersion,
    });
    const visitor = await rec(current).expect(200);
    const shopper = await rec(current, token).expect(200);
    expect(visitor.body.items.length).toBe(2);
    expect(shopper.body).toEqual(visitor.body);
    const text = JSON.stringify(visitor.body);
    expect(text).not.toMatch(/sku|barcode/i);

    const unclassified = await product({
      store: await store(),
      category,
      unclassified: true,
    });
    expect((await rec(unclassified).expect(200)).body.items).toEqual([]);

    const archived = await product({
      store: await store(),
      category,
      status: 'ARCHIVED',
    });
    const missing = await rec(archived).expect(404);
    expect(missing.body.error.code).toBe('OFFER_NOT_FOUND');
    await rec({ slug: current.slug, offerId: archived.offerId }).expect(404);
  });
});
