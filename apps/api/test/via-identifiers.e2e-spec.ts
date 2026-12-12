import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { OfferStatus, Prisma } from '../generated/prisma/client';
import { AppModule } from './../src/app.module';
import { SessionService } from './../src/auth/session.service';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { parseViaCode, viaCheckCharacter } from './../src/common/via-code.util';
import { PrismaService } from './../src/prisma/prisma.service';
import {
  postCombination,
  TEST_CLASSIFICATION,
} from './helpers/taxonomy-offers';
import { uniqueTestPhone } from './helpers/test-phone';

// VIA Public Identifiers V1: the database generates, checks and freezes the
// codes; the search opens the product an exact code names and never says
// that a hidden product exists.
process.env.SEARCH_INDEX_TTL_MS = '0';

let counter = 0;
const unique = (label: string) => `${label}-${Date.now()}-${(counter += 1)}`;

describe('VIA public identifiers (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let colorCode: string;

  async function store(
    o: { published?: boolean; subscription?: 'ACTIVE' | 'EXPIRED' } = {},
  ) {
    const vendor = await prisma.vendor.create({
      data: {
        slug: unique('via-store'),
        legalName: unique('Legal'),
        displayName: unique('متجر'),
        status: 'ACTIVE',
        subscriptionStatus: o.subscription ?? 'ACTIVE',
        storefrontPublished: o.published ?? true,
        applicableCategories: { create: [{ category: 'WOMEN' }] },
      },
    });
    return { id: vendor.id, slug: vendor.slug };
  }

  /** A classified product with one colour in sizes S and M. */
  async function product(
    vendorId: string,
    o: { status?: OfferStatus; canonical?: 'PUBLISHED' | 'DRAFT' } = {},
  ) {
    let canonicalProductId: string | null = null;
    if (o.canonical) {
      const brand = await prisma.brand.create({
        data: { name: unique('Brand'), normalizedName: unique('brand') },
      });
      const category = await prisma.category.create({
        data: { nameAr: unique('فئة'), nameEn: unique('Category') },
      });
      const canonical = await prisma.canonicalProduct.create({
        data: {
          brandId: brand.id,
          categoryId: category.id,
          modelName: unique('model'),
          canonicalNameAr: unique('منتج'),
          status: o.canonical,
        },
      });
      canonicalProductId = canonical.id;
    }
    const offer = await prisma.$transaction(async (tx) => {
      const created = await tx.vendorOffer.create({
        data: {
          vendorId,
          titleAr: unique('بلوزة'),
          titleEn: unique('Blouse'),
          taxonomyVersion: 1,
          requiresTaxonomy: true,
          canonicalProductId,
        },
      });
      await tx.vendorOfferAudience.create({
        data: { vendorId, vendorOfferId: created.id, audience: 'WOMEN' },
      });
      await tx.vendorOfferCategory.create({
        data: { vendorId, vendorOfferId: created.id, categoryCode: 'TOPS' },
      });
      return created;
    });
    const variants = [];
    for (const sizeCode of ['S', 'M']) {
      variants.push(
        await prisma.offerVariant.create({
          data: {
            vendorId,
            vendorOfferId: offer.id,
            sellerSku: unique('SKU'),
            storeInventoryBarcode: unique('SIB'),
            basePrice: 50,
            isCombination: true,
            colorCode,
            sizeCode,
          },
        }),
      );
    }
    const target = o.status ?? 'ACTIVE';
    if (target !== 'DRAFT') {
      await prisma.vendorOffer.update({
        where: { id: offer.id },
        data: { status: 'ACTIVE' },
      });
      if (target !== 'ACTIVE') {
        await prisma.vendorOffer.update({
          where: { id: offer.id },
          data: { status: target },
        });
      }
    }
    return { offer, variants };
  }

  const search = (q: string, extra: Record<string, string> = {}) =>
    request(app.getHttpServer())
      .get('/api/v1/search/products')
      .query({ q, ...extra })
      .expect(200);

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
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
    colorCode = (
      await prisma.taxonomyColor.findFirstOrThrow({
        orderBy: { sortOrder: 'asc' },
      })
    ).code;
  });
  afterAll(async () => {
    await app.close();
  });

  describe('the database', () => {
    it('gives every new product and version a valid code; content revision, SKU and barcode stay the caller’s', async () => {
      const { id } = await store();
      const { offer, variants } = await product(id, { status: 'DRAFT' });
      expect(parseViaCode(offer.viaCode)).toEqual({
        kind: 'product',
        code: offer.viaCode,
      });
      for (const v of variants) {
        expect(parseViaCode(v.viaVariantCode)).toEqual({
          kind: 'variant',
          code: v.viaVariantCode,
        });
        expect(v.sellerSku).toMatch(/^SKU-/);
        expect(v.storeInventoryBarcode).toMatch(/^SIB-/);
      }
      expect(offer.contentRevision).toBe(1);
      expect(new Set(variants.map((v) => v.viaVariantCode)).size).toBe(2);
    });

    it('covers a many-row raw insert (seeds, scripts) and agrees with the application’s check character', async () => {
      const { id } = await store();
      await prisma.$executeRaw`
        INSERT INTO "vendor_offers" ("id", "vendorId", "titleAr", "titleEn")
        SELECT gen_random_uuid()::text, ${id}, 'x', 'x' FROM generate_series(1, 2000)`;
      const rows = await prisma.vendorOffer.findMany({
        where: { vendorId: id },
        select: { viaCode: true },
      });
      expect(new Set(rows.map((r) => r.viaCode)).size).toBe(2000);
      expect(
        rows.every((r) => parseViaCode(r.viaCode)?.code === r.viaCode),
      ).toBe(true);
    });

    it('refuses a code typed in by anyone, at creation and later', async () => {
      const { id } = await store();
      const { offer, variants } = await product(id, { status: 'DRAFT' });
      const free = `VIA-0000-000${viaCheckCharacter('0000000')}`;
      await expect(
        prisma.vendorOffer.create({
          data: { vendorId: id, titleAr: 'x', titleEn: 'x', viaCode: free },
        }),
      ).rejects.toThrow(/VIA_CODE_GENERATED_ONLY/);
      await expect(
        prisma.vendorOffer.update({
          where: { id: offer.id },
          data: { viaCode: free },
        }),
      ).rejects.toThrow(/VIA_CODE_IMMUTABLE/);
      await expect(
        prisma.$executeRaw`UPDATE "offer_variants" SET "viaVariantCode" = NULL WHERE "id" = ${variants[0].id}`,
      ).rejects.toThrow(/VIA_CODE_IMMUTABLE/);
      // an ordinary edit keeps the code
      const edited = await prisma.vendorOffer.update({
        where: { id: offer.id },
        data: { titleAr: 'اسم جديد' },
      });
      expect(edited.viaCode).toBe(offer.viaCode);
    });

    it('holds the format rule itself', async () => {
      const bad = (code: string, prefix: string) =>
        prisma.$queryRaw<
          { ok: boolean }[]
        >`SELECT via_code_is_valid(${code}, ${prefix}) AS ok`.then(
          (r) => r[0].ok,
        );
      const good = `VIA-0000-000${viaCheckCharacter('0000000')}`;
      await expect(bad(good, 'VIA-')).resolves.toBe(true);
      await expect(bad(good, 'VIA-V-')).resolves.toBe(false);
      await expect(bad(good.toLowerCase(), 'VIA-')).resolves.toBe(false);
      await expect(bad('VIA-0000-0001', 'VIA-')).resolves.toBe(false);
      await expect(bad('VIA-000U-0000', 'VIA-')).resolves.toBe(false);
    });

    it('draws again on a collision; with no free code the insert fails and writes nothing', async () => {
      const { id } = await store();
      const taken = (await product(id, { status: 'DRAFT' })).offer.viaCode;
      const takenBody = taken.slice(4).replace('-', '');
      const insert = (tx: Prisma.TransactionClient) =>
        tx.vendorOffer.create({
          data: { vendorId: id, titleAr: 'x', titleEn: 'x' },
        });
      const rollback = new Error('rollback');
      // The random source replaced inside a transaction that never commits:
      // the taken body twice, then the real draw.
      let drawn = '';
      await prisma
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe('CREATE TEMP SEQUENCE via_draws');
          await tx.$executeRawUnsafe(
            'ALTER FUNCTION via_code_new_body() RENAME TO via_code_real_body',
          );
          await tx.$executeRawUnsafe(`
            CREATE FUNCTION via_code_new_body() RETURNS text LANGUAGE plpgsql AS $f$
            BEGIN
              IF nextval('via_draws') <= 2 THEN RETURN '${takenBody}'; END IF;
              RETURN via_code_real_body();
            END $f$`);
          drawn = (await insert(tx)).viaCode;
          const [{ n }] = await tx.$queryRawUnsafe<{ n: bigint }[]>(
            'SELECT last_value AS n FROM via_draws',
          );
          expect(Number(n)).toBeGreaterThanOrEqual(3);
          throw rollback;
        })
        .catch((e) => {
          if (e !== rollback) throw e;
        });
      expect(parseViaCode(drawn)?.code).toBe(drawn);
      expect(drawn).not.toBe(taken);

      const before = await prisma.vendorOffer.count({
        where: { vendorId: id },
      });
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER FUNCTION via_code_new_body() RENAME TO via_code_real_body',
          );
          await tx.$executeRawUnsafe(
            `CREATE FUNCTION via_code_new_body() RETURNS text LANGUAGE sql AS $f$ SELECT '${takenBody}'::text $f$`,
          );
          await insert(tx);
        }),
      ).rejects.toThrow(/VIA_CODE_EXHAUSTED/);
      expect(await prisma.vendorOffer.count({ where: { vendorId: id } })).toBe(
        before,
      );
    });
  });

  describe('the exact search', () => {
    it('a VIA ID opens its own product in its own store: as printed, without hyphens, in small letters, whatever the filters', async () => {
      const a = await store();
      const { offer } = await product(a.id, { canonical: 'PUBLISHED' });
      const expected = {
        kind: 'product',
        store_slug: a.slug,
        offer_id: offer.id,
        color: null,
        size: null,
      };
      const code = offer.viaCode;
      for (const typed of [
        code,
        code.replace(/-/g, ''),
        code.toLowerCase(),
        code.replace(/-/g, '').toLowerCase(),
        ` ${code.replace(/-/g, ' ')} `,
      ]) {
        const { body } = await search(typed);
        expect(body.code_match).toEqual(expected);
        expect(body.items).toEqual([]);
        expect(body.corrected_query).toBeNull();
      }
      const filtered = await search(code, { audience: 'MEN', max_price: '1' });
      expect(filtered.body.code_match).toEqual(expected);
    });

    it('a VIA Variant ID opens the same product on that exact colour and size', async () => {
      const a = await store();
      const { offer, variants } = await product(a.id);
      for (const v of variants) {
        const stored = await prisma.offerVariant.findUniqueOrThrow({
          where: { id: v.id },
        });
        for (const typed of [
          v.viaVariantCode,
          v.viaVariantCode.replace(/-/g, '').toLowerCase(),
        ]) {
          const { body } = await search(typed);
          expect(body.code_match).toEqual({
            kind: 'variant',
            store_slug: a.slug,
            offer_id: offer.id,
            color: stored.offerColorId ?? stored.colorCode,
            size: stored.sizeCode,
          });
        }
        // the colour is the one the product page itself offers
        const options = await request(app.getHttpServer())
          .get(`/api/v1/storefronts/${a.slug}/offers/${offer.id}/options`)
          .expect(200);
        const combination = options.body.combinations.find(
          (c: { variant_id: string }) => c.variant_id === v.id,
        );
        expect(stored.offerColorId ?? stored.colorCode).toBe(
          combination.color_id ?? combination.color_code,
        );
      }
    });

    it('a hidden product’s code answers exactly like a code that does not exist', async () => {
      const open = await store();
      const unpublished = await store({ published: false });
      const expired = await store({ subscription: 'EXPIRED' });
      const held = await product(open.id);
      await prisma.offerPlatformHold.create({
        data: await holdOf(open.id, held.offer.id),
      });
      const hidden = [
        await product(open.id, { status: 'DRAFT' }),
        await product(open.id, { status: 'INACTIVE' }),
        await product(open.id, { status: 'ARCHIVED' }),
        await product(open.id, { canonical: 'DRAFT' }),
        await product(unpublished.id),
        await product(expired.id),
        held,
      ];
      const unknown = await search(
        `VIA-0000-000${viaCheckCharacter('0000000')}`,
      );
      expect(unknown.body.code_match).toBeNull();
      expect(unknown.body.total).toBe(0);
      for (const h of hidden) {
        for (const code of [
          h.offer.viaCode,
          ...h.variants.map((v) => v.viaVariantCode),
        ]) {
          expect((await search(code)).body).toEqual(unknown.body);
        }
      }
    });

    it('ordinary text still searches as before', async () => {
      const a = await store();
      const { offer } = await product(a.id);
      const { body } = await search(offer.titleAr);
      expect(body.code_match).toBeNull();
      expect(body.items.length).toBeGreaterThan(0);
    });
  });

  it('the product page shows the VIA ID; the owner sees every code, and a product made through the older direct route has them too', async () => {
    const a = await store();
    const { offer, variants } = await product(a.id);
    const page = await request(app.getHttpServer())
      .get(`/api/v1/storefronts/${a.slug}/offers/${offer.id}`)
      .expect(200);
    expect(page.body.via_code).toBe(offer.viaCode);

    const auth = await owner(a.id);
    const own = await request(app.getHttpServer())
      .get(`/api/v1/vendors/${a.id}/offers/${offer.id}`)
      .set(auth)
      .expect(200);
    expect(own.body.via_code).toBe(offer.viaCode);
    const list = await request(app.getHttpServer())
      .get(`/api/v1/vendors/${a.id}/offers/${offer.id}/variants`)
      .set(auth)
      .expect(200);
    expect(
      list.body
        .map((v: { via_variant_code: string }) => v.via_variant_code)
        .sort(),
    ).toEqual(variants.map((v) => v.viaVariantCode).sort());

    const created = await request(app.getHttpServer())
      .post(`/api/v1/vendors/${a.id}/offers`)
      .set(auth)
      .set('Idempotency-Key', unique('offer'))
      .send({ title_ar: 'منتج مباشر', ...TEST_CLASSIFICATION })
      .expect(201);
    expect(parseViaCode(created.body.via_code)?.kind).toBe('product');
    const version = await postCombination(
      app.getHttpServer(),
      auth.Authorization.slice('Bearer '.length),
      a.id,
      created.body.id,
      { base_price: 20 },
    );
    expect(version.status).toBe(201);
    expect(parseViaCode(version.body.via_variant_code)?.kind).toBe('variant');
    expect(version.body.store_inventory_barcode).toMatch(/^SIB-/);
  });

  it('a branch’s stock line carries both codes, for the owner and the branch’s employee', async () => {
    const a = await store();
    const { offer, variants } = await product(a.id);
    const branch = await prisma.storeBranch.create({
      data: {
        vendorId: a.id,
        name: 'الفرع',
        verificationStatus: 'APPROVED',
      },
    });
    await prisma.branchStock.create({
      data: {
        vendorId: a.id,
        branchId: branch.id,
        offerVariantId: variants[0].id,
        quantity: 3,
      },
    });
    for (const auth of [await owner(a.id), await owner(a.id, branch.id)]) {
      const board = await request(app.getHttpServer())
        .get(`/api/v1/vendors/${a.id}/branches/${branch.id}/stock/board`)
        .set(auth)
        .expect(200);
      const line = board.body.items.find(
        (i: { offer_variant_id: string }) =>
          i.offer_variant_id === variants[0].id,
      );
      expect(line).toMatchObject({
        via_code: offer.viaCode,
        via_variant_code: variants[0].viaVariantCode,
        sku: variants[0].sellerSku,
        store_barcode: variants[0].storeInventoryBarcode,
      });
    }
  });

  it('products and versions made by the file import have their codes', async () => {
    const a = await store();
    const csv = [
      'title_ar,title_en,seller_sku,base_price,condition',
      `منتج ١,Product One,${unique('sku')},25,NEW`,
      `منتج ٢,Product Two,${unique('sku')},40,USED`,
    ].join('\n');
    const res = await request(app.getHttpServer())
      .post(`/api/v1/vendors/${a.id}/offers/import`)
      .set(await owner(a.id))
      .set('Idempotency-Key', unique('import'))
      .attach('file', Buffer.from(csv, 'utf-8'), 'products.csv')
      .expect(201);
    expect(res.body.imported).toHaveLength(2);
    const rows = await prisma.offerVariant.findMany({
      where: { vendorId: a.id },
      include: { vendorOffer: true },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(parseViaCode(row.viaVariantCode)?.kind).toBe('variant');
      expect(parseViaCode(row.vendorOffer.viaCode)?.kind).toBe('product');
      expect(row.storeInventoryBarcode).toMatch(/^SIB-/);
    }
  });

  async function holdOf(
    vendorId: string,
    vendorOfferId: string,
  ): Promise<Prisma.OfferPlatformHoldUncheckedCreateInput> {
    const admin = await prisma.user.create({
      data: { phone: uniqueTestPhone(), passwordHash: 'x' },
    });
    return {
      vendorId,
      vendorOfferId,
      action: 'HIDE',
      reason: 'test',
      placedById: admin.id,
    };
  }

  /** Signs in the store's owner - or, with a branch, that branch's employee. */
  async function owner(vendorId: string, employeeOf?: string) {
    const phone = uniqueTestPhone();
    const verifiedAt = new Date();
    const user = await prisma.user.create({
      data: { phone, passwordHash: 'x', phoneVerifiedAt: verifiedAt },
    });
    await prisma.vendorUser.create({
      data: {
        userId: user.id,
        vendorId,
        role: employeeOf ? 'BRANCH_EMPLOYEE' : 'OWNER',
        branchId: employeeOf ?? null,
      },
    });
    const token = await app.get(SessionService).create({
      userId: user.id,
      phone,
      phoneVerifiedAt: verifiedAt.toISOString(),
      sessionVersion: user.sessionVersion,
    });
    return { Authorization: `Bearer ${token}` };
  }
});
