import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import {
  OfferStatus,
  Prisma,
  ProductAudience,
} from '../generated/prisma/client';
import { AppModule } from './../src/app.module';
import { SessionService } from './../src/auth/session.service';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { PrismaService } from './../src/prisma/prisma.service';
import { normalizeSearchText } from './../src/search/search-text';
import { uniqueTestPhone } from './helpers/test-phone';

// «تجربة البحث النصي وشاشة البحث الكبيرة»: GET /search/products,
// /search/suggest and /search/stores - public, normalised Arabic text over
// the public classified products, linked (canonical card) and unlinked
// (store card), never a hidden product or store, never an internal code.
process.env.SEARCH_INDEX_TTL_MS = '0';

let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `${label}-${Date.now()}-${counter}`;
}
// A word of random Arabic letters, in every name of this run - so a rerun
// on the same database never sees another run's products.
const LETTERS = 'بتثجحخدذرزسشصضطظعغفقكلمنهوي';
const M = Array.from(
  { length: 7 },
  () => LETTERS[Math.floor(Math.random() * LETTERS.length)],
).join('');

describe('Shopper search (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => app.getHttpServer();
  const internal: string[] = [];

  type Store = { vendorId: string; slug: string; branchId: string };
  let s1: Store;
  let s2: Store;
  const ids: Record<string, string> = {};
  const colors: { code: string; nameAr: string }[] = [];

  async function store(
    name: string,
    o: {
      published?: boolean;
      status?: 'ACTIVE' | 'SUSPENDED';
      subscription?: 'ACTIVE' | 'EXPIRED';
    } = {},
  ): Promise<Store> {
    const vendor = await prisma.vendor.create({
      data: {
        slug: unique('search-store'),
        legalName: unique('Legal'),
        displayName: name,
        status: o.status ?? 'ACTIVE',
        subscriptionStatus: o.subscription ?? 'ACTIVE',
        storefrontPublished: o.published ?? true,
        applicableCategories: {
          create: [{ category: 'WOMEN' }, { category: 'MEN' }],
        },
      },
    });
    const branch = await prisma.storeBranch.create({
      data: {
        vendorId: vendor.id,
        name: 'الفرع',
        verificationStatus: 'APPROVED',
      },
    });
    return { vendorId: vendor.id, slug: vendor.slug, branchId: branch.id };
  }

  async function brand(name: string) {
    return prisma.brand.create({
      data: { name, normalizedName: unique('brand').toLowerCase() },
    });
  }

  async function canonical(name: string, brandId: string) {
    const category = await prisma.category.create({
      data: { nameAr: unique('فئة'), nameEn: unique('Category') },
    });
    return prisma.canonicalProduct.create({
      data: {
        brandId,
        categoryId: category.id,
        modelName: `موديل-داخلي ${M}`,
        canonicalNameAr: name,
        canonicalNameEn: name,
        status: 'PUBLISHED',
      },
    });
  }

  /** A store product; classified unless `unclassified`. */
  async function offer(
    s: Store,
    o: {
      titleAr: string;
      titleEn?: string;
      audience?: ProductAudience;
      category?: string;
      color: string;
      size: string;
      qty: number;
      price: number;
      brandId?: string;
      canonicalProductId?: string;
      status?: OfferStatus;
      unclassified?: boolean;
      specsAr?: string;
      template?: Prisma.InputJsonValue;
      composition?: Prisma.InputJsonValue;
    },
  ) {
    // one transaction: a classified product's audience and category are
    // checked at commit (migration 20261217120000_classification_integrity)
    const offer = await prisma.$transaction(async (tx) => {
      const created = await tx.vendorOffer.create({
        data: {
          vendorId: s.vendorId,
          titleAr: o.titleAr,
          titleEn: o.titleEn ?? o.titleAr,
          status: 'DRAFT',
          brandId: o.brandId ?? null,
          taxonomyVersion: o.unclassified ? null : 1,
          requiresTaxonomy: !o.unclassified,
          canonicalProductId: o.canonicalProductId ?? null,
          // The template type and its attributes come as a pair (DB check).
          categoryTemplate: o.template ? 'DRESSES' : null,
          templateAttributes: o.template ?? Prisma.DbNull,
          composition: o.composition ?? Prisma.DbNull,
        },
      });
      if (!o.unclassified) {
        await tx.vendorOfferAudience.create({
          data: {
            vendorId: s.vendorId,
            vendorOfferId: created.id,
            audience: o.audience ?? 'WOMEN',
          },
        });
        await tx.vendorOfferCategory.create({
          data: {
            vendorId: s.vendorId,
            vendorOfferId: created.id,
            categoryCode: o.category ?? 'TOPS',
          },
        });
      }
      return created;
    });
    const canonicalVariant = o.canonicalProductId
      ? await prisma.canonicalProductVariant.create({
          data: {
            canonicalProductId: o.canonicalProductId,
            structuralAttributes: { n: unique('v') },
            platformProductBarcode: unique('PPB'),
          },
        })
      : null;
    const sku = unique('SKU');
    const barcode = unique('SIB');
    internal.push(sku, barcode);
    if (canonicalVariant)
      internal.push(canonicalVariant.platformProductBarcode);
    const v = await prisma.offerVariant.create({
      data: {
        vendorId: s.vendorId,
        vendorOfferId: offer.id,
        sellerSku: sku,
        storeInventoryBarcode: barcode,
        basePrice: o.price,
        isCombination: !o.unclassified,
        colorCode: o.unclassified ? null : o.color,
        sizeCode: o.unclassified ? null : o.size,
        specsTextAr: o.specsAr ?? null,
        canonicalVariantId: canonicalVariant?.id ?? null,
        matchProposalStatus: canonicalVariant ? 'CONFIRMED' : 'NONE',
      },
    });
    await prisma.branchStock.create({
      data: {
        vendorId: s.vendorId,
        branchId: s.branchId,
        offerVariantId: v.id,
        quantity: o.qty,
      },
    });
    const target = o.status ?? 'ACTIVE';
    if (target !== 'DRAFT') {
      await prisma.vendorOffer.update({
        where: { id: offer.id },
        data: { status: target === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE' },
      });
      if (target === 'INACTIVE') {
        await prisma.vendorOffer.update({
          where: { id: offer.id },
          data: { status: 'INACTIVE' },
        });
      }
    }
    return offer.id;
  }

  const search = (params: Record<string, string>, token?: string) => {
    const req = request(http()).get('/api/v1/search/products').query(params);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };
  const keysOf = (body: any): string[] =>
    body.items.map((c: any) => c.canonical_product_id ?? c.card_id);

  beforeAll(async () => {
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

    // Three taxonomy colours whose names never contain one another.
    const all = await prisma.taxonomyColor.findMany({
      orderBy: { sortOrder: 'asc' },
    });
    for (const c of all) {
      const n = normalizeSearchText(c.nameAr);
      if (
        colors.some((x) => {
          const m = normalizeSearchText(x.nameAr);
          return m.includes(n) || n.includes(m);
        })
      )
        continue;
      colors.push({ code: c.code, nameAr: c.nameAr });
      if (colors.length === 3) break;
    }
    expect(colors).toHaveLength(3);
    const [c1, c2, c3] = colors.map((c) => c.code);

    s1 = await store(`متجر لمسة ${M}`);
    s2 = await store(`متجر نور ${M}`);
    const hiddenUnpublished = await store(`لمسة مخفية ${M}`, {
      published: false,
    });
    const hiddenSuspended = await store(`لمسة موقوفة ${M}`, {
      status: 'SUSPENDED',
    });
    const hiddenExpired = await store(`لمسة منتهية ${M}`, {
      subscription: 'EXPIRED',
    });

    const house = await brand(`دار${M}`);
    const plain = await brand(unique('Brand'));
    const p1 = await canonical(`فستان سهرة أنيق ${M}`, plain.id);
    ids.P1 = p1.id;
    const loose = { fit: 'LOOSE', material: 'N/A' };
    const cotton = {
      parts: [{ part: 'SHELL', fibers: [{ fiber: 'COTTON', percent: 100 }] }],
    };
    await offer(s1, {
      titleAr: `فستان سهرة أنيق ${M}`,
      category: 'DRESSES_WOMEN',
      color: c1,
      size: 'M',
      qty: 3,
      price: 200,
      canonicalProductId: p1.id,
      specsAr: 'قماش شيفون ناعم',
      template: loose,
      composition: cotton,
    });
    await offer(s2, {
      titleAr: `فستان سهرة أنيق ${M}`,
      category: 'DRESSES_WOMEN',
      color: c1,
      size: 'M',
      qty: 2,
      price: 180,
      canonicalProductId: p1.id,
    });
    ids.P2 = `offer:${await offer(s1, {
      titleAr: `بلوزة إسوارة صيفى ${M}`,
      titleEn: 'Summer LINEN Blouse',
      category: 'TOPS',
      color: c2,
      size: 'S',
      qty: 4,
      price: 90,
      brandId: house.id,
      specsAr: 'قماش كتان',
    })}`;
    ids.P3 = `offer:${await offer(s1, {
      titleAr: `جاكيت موديل ٢٠٢٦ ${M}`,
      audience: 'MEN',
      category: 'JACKETS',
      color: c3,
      size: 'L',
      qty: 0,
      price: 300,
    })}`;
    ids.P4 = `offer:${await offer(s2, {
      titleAr: `حزام جلد ${M}`,
      category: 'BELTS',
      color: c3,
      size: 'M',
      qty: 5,
      price: 60,
      specsAr: 'يناسب الفستان',
    })}`;
    // a dress whose name never says «فستان»: found through its category
    ids.P5 = `offer:${await offer(s2, {
      titleAr: `قطعة سهرة طويلة ${M}`,
      category: 'DRESSES_WOMEN',
      color: c3,
      size: 'L',
      qty: 2,
      price: 150,
    })}`;
    ids.V = `offer:${await offer(s1, {
      titleAr: `مخفي ظاهر ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
    })}`;
    // Never shown: unclassified, archived, paused, draft, and products of
    // an unpublished / suspended / out-of-subscription store.
    await offer(s1, {
      titleAr: `مخفي غير مصنف ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
      unclassified: true,
      // the database never lets an unclassified product be published
      status: 'DRAFT',
    });
    await offer(s1, {
      titleAr: `مخفي مؤرشف ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
      status: 'ARCHIVED',
    });
    await offer(s1, {
      titleAr: `مخفي موقوف ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
      status: 'INACTIVE',
    });
    await offer(s1, {
      titleAr: `مخفي مسودة ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
      status: 'DRAFT',
    });
    await offer(hiddenUnpublished, {
      titleAr: `مخفي متجر غير منشور ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
    });
    await offer(hiddenSuspended, {
      titleAr: `مخفي متجر موقوف ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
    });
    await offer(hiddenExpired, {
      titleAr: `مخفي اشتراك منتهٍ ${M}`,
      color: c2,
      size: 'M',
      qty: 1,
      price: 50,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  describe('text and normalisation', () => {
    it.each([
      ['tashkeel', `فُسْتَانٌ ${M}`, 'P1'],
      ['tatweel', `فســـتان ${M}`, 'P1'],
      ['hamza (إسوارة typed اسوارة)', `اسوارة ${M}`, 'P2'],
      ['alef maksura (صيفى typed صيفي)', `صيفي ${M}`, 'P2'],
      ['Arabic-Indic digits (٢٠٢٦ typed 2026)', `2026 ${M}`, 'P3'],
      ['English, any case', `linen BLOUSE ${M}`, 'P2'],
      ['brand', `دار${M}`, 'P2'],
      ['taxonomy category', `فساتين ${M}`, 'P1'],
      ['public specs text', `شيفون ${M}`, 'P1'],
      ['coded spec in words (fit LOOSE = واسع)', `واسع ${M}`, 'P1'],
      ['fabric (COTTON = قطن)', `قطن ${M}`, 'P1'],
      ['specs text of another product', `كتان ${M}`, 'P2'],
    ])('%s', async (_label, q, key) => {
      const res = await search({ q }).expect(200);
      expect(keysOf(res.body)).toContain(ids[key]);
    });

    it('finds by the taxonomy colour name', async () => {
      const res = await search({ q: `${colors[0].nameAr} ${M}` }).expect(200);
      expect(keysOf(res.body)).toEqual([ids.P1]);
    });

    it('never matches the admin model name (not public)', async () => {
      const res = await search({ q: `موديل-داخلي ${M}` }).expect(200);
      expect(keysOf(res.body)).not.toContain(ids.P1);
    });

    it('orders by relevance: the exact name first, a name word before specs', async () => {
      const exact = await search({ q: `فستان سهرة انيق ${M}` }).expect(200);
      expect(keysOf(exact.body)[0]).toBe(ids.P1);
      const res = await search({ q: `فستان ${M}` }).expect(200);
      const keys = keysOf(res.body);
      expect(keys.indexOf(ids.P1)).toBeGreaterThanOrEqual(0);
      expect(keys.indexOf(ids.P4)).toBeGreaterThan(keys.indexOf(ids.P1));
      expect(res.body.sort).toBe('relevance');
    });

    it('a category name is a category intent: its products first, even without the word', async () => {
      const res = await search({ q: `فستان ${M}` }).expect(200);
      const keys = keysOf(res.body);
      expect(keys).toContain(ids.P5);
      expect(keys.indexOf(ids.P5)).toBeLessThan(keys.indexOf(ids.P4));
      expect(res.body.category_intent.map((c: any) => c.code)).toContain(
        'DRESSES_WOMEN',
      );
      const plain = await search({ q: M }).expect(200);
      expect(plain.body.category_intent).toEqual([]);
    });
  });

  describe('smart text, first round: category typos and synonyms', () => {
    it('corrects a misspelled category word and says so', async () => {
      const right = await search({ q: `فستان ${M}` }).expect(200);
      const typo = await search({ q: `فسطان ${M}` }).expect(200);
      expect(typo.body.corrected_query).toBe(`فستان ${M}`);
      expect(keysOf(typo.body)).toEqual(keysOf(right.body));
      expect(right.body.corrected_query).toBeNull();
    });

    it('a synonym names its category, with no correction', async () => {
      const res = await search({ q: `جاكت ${M}` }).expect(200);
      expect(keysOf(res.body)).toEqual([ids.P3]);
      expect(res.body.corrected_query).toBeNull();
      expect(res.body.category_intent.map((c: any) => c.code)).toEqual([
        'JACKETS',
      ]);
    });

    it('never guesses: an unknown word, or a correction that finds nothing', async () => {
      for (const q of [`زبنقل ${M}`, `فسطان زبنقل ${M}`]) {
        const res = await search({ q }).expect(200);
        expect(res.body.total).toBe(0);
        expect(res.body.corrected_query).toBeNull();
      }
    });

    it('a word a public product holds as typed is not corrected', async () => {
      // «صيفى» is in a title; its other spelling must not be touched either
      const res = await search({ q: `صيفي ${M}` }).expect(200);
      expect(keysOf(res.body)).toContain(ids.P2);
      expect(res.body.corrected_query).toBeNull();
    });
  });

  describe('which products and how', () => {
    it('shows a linked product as its canonical card and an unlinked one as a store card', async () => {
      const res = await search({ q: M }).expect(200);
      const byKey = new Map(
        res.body.items.map((c: any) => [
          c.canonical_product_id ?? c.card_id,
          c,
        ]),
      );
      const p1: any = byKey.get(ids.P1);
      expect(p1.card_kind).not.toBe('STORE_OFFER');
      expect(p1.store_count).toBe(2);
      expect(p1.lowest_price).toBe('180.00');
      const p2: any = byKey.get(ids.P2);
      expect(p2.card_kind).toBe('STORE_OFFER');
      expect(p2.canonical_product_id).toBeNull();
      expect(p2.store_count).toBe(1);
      // one card per product, never twice
      expect(new Set(keysOf(res.body)).size).toBe(res.body.items.length);
    });

    it('never shows a hidden product or a product of a hidden store', async () => {
      const res = await search({ q: `مخفي ${M}` }).expect(200);
      expect(keysOf(res.body)).toEqual([ids.V]);
      expect(res.body.total).toBe(1);
    });

    it('answers a visitor and a signed-in shopper the same, with no internal code', async () => {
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
      const visitor = await search({ q: M }).expect(200);
      const shopper = await search({ q: M }, token).expect(200);
      expect(keysOf(shopper.body)).toEqual(keysOf(visitor.body));
      const text = JSON.stringify(visitor.body);
      for (const code of internal) expect(text).not.toContain(code);
      expect(text).not.toMatch(/sku|barcode|modelName|model_name/i);
    });
  });

  describe('filters and order', () => {
    it('audience', async () => {
      const res = await search({ q: M, audience: 'MEN' }).expect(200);
      expect(keysOf(res.body)).toEqual([ids.P3]);
      expect(res.body.audience_counts.MEN).toBe(1);
      expect(res.body.audience_counts.WOMEN).toBeGreaterThanOrEqual(3);
    });

    it('category, with counts that ignore the category itself', async () => {
      const res = await search({ q: M, category: 'TOPS' }).expect(200);
      expect(keysOf(res.body)).toContain(ids.P2);
      expect(keysOf(res.body)).not.toContain(ids.P1);
      expect(res.body.category_counts.DRESSES_WOMEN).toBe(2);
    });

    it('colour and size on one in-stock combination', async () => {
      const [c1] = colors.map((c) => c.code);
      expect(
        keysOf((await search({ q: M, color: c1 }).expect(200)).body),
      ).toEqual([ids.P1]);
      expect(
        keysOf((await search({ q: M, size: 'S' }).expect(200)).body),
      ).toEqual([ids.P2]);
      expect(
        (await search({ q: M, color: c1, size: 'S' }).expect(200)).body.total,
      ).toBe(0);
    });

    it('price range and available only', async () => {
      const price = await search({
        q: M,
        min_price: '100',
        max_price: '250',
      }).expect(200);
      // P1 costs 180-200 and P5 150
      expect(keysOf(price.body).sort()).toEqual([ids.P1, ids.P5].sort());
      const available = await search({ q: M, available_only: 'true' }).expect(
        200,
      );
      expect(keysOf(available.body)).not.toContain(ids.P3);
      expect(keysOf(available.body)).toContain(ids.P2);
    });

    it('sort by price', async () => {
      const res = await search({ q: M, sort: 'price-asc' }).expect(200);
      const prices = res.body.items.map((c: any) => Number(c.lowest_price));
      expect([...prices].sort((a, b) => a - b)).toEqual(prices);
    });

    it('filters alone, without text (a category chosen on the screen)', async () => {
      const res = await search({ category: 'JACKETS', audience: 'MEN' }).expect(
        200,
      );
      expect(keysOf(res.body)).toContain(ids.P3);
      expect(res.body.sort).toBe('newest');
    });

    it('pages', async () => {
      const first = await search({ q: M, page_size: '2' }).expect(200);
      const second = await search({ q: M, page_size: '2', page: '2' }).expect(
        200,
      );
      expect(first.body.items).toHaveLength(2);
      expect(first.body.has_more).toBe(true);
      expect(
        keysOf(second.body).some((k) => keysOf(first.body).includes(k)),
      ).toBe(false);
    });
  });

  describe('stores and suggestions', () => {
    it('lists only public stores whose name matches', async () => {
      const res = await request(http())
        .get('/api/v1/search/stores')
        .query({ q: `لمسة ${M}` })
        .expect(200);
      expect(res.body.items.map((s: any) => s.slug)).toEqual([s1.slug]);
      expect(Object.keys(res.body.items[0]).sort()).toEqual([
        'display_name',
        'logo_url',
        'slug',
      ]);
    });

    it('suggests product names, categories and stores; nothing for one letter', async () => {
      const res = await request(http())
        .get('/api/v1/search/suggest')
        .query({ q: `فستان ${M}` })
        .expect(200);
      expect(res.body.products.map((p: any) => p.name_ar)).toContain(
        `فستان سهرة أنيق ${M}`,
      );
      expect(JSON.stringify(res.body)).not.toContain('مخفي');
      // the belt matches «فستان» only through its specs: a result, not a name suggestion
      expect(res.body.products.map((p: any) => p.name_ar)).not.toContain(
        `حزام جلد ${M}`,
      );
      const cats = await request(http())
        .get('/api/v1/search/suggest')
        .query({ q: 'فساتين' })
        .expect(200);
      expect(
        cats.body.categories.map((c: any) => `${c.code}|${c.audience}`),
      ).toContain('DRESSES_WOMEN|WOMEN');
      const singular = await request(http())
        .get('/api/v1/search/suggest')
        .query({ q: 'فستان' })
        .expect(200);
      expect(singular.body.categories[0].code).toBe('DRESSES_WOMEN');
      const stores = await request(http())
        .get('/api/v1/search/suggest')
        .query({ q: `نور ${M}` })
        .expect(200);
      expect(stores.body.stores.map((s: any) => s.slug)).toEqual([s2.slug]);
      const short = await request(http())
        .get('/api/v1/search/suggest')
        .query({ q: 'ف' })
        .expect(200);
      expect(short.body).toEqual({ products: [], categories: [], stores: [] });
    });
  });

  describe('honest empty results and input checks', () => {
    it('zero results is an empty list, not an error', async () => {
      const res = await search({ q: `غيرموجود ${M}` }).expect(200);
      expect(res.body.total).toBe(0);
      expect(res.body.items).toEqual([]);
    });

    it('special characters are plain text', async () => {
      const res = await search({ q: `%_' OR 1=1 -- ${M}` }).expect(200);
      expect(res.body.total).toBe(0);
    });

    it('refuses bad input', async () => {
      const code = async (params: Record<string, string>, status = 400) =>
        (await search(params).expect(status)).body.error.code;
      expect(await code({ q: 'ب'.repeat(101) })).toBe('QUERY_TOO_LONG');
      expect(await code({ q: '!!' })).toBe('QUERY_TOO_SHORT');
      expect(await code({ q: M, category: 'NOT_A_CATEGORY' })).toBe(
        'UNKNOWN_CATEGORY',
      );
      expect(await code({ q: M, color: 'NOPE' })).toBe('UNKNOWN_COLOR');
      expect(await code({ q: M, sort: 'random' })).toBe('INVALID_SORT');
      expect(await code({ q: M, min_price: '300', max_price: '100' })).toBe(
        'INVALID_PRICE_FILTER',
      );
      expect(await code({ q: M, page: '51' })).toBe('INVALID_PAGE');
      const repeated = await request(http())
        .get(`/api/v1/search/products?q=${encodeURIComponent(M)}&q=x`)
        .expect(400);
      expect(repeated.body.error.code).toBe('INVALID_PARAMETER');
    });
  });
});
