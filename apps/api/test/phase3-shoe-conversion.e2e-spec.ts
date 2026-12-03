import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from './../src/app.module';
import { CURRENT_PLATFORM_TERMS_VERSION } from './../src/checkout/checkout.service';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { OutboxRelayService } from './../src/outbox/outbox-relay.service';
import { PrismaService } from './../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';

const sharp = require('sharp') as typeof import('sharp/dist/index.cjs');

/**
 * Phase 3 (size systems), closing tests: converting a footwear product sold
 * in EU clothing sizes to EU shoe sizes, through the real cart and checkout
 * code (cash on delivery - no payment): carts, past and new orders,
 * reservations (also concurrent ones), an unmapped size, permissions, an
 * administrative hold, kids' footwear; and publishing footwear with a
 * foot-length table.
 */
describe('Phase 3: legacy footwear size conversion (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const f = tb26Fixtures(() => app);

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
    app.get(OutboxRelayService).onModuleDestroy();
  });
  afterAll(async () => {
    await app.close();
  });

  type Store = Awaited<ReturnType<typeof f.store>>;
  type Account = Awaited<ReturnType<typeof f.account>>;
  const auth = (token: string) => f.bearer(token);
  const label = (code: string) =>
    code.replace(/^(SHOE_)?EU_/, '').replace('_5', '.5');

  /** A footwear product as sold before Phase 3: EU clothing sizes (test data only). */
  async function legacyShoe(
    s: Store,
    o: {
      audience?: 'WOMEN' | 'MEN' | 'KIDS';
      type?: string;
      sizes: string[];
      qty?: number;
    },
  ) {
    const brand = await prisma.brand.create({
      data: { name: f.unique('Brand'), normalizedName: f.unique('b') },
    });
    const category = await prisma.category.create({
      data: { nameAr: f.unique('فئة'), nameEn: f.unique('C') },
    });
    const product = await prisma.canonicalProduct.create({
      data: {
        brandId: brand.id,
        categoryId: category.id,
        modelName: f.unique('M'),
        canonicalNameAr: 'حذاء',
        canonicalNameEn: 'Shoe',
        status: 'PUBLISHED',
      },
    });
    const offer = await prisma.vendorOffer.create({
      data: {
        vendorId: s.vendorId,
        titleAr: 'حذاء قديم',
        titleEn: 'Old shoe',
        status: 'DRAFT',
        taxonomyVersion: 1,
        requiresTaxonomy: true,
        productTypeCode: o.type ?? 'SNEAKER',
        ...(o.audience === 'KIDS' ? { kidsGender: 'UNISEX' as const } : {}),
      },
    });
    await prisma.vendorOfferAudience.create({
      data: {
        vendorId: s.vendorId,
        vendorOfferId: offer.id,
        audience: o.audience ?? 'WOMEN',
      },
    });
    await prisma.vendorOfferCategory.create({
      data: {
        vendorId: s.vendorId,
        vendorOfferId: offer.id,
        categoryCode: 'SHOES',
      },
    });
    const variants: {
      id: string;
      sizeCode: string;
      sellerSku: string;
      storeInventoryBarcode: string;
    }[] = [];
    for (const size of o.sizes) {
      const cv = await prisma.canonicalProductVariant.create({
        data: {
          canonicalProductId: product.id,
          structuralAttributes: { n: f.unique('v') },
          platformProductBarcode: f.unique('pb'),
        },
      });
      // Phase 5: the exact link must sit inside the offer's model link.
      if (cv.id) {
        await prisma.vendorOffer.update({
          where: { id: offer.id },
          data: {
            canonicalProductId: (
              await prisma.canonicalProductVariant.findUniqueOrThrow({
                where: { id: (cv.id)! },
              })
            ).canonicalProductId,
          },
        });
      }
      const v = await prisma.offerVariant.create({
        data: {
          vendorId: s.vendorId,
          vendorOfferId: offer.id,
          sellerSku: f.unique(`sku-${size}`),
          storeInventoryBarcode: f.unique('sib'),
          basePrice: 100,
          isCombination: true,
          colorCode: 'BLACK',
          sizeCode: size,
          size: label(size),
          canonicalVariantId: cv.id,
        },
      });
      await prisma.branchStock.create({
        data: {
          vendorId: s.vendorId,
          branchId: s.branchA,
          offerVariantId: v.id,
          quantity: o.qty ?? 20,
        },
      });
      variants.push({
        id: v.id,
        sizeCode: size,
        sellerSku: v.sellerSku!,
        storeInventoryBarcode: v.storeInventoryBarcode!,
      });
    }
    await prisma.vendorOffer.update({
      where: { id: offer.id },
      data: { status: 'ACTIVE' },
    });
    return { offerId: offer.id, variants };
  }

  const base = (s: Store, offerId: string) =>
    `/api/v1/vendors/${s.vendorId}/offer-drafts/shoe-sizes-of/${offerId}`;
  const preview = (s: Store, offerId: string, token = s.owner.token) =>
    f.http().get(base(s, offerId)).set(auth(token));
  const convert = (
    s: Store,
    offerId: string,
    mapping: Record<string, string>,
    token = s.owner.token,
    confirm = true,
  ) =>
    f
      .http()
      .post(`${base(s, offerId)}/convert`)
      .set(auth(token))
      .send({ confirm, mapping });
  const mappingOf = (sizes: string[]) =>
    Object.fromEntries(sizes.map((c) => [c, `SHOE_${c}`]));

  async function addToCart(buyer: Account, s: Store, variantId: string) {
    const r = await f
      .http()
      .post('/api/v1/cart/items')
      .set(auth(buyer.token))
      .set('Idempotency-Key', f.unique('cart'))
      .send({ vendor_id: s.vendorId, offer_variant_id: variantId, quantity: 1 })
      .expect(201);
    return r.body.id as string;
  }
  const reserve = (buyer: Account, s: Store, cartItemId: string) =>
    f
      .http()
      .post('/api/v1/checkout/reserve')
      .set(auth(buyer.token))
      .set('Idempotency-Key', f.unique('reserve'))
      .send({
        terms_accepted: true,
        terms_version: CURRENT_PLATFORM_TERMS_VERSION,
        groups: [
          {
            cart_item_ids: [cartItemId],
            branch_id: s.branchA,
            fulfilment_method: 'PICKUP',
            payment_method: 'COD',
          },
        ],
      });
  const confirmOrder = (buyer: Account, reservationId: string) =>
    f
      .http()
      .post('/api/v1/checkout/confirm')
      .set(auth(buyer.token))
      .set('Idempotency-Key', f.unique('confirm'))
      .send({ reservation_id: reservationId });
  const snapshotOf = async (branchOrderId: string) =>
    prisma.branchOrderItem.findFirstOrThrow({
      where: { branchOrderId },
      select: {
        offerVariantId: true,
        sizeCodeSnapshot: true,
        sizeLabelSnapshot: true,
      },
    });

  it('a cart and orders across the conversion: the cart shows the same number and checks out; a past order keeps its size, a new one stores the shoe size; a reservation in progress blocks it until the order is placed', async () => {
    const s = await f.store();
    const shoe = await legacyShoe(s, { sizes: ['EU_42', 'EU_44'] });
    const [v42] = shoe.variants;

    // a past order, in the old size
    const past = await f.account();
    const before = await f.buy(past, s, v42.id);
    expect(await snapshotOf(before.branchOrderId)).toMatchObject({
      sizeCodeSnapshot: 'EU_42',
      sizeLabelSnapshot: '42',
    });

    // a checkout in progress (the real reserve): the conversion waits, nothing changes
    const buyer = await f.account();
    const cartItem = await addToCart(buyer, s, v42.id);
    const held = await reserve(buyer, s, cartItem).expect(201);
    const p1 = (await preview(s, shoe.offerId).expect(200)).body;
    expect(p1).toMatchObject({
      blockers: ['SIZE_CONVERSION_CHECKOUT_ACTIVE'],
      active_holds: 1,
      can_convert: false,
    });
    const refused = await convert(
      s,
      shoe.offerId,
      mappingOf(['EU_42', 'EU_44']),
    ).expect(409);
    expect(refused.body.error.code).toBe('SIZE_CONVERSION_CHECKOUT_ACTIVE');
    expect(
      (await prisma.offerVariant.findUniqueOrThrow({ where: { id: v42.id } }))
        .sizeCode,
    ).toBe('EU_42');
    // the order placed (in the size reserved): the reservation no longer holds it
    const placed = await confirmOrder(buyer, held.body.reservation_id).expect(
      201,
    );
    expect(await snapshotOf(placed.body.branch_orders[0].id)).toMatchObject({
      sizeCodeSnapshot: 'EU_42',
    });
    expect((await preview(s, shoe.offerId).expect(200)).body.blockers).toEqual(
      [],
    );

    // another customer's cart line, then the conversion
    const later = await f.account();
    const laterItem = await addToCart(later, s, v42.id);
    const done = await convert(
      s,
      shoe.offerId,
      mappingOf(['EU_42', 'EU_44']),
    ).expect(200);
    expect(done.body).toMatchObject({
      open_carts_kept: 1,
      variant_ids: expect.arrayContaining([v42.id]),
    });

    // the cart: the same line, the same number, now the shoe size
    const cart = await f
      .http()
      .get('/api/v1/cart')
      .set(auth(later.token))
      .expect(200);
    const text = JSON.stringify(cart.body);
    expect(text).toContain(v42.id);
    expect(text).toContain('"size_code":"SHOE_EU_42"');
    expect(text).toContain('"size_label":"42"');
    // ...and it checks out (reserve + confirm, cash on delivery)
    const r2 = await reserve(later, s, laterItem).expect(201);
    const o2 = await confirmOrder(later, r2.body.reservation_id).expect(201);
    expect(await snapshotOf(o2.body.branch_orders[0].id)).toEqual({
      offerVariantId: v42.id,
      sizeCodeSnapshot: 'SHOE_EU_42',
      sizeLabelSnapshot: '42',
    });
    // the past orders are unchanged
    expect(await snapshotOf(before.branchOrderId)).toMatchObject({
      sizeCodeSnapshot: 'EU_42',
      sizeLabelSnapshot: '42',
    });
    expect(await snapshotOf(placed.body.branch_orders[0].id)).toMatchObject({
      sizeCodeSnapshot: 'EU_42',
    });
    // SKUs and barcodes kept
    const now = await prisma.offerVariant.findMany({
      where: { vendorOfferId: shoe.offerId },
      select: {
        id: true,
        sizeCode: true,
        sellerSku: true,
        storeInventoryBarcode: true,
      },
      orderBy: { sizeCode: 'asc' },
    });
    expect(now).toEqual(
      [...shoe.variants]
        .sort((a, b) => a.sizeCode.localeCompare(b.sizeCode))
        .map((v) => ({
          id: v.id,
          sizeCode: `SHOE_${v.sizeCode}`,
          sellerSku: v.sellerSku,
          storeInventoryBarcode: v.storeInventoryBarcode,
        })),
    );
  });

  it('a reservation and a conversion at the same moment: one waits for the other - never a reservation left in the old size on a converted product, never an error', async () => {
    for (let round = 0; round < 4; round += 1) {
      const s = await f.store();
      const shoe = await legacyShoe(s, { sizes: ['EU_40'] });
      const buyer = await f.account();
      const item = await addToCart(buyer, s, shoe.variants[0].id);
      const [res, conv] = await Promise.all([
        reserve(buyer, s, item),
        convert(s, shoe.offerId, mappingOf(['EU_40'])),
      ]);
      expect(res.status).toBe(201);
      expect([200, 409]).toContain(conv.status);
      const size = (
        await prisma.offerVariant.findUniqueOrThrow({
          where: { id: shoe.variants[0].id },
        })
      ).sizeCode;
      if (conv.status === 409) {
        // the reservation came first: refused, nothing changed
        expect(conv.body.error.code).toBe('SIZE_CONVERSION_CHECKOUT_ACTIVE');
        expect(size).toBe('EU_40');
      } else {
        // the conversion came first: the reservation waited and holds the converted version
        expect(size).toBe('SHOE_EU_40');
      }
      const order = await confirmOrder(buyer, res.body.reservation_id).expect(
        201,
      );
      expect(
        (await snapshotOf(order.body.branch_orders[0].id)).sizeCodeSnapshot,
      ).toBe(size);
    }
  });

  it('a size with no shoe size of the same number is never converted (SIZE_CONVERSION_UNMAPPED) - nothing changes', async () => {
    const s = await f.store();
    const shoe = await legacyShoe(s, { sizes: ['EU_46', 'EU_50'] });
    const p = (await preview(s, shoe.offerId).expect(200)).body;
    expect(p).toMatchObject({
      unmapped: ['EU_50'],
      blockers: ['SIZE_CONVERSION_UNMAPPED'],
      can_convert: false,
    });
    expect(
      (await convert(s, shoe.offerId, { EU_46: 'SHOE_EU_46' }).expect(409)).body
        .error.code,
    ).toBe('SIZE_CONVERSION_UNMAPPED');
    expect(
      (
        await prisma.offerVariant.findMany({
          where: { vendorOfferId: shoe.offerId },
          select: { sizeCode: true },
        })
      )
        .map((v) => v.sizeCode)
        .sort(),
    ).toEqual(['EU_46', 'EU_50']);
  });

  it("permissions: only the store's owner (the existing product-edit rule) - a branch employee, another store's owner and a stranger are refused", async () => {
    const s = await f.store();
    const shoe = await legacyShoe(s, { sizes: ['EU_38'] });
    const employee = await f.member(
      s.vendorId,
      await f.account(),
      'BRANCH_EMPLOYEE',
      s.branchA,
    );
    const other = await f.store();
    const stranger = await f.account();
    for (const who of [employee, other.owner, stranger]) {
      await preview(s, shoe.offerId, who.token).expect(403);
      await convert(s, shoe.offerId, mappingOf(['EU_38']), who.token).expect(
        403,
      );
    }
    await f.http().get(base(s, shoe.offerId)).expect(401);
    expect(
      (
        await prisma.offerVariant.findUniqueOrThrow({
          where: { id: shoe.variants[0].id },
        })
      ).sizeCode,
    ).toBe('EU_38');
    // the owner may - still only with the explicit confirmation
    expect(
      (
        await convert(
          s,
          shoe.offerId,
          mappingOf(['EU_38']),
          s.owner.token,
          false,
        ).expect(400)
      ).body.error.code,
    ).toBe('SIZE_CONVERSION_NOT_CONFIRMED');
    await convert(s, shoe.offerId, mappingOf(['EU_38'])).expect(200);
  });

  it('an administrative hold: the owner may convert, the hold stays exactly as it is and the product stays hidden', async () => {
    const s = await f.store();
    const shoe = await legacyShoe(s, { sizes: ['EU_40'] });
    const admin = await f.account('PLATFORM_ADMIN');
    const workspace = await f.enter(admin, { type: 'platform' });
    await f
      .http()
      .post(`/api/v1/admin/offers/${shoe.offerId}/hold`)
      .set({
        ...auth(admin.token),
        'X-Workspace-Token': workspace,
        'Idempotency-Key': f.unique('hold'),
      })
      .send({ action: 'HIDE', reason: 'مراجعة إدارية للمنتج قبل إعادة عرضه' })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const hold = await prisma.offerPlatformHold.findFirstOrThrow({
      where: { vendorOfferId: shoe.offerId },
    });
    const offerBefore = await prisma.vendorOffer.findUniqueOrThrow({
      where: { id: shoe.offerId },
      select: { status: true, archivedAt: true },
    });
    expect((await preview(s, shoe.offerId).expect(200)).body.can_convert).toBe(
      true,
    );
    await convert(s, shoe.offerId, mappingOf(['EU_40'])).expect(200);
    expect(
      (
        await prisma.offerVariant.findUniqueOrThrow({
          where: { id: shoe.variants[0].id },
        })
      ).sizeCode,
    ).toBe('SHOE_EU_40');
    // the hold untouched, the product not republished or shown
    expect(
      await prisma.offerPlatformHold.findUniqueOrThrow({
        where: { id: hold.id },
      }),
    ).toEqual(hold);
    expect(
      await prisma.offerPlatformHold.count({
        where: { vendorOfferId: shoe.offerId, releasedAt: null },
      }),
    ).toBe(1);
    expect(
      await prisma.vendorOffer.findUniqueOrThrow({
        where: { id: shoe.offerId },
        select: { status: true, archivedAt: true },
      }),
    ).toEqual(offerBefore);
    const audit = await prisma.auditLog.findMany({
      where: { entityId: shoe.offerId },
      select: { action: true },
    });
    expect(audit.map((a) => a.action)).toContain(
      'vendor_offer.shoe_sizes_converted',
    );
    expect(
      audit.map((a) => a.action).filter((a) => /release|publish/i.test(a)),
    ).toEqual([]);
  });

  it("kids' footwear: EU 32 and 34 become shoe sizes 32 and 34 (same versions)", async () => {
    const s = await f.store();
    const shoe = await legacyShoe(s, {
      audience: 'KIDS',
      type: 'SANDAL',
      sizes: ['EU_32', 'EU_34'],
    });
    const p = (await preview(s, shoe.offerId).expect(200)).body;
    expect(p.mapping).toEqual([
      { from: 'EU_32', to: 'SHOE_EU_32', label: '32' },
      { from: 'EU_34', to: 'SHOE_EU_34', label: '34' },
    ]);
    await convert(s, shoe.offerId, mappingOf(['EU_32', 'EU_34'])).expect(200);
    const after = await prisma.offerVariant.findMany({
      where: { vendorOfferId: shoe.offerId },
      select: { id: true, sizeCode: true, size: true },
      orderBy: { sizeCode: 'asc' },
    });
    expect(after.map((v) => [v.sizeCode, v.size])).toEqual([
      ['SHOE_EU_32', '32'],
      ['SHOE_EU_34', '34'],
    ]);
    expect(after.map((v) => v.id).sort()).toEqual(
      shoe.variants.map((v) => v.id).sort(),
    );
  });

  it('publishing footwear with a foot-length table: EU shoe sizes (half sizes too), the table stored in those sizes', async () => {
    const s = await f.store();
    const png = await sharp({
      create: {
        width: 40,
        height: 60,
        channels: 3,
        background: { r: 90, g: 60, b: 40 },
      },
    })
      .png()
      .toBuffer();
    const up = await f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/uploads`)
      .set(auth(s.owner.token))
      .attach('file', png, 'a.png')
      .expect(201);
    const sizes = ['SHOE_EU_37_5', 'SHOE_EU_38'];
    const draft = await f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/offer-drafts`)
      .set(auth(s.owner.token))
      .send({
        payload: {
          layout: 5,
          step: 5,
          audience: 'WOMEN',
          product_type: 'SNEAKER',
          category: 'SHOES',
          title_ar: 'حذاء رياضي',
          brand: { mode: 'none' },
          colors: [
            {
              key: 'BLACK',
              family: 'BLACK',
              name_ar: 'أسود',
              images: [up.body.url],
            },
          ],
          size_system: 'SHOE_EU',
          sizes: { BLACK: sizes },
          price: 150,
          stock: {
            [s.branchA]: { 'BLACK|SHOE_EU_37_5': 2, 'BLACK|SHOE_EU_38': 3 },
          },
          measurements: {
            keys: ['FOOT_LENGTH'],
            values: {
              SHOE_EU_37_5: { FOOT_LENGTH: 23.5 },
              SHOE_EU_38: { FOOT_LENGTH: 24 },
            },
          },
        },
      })
      .expect(201);
    const check = await f
      .http()
      .get(
        `/api/v1/vendors/${s.vendorId}/offer-drafts/${draft.body.id}/publish-check`,
      )
      .set(auth(s.owner.token))
      .expect(200);
    expect(check.body.problems).toEqual([]);
    const pub = await f
      .http()
      .post(
        `/api/v1/vendors/${s.vendorId}/offer-drafts/${draft.body.id}/publish`,
      )
      .set(auth(s.owner.token))
      .send({ expected_revision: draft.body.revision })
      .expect(201);
    const offerId = pub.body.offer_id as string;
    const m = await f
      .http()
      .get(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/measurements`)
      .set(auth(s.owner.token))
      .expect(200);
    expect(m.body.allowed_keys).toEqual(['FOOT_LENGTH']);
    expect(m.body.measurements).toEqual({
      keys: ['FOOT_LENGTH'],
      values: {
        SHOE_EU_37_5: { FOOT_LENGTH: 23.5 },
        SHOE_EU_38: { FOOT_LENGTH: 24 },
      },
    });
    expect(
      (
        await prisma.offerVariant.findMany({
          where: { vendorOfferId: offerId },
          select: { sizeCode: true },
        })
      )
        .map((v) => v.sizeCode)
        .sort(),
    ).toEqual(sizes);
  });
});
