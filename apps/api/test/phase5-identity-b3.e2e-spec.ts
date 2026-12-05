import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { AppModule } from './../src/app.module';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { CanonicalProductMergeService } from './../src/matching/canonical-product-merge.service';
import { IdentityEvidenceService } from './../src/matching/identity-evidence.service';
import { PlatformCollectionsService } from './../src/platform-collections/platform-collections.service';
import { SizeGuidesService } from './../src/size-guides/size-guides.service';
import { IdentityGateService } from './../src/matching/identity-gate.service';
import { OfferIdentityService } from './../src/matching/offer-identity.service';
import { OutboxRelayService } from './../src/outbox/outbox-relay.service';
import { PrismaService } from './../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';
import { validGtin } from './helpers/valid-gtin';

/**
 * VIA Phase 5, batch 3 - merge, split, unlink and relink with the data
 * that hangs on a shared product: reviews (the purchase source stays
 * fixed; one review per purchase, counted once), favourites (never lost
 * silently), comparison sets and collections, pending proposals, review
 * candidates and identity requests, and the batch 2 evidence behind each
 * link. Orders, carts, prices and stock never move. A wrong merge can be
 * reverted (compare-and-set: a later change is a declared conflict, never
 * overwritten).
 */
describe('Phase 5 batch 3 - merge / split / unlink with dependent data (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let identity: OfferIdentityService;
  let gate: IdentityGateService;
  const f = tb26Fixtures(() => app);
  const correlationId = 'phase5-b3';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({
            totalHits: 1,
            timeToExpire: 60,
            isBlocked: false,
            timeToBlockExpire: 0,
          }),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
    identity = app.get(OfferIdentityService);
    gate = app.get(IdentityGateService);
    app.get(OutboxRelayService).onModuleDestroy();
  });
  afterAll(async () => {
    await app.close();
  });

  type Store = Awaited<ReturnType<typeof f.store>>;
  type Account = Awaited<ReturnType<typeof f.account>>;
  const code = (body: { code?: string; error?: { code?: string } }) =>
    body.code ?? body.error?.code;
  const details = (body: {
    details?: unknown;
    error?: { details?: unknown };
  }) =>
    (body.details ?? body.error?.details) as {
      kind: string;
      id: string;
      reason: string;
    }[];

  async function brand() {
    return (
      await prisma.brand.create({
        data: { name: f.unique('Brand'), normalizedName: f.unique('b') },
      })
    ).id;
  }

  /** A PUBLISHED model; variants black/M then red/M - two models made this
   * way pair 1:1 in a merge. */
  async function product(
    brandId: string,
    v: { gtin?: string | null }[] = [{}, {}],
  ) {
    const category = await prisma.category.create({
      data: { nameAr: f.unique('فئة'), nameEn: f.unique('C') },
    });
    const name = f.unique('Model');
    const p = await prisma.canonicalProduct.create({
      data: {
        brandId,
        categoryId: category.id,
        modelName: name,
        canonicalNameAr: name,
        canonicalNameEn: name,
        status: 'PUBLISHED',
      },
    });
    const ids: string[] = [];
    for (const [i, x] of v.entries()) {
      const row = await prisma.canonicalProductVariant.create({
        data: {
          canonicalProductId: p.id,
          structuralAttributes: { color: i === 0 ? 'black' : 'red', size: 'M' },
          platformProductBarcode: f.unique('pb'),
          gtin: x.gtin ?? null,
        },
      });
      ids.push(row.id);
    }
    return { id: p.id, variants: ids, name };
  }

  async function shop() {
    const s = await f.store();
    const ws = await f.enter(s.owner, {
      type: 'vendor',
      vendor_id: s.vendorId,
    });
    return { ...s, ws, h: () => f.staffHeaders(s.owner, ws) };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;

  async function offer(s: Store, brandId: string | null) {
    return prisma.vendorOffer.create({
      data: {
        vendorId: s.vendorId,
        titleAr: f.unique('عرض'),
        titleEn: f.unique('Offer'),
        status: 'DRAFT',
        brandId,
      },
    });
  }

  async function variant(
    s: Shop,
    offerId: string,
    identifier?: { type: string; value: string },
  ) {
    const res = await f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants`)
      .set(s.h())
      .send({
        seller_sku: f.unique('sku'),
        base_price: 100,
        ...(identifier
          ? {
              identifier_type: identifier.type,
              identifier_value: identifier.value,
            }
          : {}),
      })
      .expect(201);
    return res.body as {
      id: string;
      match_proposal_status: string;
      proposed_canonical_variant_id: string | null;
    };
  }

  const confirm = (s: Shop, offerId: string, variantId: string) =>
    f
      .http()
      .post(
        `/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants/${variantId}/match-confirmation`,
      )
      .set(s.h())
      .send({ decision: 'confirm' });

  async function admin() {
    const a = await f.account('PLATFORM_ADMIN');
    const ws = await f.enter(a, { type: 'platform' });
    return { a, h: () => f.staffHeaders(a, ws) };
  }
  type Admin = Awaited<ReturnType<typeof admin>>;

  const merge = (h: Admin['h'], loserId: string, survivorId: string) =>
    f
      .http()
      .post(`/api/v1/canonical-products/${loserId}/merge`)
      .set(h())
      .send({ into_canonical_product_id: survivorId });
  const revert = (
    h: Admin['h'],
    mergeId: string,
    reason = 'merged by mistake',
  ) =>
    f
      .http()
      .post(`/api/v1/canonical-products/merges/${mergeId}/revert`)
      .set(h())
      .send({ reason });

  const offerRow = (id: string) =>
    prisma.vendorOffer.findUniqueOrThrow({
      where: { id },
      select: {
        canonicalProductId: true,
        identityTrust: true,
        identityRevision: true,
      },
    });

  /** An offer of a fresh store linked CORROBORATED to `p` through its GTIN (exact link to variant `at`). */
  async function linkedOffer(
    b: string,
    p: { id: string; variants: string[] },
    gtin: string,
    at = 0,
  ) {
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: gtin });
    const res = await confirm(s, o.id, v.id).expect(200);
    expect(res.body.identity_gate).toMatchObject({
      outcome: 'LINKED',
      trust: 'CORROBORATED',
    });
    expect(res.body.canonical_variant_id).toBe(p.variants[at]);
    return { s, o, v };
  }

  /** A classified ACTIVE offer of store `s`, exact-linked to canonical variant `cv` of `productId`, with stock in branch A. */
  async function sellable(
    s: Store,
    productId: string,
    cv: string,
    price = 100,
  ) {
    const o = await prisma.vendorOffer.create({
      data: {
        vendorId: s.vendorId,
        titleAr: 'فستان',
        titleEn: 'Dress',
        status: 'DRAFT',
        taxonomyVersion: 1,
        requiresTaxonomy: true,
        canonicalProductId: productId,
      },
    });
    await prisma.vendorOfferAudience.create({
      data: { vendorId: s.vendorId, vendorOfferId: o.id, audience: 'WOMEN' },
    });
    await prisma.vendorOfferCategory.create({
      data: {
        vendorId: s.vendorId,
        vendorOfferId: o.id,
        categoryCode: 'DRESSES_WOMEN',
      },
    });
    const v = await prisma.offerVariant.create({
      data: {
        vendorId: s.vendorId,
        vendorOfferId: o.id,
        sellerSku: f.unique('sku'),
        storeInventoryBarcode: f.unique('sib'),
        basePrice: price,
        isCombination: true,
        colorCode: 'BLACK',
        sizeCode: 'M',
        canonicalVariantId: cv,
      },
    });
    await prisma.branchStock.create({
      data: {
        vendorId: s.vendorId,
        branchId: s.branchA,
        offerVariantId: v.id,
        quantity: 50,
      },
    });
    await prisma.vendorOffer.update({
      where: { id: o.id },
      data: { status: 'ACTIVE' },
    });
    return { offerId: o.id, variantId: v.id };
  }

  /** `buyer` buys `variantId` from `s` (completed hand-over) and reviews the product. */
  async function boughtAndReviewed(
    buyer: Account,
    s: Shop,
    variantId: string,
    rating: number,
  ) {
    const { itemId } = await f.buy(buyer, s, variantId, {
      by: s.owner,
      workspace: s.ws,
    });
    const res = await f
      .http()
      .post('/api/v1/reviews')
      .set({ ...f.bearer(buyer.token), 'Idempotency-Key': f.unique('rev') })
      .send({
        source_branch_order_item_id: itemId,
        target_type: 'PRODUCT',
        rating,
        body: 'منتج جيد جدًا',
      })
      .expect(201);
    return { itemId, reviewId: res.body.id as string };
  }

  const reviewAggregate = async (productId: string) =>
    (
      await f
        .http()
        .get(`/api/v1/canonical-products/${productId}/reviews`)
        .expect(200)
    ).body.aggregate as { average: number | null; count: number };
  /** The product's card in discovery (its rating as the listings show it). */
  const cardRating = async (p: { id: string; name: string }) => {
    const items = (
      await f
        .http()
        .get('/api/v1/discovery/all')
        .query({ q: p.name })
        .expect(200)
    ).body.items as {
      canonical_product_id: string | null;
      rating: number | null;
      rating_count: number;
    }[];
    const card = items.find((i) => i.canonical_product_id === p.id)!;
    return { average: card.rating, count: card.rating_count };
  };

  /** Orders, carts, prices and stock of these offers - must never move with identity. */
  async function commerce(offerIds: string[]) {
    const variants = await prisma.offerVariant.findMany({
      where: { vendorOfferId: { in: offerIds } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        basePrice: true,
        salePrice: true,
        branchStocks: { select: { quantity: true, reservedQuantity: true } },
      },
    });
    const items = await prisma.branchOrderItem.findMany({
      where: { offerVariantId: { in: variants.map((v) => v.id) } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        canonicalProductIdSnapshot: true,
        unitPrice: true,
        quantity: true,
        titleArSnapshot: true,
      },
    });
    const carts = await prisma.cartItem.findMany({
      where: { offerVariantId: { in: variants.map((v) => v.id) } },
      orderBy: { id: 'asc' },
      select: { id: true, quantity: true },
    });
    return JSON.stringify({ variants, items, carts });
  }

  // ------------------------------------------------------------------ trust

  it("1. a merge keeps the batch 2 trust of every moved link: the merge's own re-check and a later one keep it", async () => {
    const b = await brand();
    const g = validGtin();
    const loser = await product(b, [{ gtin: g }, {}]);
    const survivor = await product(b);
    const { o, v } = await linkedOffer(b, loser, g);
    const { h } = await admin();

    const res = await merge(h, loser.id, survivor.id).expect(200);
    expect(res.body.merge_id).toEqual(expect.any(String));
    expect(await offerRow(o.id)).toMatchObject({
      canonicalProductId: survivor.id,
      identityTrust: 'CORROBORATED',
    });
    // the merge wrote a durable re-check, run right after it committed
    const job = await prisma.identityRecheckJob.findFirstOrThrow({
      where: { vendorOfferId: o.id, cause: 'a catalog merge' },
    });
    expect(job).toMatchObject({ status: 'DONE', outcome: 'UNCHANGED' });

    // the store's GTIN is the loser black variant's - merged into the survivor's black
    expect(
      await gate.reassess(o.id, 'a re-check after the merge', correlationId),
    ).toBe('UNCHANGED');
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap).toMatchObject({
      canonical_product_id: survivor.id,
      identity_trust: 'CORROBORATED',
      variant_links: [
        { offer_variant_id: v.id, canonical_variant_id: survivor.variants[0] },
      ],
    });
    // the decision behind the link was carried as a new row; the original stays on the loser
    const carried = await prisma.identityEvidence.findMany({
      where: {
        vendorOfferId: o.id,
        canonicalProductId: survivor.id,
        kind: 'SELLER_CONFIRM',
      },
    });
    expect(carried).toHaveLength(1);
    expect(carried[0].payload).toMatchObject({
      carried: { by: 'MERGE', from_product_id: loser.id },
    });
    expect(
      await prisma.identityEvidence.count({
        where: {
          vendorOfferId: o.id,
          canonicalProductId: loser.id,
          kind: 'SELLER_CONFIRM',
        },
      }),
    ).toBe(1);
  });

  // ---------------------------------------------------------------- reviews

  it('2. reviews follow a merge and are counted once each; the purchase source never moves; the card and the review page agree; orders, prices and stock are untouched', async () => {
    const b = await brand();
    const loser = await product(b);
    const survivor = await product(b);
    const sa = await shop();
    const sb = await shop();
    const onLoser = await sellable(sa, loser.id, loser.variants[0]);
    const onSurvivor = await sellable(
      sb,
      survivor.id,
      survivor.variants[0],
      90,
    );
    const r1 = await boughtAndReviewed(
      await f.account(),
      sa,
      onLoser.variantId,
      5,
    );
    const deletedBuyer = await f.account();
    const r2 = await boughtAndReviewed(deletedBuyer, sa, onLoser.variantId, 1);
    await f
      .http()
      .delete(`/api/v1/reviews/${r2.reviewId}`)
      .set({
        ...f.bearer(deletedBuyer.token),
        'Idempotency-Key': f.unique('del'),
      })
      .expect(204);
    await boughtAndReviewed(await f.account(), sb, onSurvivor.variantId, 3);
    await boughtAndReviewed(await f.account(), sb, onSurvivor.variantId, 4);
    const lateBuyer = await f.account();
    const late = await f.buy(lateBuyer, sa, onLoser.variantId, {
      by: sa.owner,
      workspace: sa.ws,
    });

    expect(await reviewAggregate(survivor.id)).toEqual({
      average: null,
      count: 2,
    }); // below 3: no average shown
    const before = await commerce([onLoser.offerId, onSurvivor.offerId]);

    const { h } = await admin();
    const res = await merge(h, loser.id, survivor.id).expect(200);
    expect(res.body.moved.reviews).toBe(2); // the visible one and the deleted one (its history moves with it)

    // 5 + 3 + 4, the author-deleted one counted nowhere - the card the same as the page
    expect(await reviewAggregate(survivor.id)).toEqual({
      average: 4,
      count: 3,
    });
    expect(await cardRating(survivor)).toEqual({ average: 4, count: 3 });
    // the purchase source stays the loser - only what it counts for moved
    const line = await prisma.branchOrderItem.findUniqueOrThrow({
      where: { id: r1.itemId },
    });
    expect(line.canonicalProductIdSnapshot).toBe(loser.id);
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r1.reviewId } }))
        .canonicalProductId,
    ).toBe(survivor.id);
    // a review written AFTER the merge for a purchase made as the loser counts for the survivor, once
    await f
      .http()
      .post('/api/v1/reviews')
      .set({ ...f.bearer(lateBuyer.token), 'Idempotency-Key': f.unique('rev') })
      .send({
        source_branch_order_item_id: late.itemId,
        target_type: 'PRODUCT',
        rating: 4,
        body: 'وصل بسرعة',
      })
      .expect(201);
    expect(await reviewAggregate(survivor.id)).toEqual({
      average: 4,
      count: 4,
    });
    const again = await f
      .http()
      .post('/api/v1/reviews')
      .set({ ...f.bearer(lateBuyer.token), 'Idempotency-Key': f.unique('rev') })
      .send({
        source_branch_order_item_id: late.itemId,
        target_type: 'PRODUCT',
        rating: 1,
        body: 'مرة ثانية',
      });
    expect(again.status).toBe(409); // one review per purchase
    expect(
      await prisma.review.count({ where: { canonicalProductId: loser.id } }),
    ).toBe(0);
    expect(await commerce([onLoser.offerId, onSurvivor.offerId])).toBe(before);
  });

  // -------------------------------------------- favourites, sets, collections

  it('3. favourites follow a merge; a customer who favourited both keeps ONE (the earlier date), the duplicate recorded - nothing lost silently; offer favourites never move', async () => {
    const b = await brand();
    const loser = await product(b);
    const survivor = await product(b);
    const sa = await shop();
    const onLoser = await sellable(sa, loser.id, loser.variants[0]);
    await sellable(sa, survivor.id, survivor.variants[0]); // a product is favourited while on sale
    const onlyLoser = await f.account();
    const both = await f.account();
    const fav = (who: Account, body: Record<string, string>) =>
      f
        .http()
        .post('/api/v1/favorites')
        .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('fav') })
        .send(body)
        .expect(201);
    await fav(onlyLoser, {
      target_type: 'PRODUCT',
      canonical_product_id: loser.id,
    });
    await fav(both, { target_type: 'PRODUCT', canonical_product_id: loser.id });
    await new Promise((r) => setTimeout(r, 20));
    await fav(both, {
      target_type: 'PRODUCT',
      canonical_product_id: survivor.id,
    });
    await fav(both, {
      target_type: 'OFFER',
      offer_variant_id: onLoser.variantId,
    });
    const earlier = (
      await prisma.favorite.findFirstOrThrow({
        where: { userId: both.userId, canonicalProductId: loser.id },
      })
    ).createdAt;

    const { h } = await admin();
    const res = await merge(h, loser.id, survivor.id).expect(200);
    expect(res.body.moved).toMatchObject({
      favorites: 1,
      favorites_merged_duplicates: 1,
    });

    const list = async (who: Account) =>
      (
        await f
          .http()
          .get('/api/v1/favorites')
          .set(f.bearer(who.token))
          .expect(200)
      ).body as {
        target_type: string;
        canonical_product_id: string | null;
        offer_variant_id: string | null;
      }[];
    expect((await list(onlyLoser)).map((x) => x.canonical_product_id)).toEqual([
      survivor.id,
    ]);
    const mine = await list(both);
    expect(
      mine
        .filter((x) => x.target_type === 'PRODUCT')
        .map((x) => x.canonical_product_id),
    ).toEqual([survivor.id]);
    expect(mine.find((x) => x.target_type === 'OFFER')).toMatchObject({
      offer_variant_id: onLoser.variantId,
    });
    const kept = await prisma.favorite.findFirstOrThrow({
      where: { userId: both.userId, canonicalProductId: survivor.id },
    });
    expect(kept.createdAt.toISOString()).toBe(earlier.toISOString());
    // recorded, with everything needed to restore it
    const m = (
      await f
        .http()
        .get(`/api/v1/canonical-products/merges/${res.body.merge_id}`)
        .set(h())
        .expect(200)
    ).body;
    expect(m.manifest.favorites_merged).toEqual([
      expect.objectContaining({
        removed: expect.objectContaining({
          user_id: both.userId,
          created_at: earlier.toISOString(),
        }),
        kept_id: kept.id,
      }),
    ]);
    expect(
      await prisma.favorite.count({ where: { canonicalProductId: loser.id } }),
    ).toBe(0);
  });

  it('4. comparison sets and collections follow a merge; a set / collection holding both keeps one item, recorded', async () => {
    const b = await brand();
    const loser = await product(b);
    const survivor = await product(b);
    const sa = await shop();
    await sellable(sa, loser.id, loser.variants[0]);
    await sellable(sa, survivor.id, survivor.variants[0]);
    const shopper = await f.account();
    const newSet = async (ids: string[]) =>
      (
        await f
          .http()
          .post('/api/v1/customers/me/comparison-sets')
          .set({
            ...f.bearer(shopper.token),
            'Idempotency-Key': f.unique('set'),
          })
          .send({ canonical_product_ids: ids })
          .expect(201)
      ).body.id as string;
    const onlyLoser = await newSet([loser.id]);
    const withBoth = await newSet([loser.id, survivor.id]);
    const { a, h } = await admin();
    const collection = await prisma.platformCollection.create({
      data: {
        slug: f.unique('col'),
        titleAr: 'مختارات',
        titleEn: 'Picks',
        sortOrder: 0,
        createdById: a.userId,
      },
    });
    await prisma.platformCollectionItem.createMany({
      data: [
        {
          collectionId: collection.id,
          canonicalProductId: loser.id,
          sortOrder: 0,
          addedById: a.userId,
        },
        {
          collectionId: collection.id,
          canonicalProductId: survivor.id,
          sortOrder: 1,
          addedById: a.userId,
        },
      ],
    });

    const res = await merge(h, loser.id, survivor.id).expect(200);
    expect(res.body.moved).toMatchObject({
      comparison_items: 1,
      comparison_items_merged_duplicates: 1,
      collection_items_merged_duplicates: 1,
    });
    const items = async (setId: string) =>
      (
        await prisma.comparisonSetItem.findMany({
          where: { comparisonSetId: setId },
        })
      ).map((i) => i.canonicalProductId);
    expect(await items(onlyLoser)).toEqual([survivor.id]);
    expect(await items(withBoth)).toEqual([survivor.id]);
    expect(
      (
        await prisma.platformCollectionItem.findMany({
          where: { collectionId: collection.id },
        })
      ).map((i) => i.canonicalProductId),
    ).toEqual([survivor.id]);
  });

  // ------------------------------------------------ pending store decisions

  it('5. pending decisions follow a merge: a proposal and a review candidate ask about the survivor twin, a pending identity request moves; confirming then links to the survivor', async () => {
    const b = await brand();
    const g = validGtin();
    const loser = await product(b, [{ gtin: g }, {}]);
    const survivor = await product(b);
    // a proposal (not confirmed yet) on the loser's black
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    expect(v.proposed_canonical_variant_id).toBe(loser.variants[0]);
    // a review candidate on the loser's red for another variant of it
    const w = await variant(s, o.id);
    const candidate = await prisma.matchReviewCandidate.create({
      data: {
        vendorId: s.vendorId,
        offerVariantId: w.id,
        canonicalVariantId: loser.variants[1],
        score: 0.6,
      },
    });
    // a pending identity request on the loser (a similarity approval waiting for the admin)
    const s2 = await shop();
    const o2 = await offer(s2, b);
    const w2 = await variant(s2, o2.id);
    const c2 = await prisma.matchReviewCandidate.create({
      data: {
        vendorId: s2.vendorId,
        offerVariantId: w2.id,
        canonicalVariantId: loser.variants[1],
        score: 0.6,
      },
    });
    await f
      .http()
      .post(
        `/api/v1/vendors/${s2.vendorId}/offers/${o2.id}/variants/${w2.id}/match-review/candidates/${c2.id}/decision`,
      )
      .set(s2.h())
      .send({ decision: 'approve' })
      .expect(200);
    const request = await prisma.identityVerificationRequest.findFirstOrThrow({
      where: { vendorOfferId: o2.id, status: 'PENDING' },
    });
    expect(request.canonicalProductId).toBe(loser.id);

    const { h } = await admin();
    const res = await merge(h, loser.id, survivor.id).expect(200);
    expect(res.body.moved).toMatchObject({
      pending_proposals: 1,
      review_candidates: 1,
      identity_requests: 1,
    });
    expect(
      (await prisma.offerVariant.findUniqueOrThrow({ where: { id: v.id } }))
        .proposedCanonicalVariantId,
    ).toBe(survivor.variants[0]);
    expect(
      (
        await prisma.matchReviewCandidate.findUniqueOrThrow({
          where: { id: candidate.id },
        })
      ).canonicalVariantId,
    ).toBe(survivor.variants[1]);
    const moved = await prisma.identityVerificationRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(moved).toMatchObject({
      canonicalProductId: survivor.id,
      status: 'PENDING',
    });
    expect(moved.variantLinks).toEqual([
      { offer_variant_id: w2.id, canonical_variant_id: survivor.variants[1] },
    ]);

    // the store confirms the moved proposal: the loser's GTIN is strong evidence for the survivor twin
    const ok = await confirm(s, o.id, v.id).expect(200);
    expect(ok.body.identity_gate).toMatchObject({
      outcome: 'LINKED',
      trust: 'CORROBORATED',
    });
    expect(await offerRow(o.id)).toMatchObject({
      canonicalProductId: survivor.id,
    });
    // the admin approves the moved request: linked to the survivor
    await f
      .http()
      .post(`/api/v1/platform/identity/requests/${request.id}/approve`)
      .set(h())
      .send({ inspection_note: 'same model after the merge' })
      .expect(200);
    expect(await offerRow(o2.id)).toMatchObject({
      canonicalProductId: survivor.id,
      identityTrust: 'VERIFIED',
    });
  });

  // ------------------------------------------------------------------ split

  it('6. split: the moved offer keeps its trust (re-check keeps it); reviews and product favourites stay with the source (the purchase source is pinned)', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{}, { gtin: g }]);
    const { o, v } = await linkedOffer(b, p, g, 1);
    const sa = await shop();
    const onBlack = await sellable(sa, p.id, p.variants[0]);
    const r = await boughtAndReviewed(
      await f.account(),
      sa,
      onBlack.variantId,
      5,
    );
    const fan = await f.account();
    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(fan.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'PRODUCT', canonical_product_id: p.id })
      .expect(201);
    const category = await prisma.category.create({
      data: { nameAr: f.unique('فئة'), nameEn: f.unique('C') },
    });
    const { h } = await admin();

    const res = await f
      .http()
      .post(`/api/v1/canonical-products/${p.id}/split`)
      .set(h())
      .send({
        variant_ids: [p.variants[1]],
        brand_id: b,
        category_id: category.id,
        model_name: f.unique('Split'),
      })
      .expect(200);
    const n = res.body.new_product_id as string;
    expect(res.body.moved_vendor_offer_ids).toEqual([o.id]);
    expect(await offerRow(o.id)).toMatchObject({
      canonicalProductId: n,
      identityTrust: 'CORROBORATED',
    });
    expect(
      await gate.reassess(o.id, 'a re-check after the split', correlationId),
    ).toBe('UNCHANGED');
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap.variant_links).toEqual([
      { offer_variant_id: v.id, canonical_variant_id: p.variants[1] },
    ]);
    // reviews and product favourites stay where the purchase / the intent was
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r.reviewId } }))
        .canonicalProductId,
    ).toBe(p.id);
    expect(
      await prisma.favorite.count({
        where: { userId: fan.userId, canonicalProductId: p.id },
      }),
    ).toBe(1);
  });

  // --------------------------------------------------------- unlink / relink

  it('7. unlink and relink: a review stays with the product it was bought as; product favourites do not move; an offer favourite follows the offer', async () => {
    const b = await brand();
    const p = await product(b);
    const q = await product(b);
    const sa = await shop();
    const sold = await sellable(sa, p.id, p.variants[0]);
    const buyer = await f.account();
    const r = await boughtAndReviewed(buyer, sa, sold.variantId, 5);
    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(buyer.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'PRODUCT', canonical_product_id: p.id })
      .expect(201);
    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(buyer.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'OFFER', offer_variant_id: sold.variantId })
      .expect(201);
    const before = await commerce([sold.offerId]);
    const { h } = await admin();

    await f
      .http()
      .delete(`/api/v1/platform/identity/offers/${sold.offerId}/link`)
      .set(h())
      .send({ reason: 'a wrong match' })
      .expect(200);
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${sold.offerId}/link`)
      .set(h())
      .send({
        canonical_product_id: q.id,
        reason: 'the right model',
        inspection_note: 'checked the label and photos',
      })
      .expect(200);
    expect(await offerRow(sold.offerId)).toMatchObject({
      canonicalProductId: q.id,
    });
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r.reviewId } }))
        .canonicalProductId,
    ).toBe(p.id);
    expect(
      (
        await prisma.branchOrderItem.findUniqueOrThrow({
          where: { id: r.itemId },
        })
      ).canonicalProductIdSnapshot,
    ).toBe(p.id);
    // the product favourite stays on p (kept; the list shows it again once p is on sale again)
    expect(
      await prisma.favorite.count({
        where: {
          userId: buyer.userId,
          targetType: 'PRODUCT',
          canonicalProductId: p.id,
        },
      }),
    ).toBe(1);
    const favs = (
      await f
        .http()
        .get('/api/v1/favorites')
        .set(f.bearer(buyer.token))
        .expect(200)
    ).body as { target_type: string; canonical_product_id: string | null }[];
    expect(
      favs.find((x) => x.target_type === 'OFFER')?.canonical_product_id,
    ).toBe(q.id);
    expect(await commerce([sold.offerId])).toBe(before);
  });

  // ----------------------------------------------------------------- revert

  it("8. a wrong merge is reverted whole: offers, links, trust, reviews, favourites (the duplicate recreated), sets and collections go back; a customer's later removal is respected", async () => {
    const b = await brand();
    const g = validGtin();
    const loser = await product(b, [{ gtin: g }, {}]);
    const survivor = await product(b);
    const { o } = await linkedOffer(b, loser, g);
    const sa = await shop();
    const sold = await sellable(sa, loser.id, loser.variants[1]);
    await sellable(sa, survivor.id, survivor.variants[0]); // a product is favourited while on sale
    const r = await boughtAndReviewed(await f.account(), sa, sold.variantId, 5);
    const both = await f.account();
    const leaver = await f.account();
    const fav = (who: Account, id: string) =>
      f
        .http()
        .post('/api/v1/favorites')
        .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('fav') })
        .send({ target_type: 'PRODUCT', canonical_product_id: id })
        .expect(201);
    await fav(both, loser.id);
    await fav(both, survivor.id);
    await fav(leaver, loser.id);
    const bothLoserFav = await prisma.favorite.findFirstOrThrow({
      where: { userId: both.userId, canonicalProductId: loser.id },
    });
    const bothSurvivorFav = await prisma.favorite.findFirstOrThrow({
      where: { userId: both.userId, canonicalProductId: survivor.id },
    });
    const offerBefore = await offerRow(o.id);
    const before = await commerce([sold.offerId, o.id]);
    const { h } = await admin();

    const merged = await merge(h, loser.id, survivor.id).expect(200);
    const mergeId = merged.body.merge_id as string;
    // the leaver removes their (moved) favourite after the merge
    const leaverFav = await prisma.favorite.findFirstOrThrow({
      where: { userId: leaver.userId },
    });
    await f
      .http()
      .delete(`/api/v1/favorites/${leaverFav.id}`)
      .set({ ...f.bearer(leaver.token), 'Idempotency-Key': f.unique('unfav') })
      .expect(200);

    const res = await revert(h, mergeId).expect(200);
    expect(res.body).toMatchObject({
      status: 'REVERTED',
      loser_id: loser.id,
      survivor_id: survivor.id,
    });
    expect(res.body.skipped).toEqual([
      expect.objectContaining({ kind: 'favorite', id: leaverFav.id }),
    ]);

    // the catalog is back
    expect(
      await prisma.canonicalProduct.findUniqueOrThrow({
        where: { id: loser.id },
      }),
    ).toMatchObject({ status: 'PUBLISHED', mergedIntoId: null });
    expect(
      await prisma.canonicalProductVariant.count({
        where: {
          id: { in: loser.variants },
          mergedIntoVariantId: { not: null },
        },
      }),
    ).toBe(0);
    // the links and their trust are back (the carried evidence is invalidated; the original in force)
    expect(await offerRow(o.id)).toMatchObject({
      canonicalProductId: loser.id,
      identityTrust: offerBefore.identityTrust,
    });
    expect(await offerRow(sold.offerId)).toMatchObject({
      canonicalProductId: loser.id,
    });
    expect(
      (
        await prisma.offerVariant.findFirstOrThrow({
          where: { vendorOfferId: sold.offerId },
        })
      ).canonicalVariantId,
    ).toBe(loser.variants[1]);
    const inForceOnSurvivor = await prisma.identityEvidence.count({
      where: {
        vendorOfferId: o.id,
        canonicalProductId: survivor.id,
        kind: 'SELLER_CONFIRM',
        invalidatedBy: { is: null },
      },
    });
    expect(inForceOnSurvivor).toBe(0);
    expect(
      await gate.reassess(o.id, 'a re-check after the revert', correlationId),
    ).toBe('UNCHANGED');
    // reviews, favourites (the duplicate recreated with its own id and date) are back
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r.reviewId } }))
        .canonicalProductId,
    ).toBe(loser.id);
    expect(
      await prisma.favorite.findUniqueOrThrow({
        where: { id: bothLoserFav.id },
      }),
    ).toMatchObject({
      canonicalProductId: loser.id,
      createdAt: bothLoserFav.createdAt,
    });
    expect(
      (
        await prisma.favorite.findUniqueOrThrow({
          where: { id: bothSurvivorFav.id },
        })
      ).createdAt,
    ).toEqual(bothSurvivorFav.createdAt);
    expect(
      await prisma.favorite.count({ where: { userId: leaver.userId } }),
    ).toBe(0); // their removal stands
    expect(await commerce([sold.offerId, o.id])).toBe(before);
    // recorded, and not twice
    expect(
      (
        await prisma.canonicalProductMerge.findUniqueOrThrow({
          where: { id: mergeId },
        })
      ).status,
    ).toBe('REVERTED');
    const twice = await revert(h, mergeId).expect(409);
    expect(code(twice.body)).toBe('MERGE_ALREADY_REVERTED');
  });

  it('9. a revert after a newer identity decision is a DECLARED conflict: nothing is written, the conflict is listed and audited', async () => {
    const b = await brand();
    const g = validGtin();
    const loser = await product(b, [{ gtin: g }, {}]);
    const survivor = await product(b);
    const { o } = await linkedOffer(b, loser, g);
    const sa = await shop();
    const sold = await sellable(sa, loser.id, loser.variants[1]);
    const r = await boughtAndReviewed(await f.account(), sa, sold.variantId, 5);
    const { h } = await admin();
    const merged = await merge(h, loser.id, survivor.id).expect(200);
    // a newer decision: the admin ends one moved link
    await f
      .http()
      .delete(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ reason: 'checked again' })
      .expect(200);
    const offerAfter = await offerRow(o.id);

    const res = await revert(h, merged.body.merge_id).expect(409);
    expect(code(res.body)).toBe('MERGE_REVERT_CONFLICT');
    expect(details(res.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'offer', id: o.id }),
      ]),
    );
    expect(
      details(res.body).every((c) => ['offer', 'exact_link'].includes(c.kind)),
    ).toBe(true);
    // nothing moved back
    expect(
      await prisma.canonicalProduct.findUniqueOrThrow({
        where: { id: loser.id },
      }),
    ).toMatchObject({ status: 'MERGED', mergedIntoId: survivor.id });
    expect(await offerRow(o.id)).toEqual(offerAfter);
    expect(await offerRow(sold.offerId)).toMatchObject({
      canonicalProductId: survivor.id,
    });
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r.reviewId } }))
        .canonicalProductId,
    ).toBe(survivor.id);
    expect(
      (
        await prisma.canonicalProductMerge.findUniqueOrThrow({
          where: { id: merged.body.merge_id },
        })
      ).status,
    ).toBe('APPLIED');
    expect(
      await prisma.auditLog.count({
        where: {
          action: 'canonical_product.merge_revert_conflict',
          entityId: merged.body.merge_id,
        },
      }),
    ).toBe(1);
  });

  // ---------------------------------------------------- failure / concurrency

  it('10. a merge failing half-way changes nothing (one transaction): no record, nothing moved', async () => {
    const b = await brand();
    const loser = await product(b);
    const survivor = await product(b);
    const sa = await shop();
    const sold = await sellable(sa, loser.id, loser.variants[0]);
    const r = await boughtAndReviewed(await f.account(), sa, sold.variantId, 5);
    const fan = await f.account();
    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(fan.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'PRODUCT', canonical_product_id: loser.id })
      .expect(201);
    const { h } = await admin();
    const svc = app.get(CanonicalProductMergeService) as unknown as {
      moveComparisonItems: () => Promise<void>;
    };
    const spy = jest
      .spyOn(svc, 'moveComparisonItems')
      .mockRejectedValueOnce(new Error('simulated failure half-way'));
    const res = await merge(h, loser.id, survivor.id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(
      await prisma.canonicalProduct.findUniqueOrThrow({
        where: { id: loser.id },
      }),
    ).toMatchObject({ status: 'PUBLISHED', mergedIntoId: null });
    expect(await offerRow(sold.offerId)).toMatchObject({
      canonicalProductId: loser.id,
    });
    expect(
      (await prisma.review.findUniqueOrThrow({ where: { id: r.reviewId } }))
        .canonicalProductId,
    ).toBe(loser.id);
    expect(
      await prisma.favorite.count({
        where: { userId: fan.userId, canonicalProductId: loser.id },
      }),
    ).toBe(1);
    expect(
      await prisma.canonicalProductMerge.count({
        where: { loserId: loser.id },
      }),
    ).toBe(0);
  });

  it('11. favourites and comparison items added while a merge runs never land on the merged product; two reverts at once restore it once', async () => {
    const b = await brand();
    const loser = await product(b);
    const survivor = await product(b);
    const sa = await shop();
    await sellable(sa, loser.id, loser.variants[0]);
    await sellable(sa, survivor.id, survivor.variants[0]);
    const fans = await Promise.all([1, 2, 3, 4].map(() => f.account()));
    const { h } = await admin();

    const [mergeRes, ...adds] = await Promise.all([
      merge(h, loser.id, survivor.id),
      ...fans.map((who) =>
        f
          .http()
          .post('/api/v1/favorites')
          .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('fav') })
          .send({ target_type: 'PRODUCT', canonical_product_id: loser.id }),
      ),
      ...fans.map((who) =>
        f
          .http()
          .post('/api/v1/customers/me/comparison-sets')
          .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('set') })
          .send({ canonical_product_ids: [loser.id] }),
      ),
    ]);
    expect(mergeRes.status).toBe(200);
    for (const a of adds) expect([201, 404]).toContain(a.status); // before the merge (then moved) or refused after it
    expect(
      await prisma.favorite.count({ where: { canonicalProductId: loser.id } }),
    ).toBe(0);
    expect(
      await prisma.comparisonSetItem.count({
        where: { canonicalProductId: loser.id },
      }),
    ).toBe(0);
    const added = adds
      .slice(0, fans.length)
      .filter((a) => a.status === 201).length;
    expect(
      await prisma.favorite.count({
        where: {
          canonicalProductId: survivor.id,
          userId: { in: fans.map((x) => x.userId) },
        },
      }),
    ).toBe(added);

    const [one, two] = await Promise.all([
      revert(h, mergeRes.body.merge_id),
      revert(h, mergeRes.body.merge_id),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect(
      await prisma.canonicalProduct.findUniqueOrThrow({
        where: { id: loser.id },
      }),
    ).toMatchObject({ status: 'PUBLISHED', mergedIntoId: null });
    expect(
      await prisma.favorite.count({
        where: {
          canonicalProductId: loser.id,
          userId: { in: fans.map((x) => x.userId) },
        },
      }),
    ).toBe(added);
  });

  // ================================================ merge revert (review fixes)

  /** Two published models of one brand, each on sale; one offer linked CORROBORATED to the loser through its GTIN. */
  async function pairOnSale() {
    const b = await brand();
    const g = validGtin();
    const loser = await product(b, [{ gtin: g }, {}]);
    const survivor = await product(b);
    const linked = await linkedOffer(b, loser, g);
    const sa = await shop();
    const onLoser = await sellable(sa, loser.id, loser.variants[1]);
    const onSurvivor = await sellable(sa, survivor.id, survivor.variants[0]);
    return { b, loser, survivor, linked, sa, onLoser, onSurvivor };
  }
  type Pair = Awaited<ReturnType<typeof pairOnSale>>;
  const report = (who: Account, offerVariantId: string) =>
    f
      .http()
      .post('/api/v1/me/match-reports')
      .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('rep') })
      .send({ offer_variant_id: offerVariantId, note: 'not the same item' });
  const favAdd = (who: Account, productId: string) =>
    f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'PRODUCT', canonical_product_id: productId });
  const favRemove = (who: Account, favoriteId: string) =>
    f
      .http()
      .delete(`/api/v1/favorites/${favoriteId}`)
      .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('unfav') });
  const favOf = (who: Account) =>
    prisma.favorite.findMany({
      where: { userId: who.userId, targetType: 'PRODUCT' },
      orderBy: { createdAt: 'asc' },
    });
  const setNew = async (who: Account, ids: string[]) =>
    (
      await f
        .http()
        .post('/api/v1/customers/me/comparison-sets')
        .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('set') })
        .send({ canonical_product_ids: ids })
        .expect(201)
    ).body.id as string;
  const setAdd = (who: Account, setId: string, productId: string) =>
    f
      .http()
      .post(`/api/v1/customers/me/comparison-sets/${setId}/items`)
      .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('si') })
      .send({ canonical_product_id: productId });
  const setRemove = (who: Account, setId: string, productId: string) =>
    f
      .http()
      .delete(
        `/api/v1/customers/me/comparison-sets/${setId}/items/${productId}`,
      )
      .set({ ...f.bearer(who.token), 'Idempotency-Key': f.unique('sr') });
  const setItems = async (setId: string) =>
    (
      await prisma.comparisonSetItem.findMany({
        where: { comparisonSetId: setId },
        orderBy: { canonicalProductId: 'asc' },
      })
    ).map((i) => i.canonicalProductId);
  /** A product size guide of `productId`: version 1 PUBLISHED (immutable) and version 2 a DRAFT, each with one measurement / row / cell. */
  async function guideOf(productId: string, adminId: string) {
    const g = await prisma.sizeGuide.create({
      data: {
        code: f
          .unique('sg')
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-'),
        nameAr: 'دليل',
        nameEn: 'Guide',
        kind: 'PRODUCT',
        canonicalProductId: productId,
        createdById: adminId,
      },
    });
    const content = async (versionId: string) => {
      const m = await prisma.sizeGuideMeasurement.create({
        data: { versionId, key: 'CHEST', isRange: false, sortOrder: 0 },
      });
      const row = await prisma.sizeGuideRow.create({
        data: { versionId, sizeCode: 'M', sortOrder: 0 },
      });
      const cell = await prisma.sizeGuideCell.create({
        data: { rowId: row.id, measurementId: m.id, minTenths: 960 },
      });
      return { rowId: row.id, cellId: cell.id };
    };
    const v1 = await prisma.sizeGuideVersion.create({
      data: { guideId: g.id, version: 1, status: 'DRAFT' },
    });
    await content(v1.id);
    await prisma.sizeGuideVersion.update({
      where: { id: v1.id },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        publishedById: adminId,
      },
    });
    const v2 = await prisma.sizeGuideVersion.create({
      data: { guideId: g.id, version: 2, status: 'DRAFT' },
    });
    const draft = await content(v2.id);
    return {
      guideId: g.id,
      versionId: v1.id,
      draftVersionId: v2.id,
      rowId: draft.rowId,
      cellId: draft.cellId,
    };
  }
  /** The state of everything a revert would touch - equal before and after a refused revert. */
  async function mergedState(p: Pair, extraOffers: string[] = []) {
    const offers = await prisma.vendorOffer.findMany({
      where: {
        id: {
          in: [
            p.linked.o.id,
            p.onLoser.offerId,
            p.onSurvivor.offerId,
            ...extraOffers,
          ],
        },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        canonicalProductId: true,
        identityTrust: true,
        identityRevision: true,
      },
    });
    const products = await prisma.canonicalProduct.findMany({
      where: { id: { in: [p.loser.id, p.survivor.id] } },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, mergedIntoId: true },
    });
    const variants = await prisma.canonicalProductVariant.findMany({
      where: { id: { in: p.loser.variants } },
      orderBy: { id: 'asc' },
      select: { id: true, mergedIntoVariantId: true },
    });
    const favourites = await prisma.favorite.findMany({
      where: { canonicalProductId: { in: [p.loser.id, p.survivor.id] } },
      orderBy: { id: 'asc' },
    });
    const reviews = await prisma.review.findMany({
      where: { canonicalProductId: { in: [p.loser.id, p.survivor.id] } },
      orderBy: { id: 'asc' },
      select: { id: true, canonicalProductId: true },
    });
    const guides = await prisma.sizeGuide.findMany({
      where: { canonicalProductId: { in: [p.loser.id, p.survivor.id] } },
      orderBy: { id: 'asc' },
      select: { id: true, canonicalProductId: true, nameAr: true },
    });
    return JSON.stringify({
      offers,
      products,
      variants,
      favourites,
      reviews,
      guides,
    });
  }

  it('12. a shopper report after the merge (evidence + an admin request on the survivor, the revision unchanged) refuses the revert whole; nothing moves back', async () => {
    const p = await pairOnSale();
    const { h } = await admin();
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
    const revisionAfterMerge = (await offerRow(p.linked.o.id)).identityRevision;
    const rep = await report(await f.account(), p.linked.v.id).expect(201);
    expect(rep.body.identity_escalation).toBe('RECORDED');
    expect((await offerRow(p.linked.o.id)).identityRevision).toBe(
      revisionAfterMerge,
    ); // the revision alone would not show it
    const before = await mergedState(p);

    const res = await revert(h, merged.body.merge_id).expect(409);
    expect(code(res.body)).toBe('MERGE_REVERT_CONFLICT');
    const kinds = details(res.body).map((c) => c.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'identity_evidence',
        'identity_request',
        'match_report',
      ]),
    );
    expect(await mergedState(p)).toBe(before);
    expect(
      (
        await prisma.canonicalProductMerge.findUniqueOrThrow({
          where: { id: merged.body.merge_id },
        })
      ).status,
    ).toBe('APPLIED');
  });

  it('13. a shopper report whose escalation is still pending (its job FAILED, to be retried) refuses the revert', async () => {
    const p = await pairOnSale();
    const { h } = await admin();
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
    const spy = jest
      .spyOn(gate, 'recordReport')
      .mockRejectedValueOnce(new Error('simulated escalation failure'));
    const rep = await report(await f.account(), p.linked.v.id).expect(201);
    spy.mockRestore();
    expect(rep.body.identity_escalation).toBe('RETRYING');
    const before = await mergedState(p);

    const res = await revert(h, merged.body.merge_id).expect(409);
    expect(details(res.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'identity_job' }),
      ]),
    );
    expect(await mergedState(p)).toBe(before);
  });

  it('14. a report racing the revert: either the revert wins (the report then records nothing on the survivor) or the report wins (the revert is refused) - never both', async () => {
    for (let round = 0; round < 3; round += 1) {
      const p = await pairOnSale();
      const { h } = await admin();
      const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
      const shopper = await f.account();
      const [rv, rp] = await Promise.all([
        revert(h, merged.body.merge_id),
        report(shopper, p.linked.v.id),
      ]);
      expect([200, 409]).toContain(rv.status);
      expect([201, 409]).toContain(rp.status);
      const reportEvidenceOnSurvivor = await prisma.identityEvidence.count({
        where: {
          vendorOfferId: p.linked.o.id,
          canonicalProductId: p.survivor.id,
          kind: 'REPORT',
          invalidatedBy: { is: null },
        },
      });
      if (rv.status === 200) {
        expect(await offerRow(p.linked.o.id)).toMatchObject({
          canonicalProductId: p.loser.id,
        });
        expect(reportEvidenceOnSurvivor).toBe(0);
        if (rp.status === 201)
          expect(['STALE_LINK', 'NOT_LINKED', 'QUEUED', 'RETRYING']).toContain(
            rp.body.identity_escalation,
          );
      } else {
        expect(code(rv.body)).toBe('MERGE_REVERT_CONFLICT');
        expect(await offerRow(p.linked.o.id)).toMatchObject({
          canonicalProductId: p.survivor.id,
        });
        expect(
          (
            await prisma.canonicalProduct.findUniqueOrThrow({
              where: { id: p.loser.id },
            })
          ).status,
        ).toBe('MERGED');
      }
    }
  });

  it('15. favourites: the revert respects what customers did after the merge - a removed (merged) favourite and its duplicate are not brought back, removed-and-re-added stays as left, new ones stay; nothing is duplicated', async () => {
    const p = await pairOnSale();
    const [untouched, removedKept, readded, removedMoved, newcomer] =
      await Promise.all([1, 2, 3, 4, 5].map(() => f.account()));
    for (const who of [untouched, removedKept, readded]) {
      await favAdd(who, p.loser.id).expect(201);
      await favAdd(who, p.survivor.id).expect(201);
    }
    await favAdd(removedMoved, p.loser.id).expect(201);
    const untouchedBefore = await favOf(untouched);
    const { h } = await admin();
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);

    const [rk] = await favOf(removedKept);
    await favRemove(removedKept, rk.id).expect(200);
    const [ra] = await favOf(readded);
    await favRemove(readded, ra.id).expect(200);
    await favAdd(readded, p.survivor.id).expect(201);
    const [rm] = await favOf(removedMoved);
    await favRemove(removedMoved, rm.id).expect(200);
    await favAdd(newcomer, p.survivor.id).expect(201);

    const res = await revert(h, merged.body.merge_id).expect(200);
    const skipped = res.body.skipped as {
      kind: string;
      id: string;
      reason: string;
    }[];
    // nobody's removal is undone, nothing is invented
    expect(
      (await favOf(untouched)).map((x) => [
        x.id,
        x.canonicalProductId,
        x.createdAt.toISOString(),
      ]),
    ).toEqual(
      untouchedBefore.map((x) => [
        x.id,
        x.canonicalProductId,
        x.createdAt.toISOString(),
      ]),
    );
    expect(await favOf(removedKept)).toEqual([]);
    expect((await favOf(readded)).map((x) => x.canonicalProductId)).toEqual([
      p.survivor.id,
    ]);
    expect(await favOf(removedMoved)).toEqual([]);
    expect((await favOf(newcomer)).map((x) => x.canonicalProductId)).toEqual([
      p.survivor.id,
    ]);
    expect(
      skipped.filter((x) => x.kind === 'favorite').map((x) => x.reason),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('removed by the customer'),
      ]),
    );
    expect(skipped.filter((x) => x.kind === 'favorite')).toHaveLength(3);
  });

  it('16. comparison sets: the same - a removed item and its duplicate are not brought back, removed-and-re-added stays, a set made after the merge stays; nothing is duplicated', async () => {
    const p = await pairOnSale();
    const who = await f.account();
    const untouched = await setNew(who, [p.loser.id, p.survivor.id]);
    const removedKept = await setNew(who, [p.loser.id, p.survivor.id]);
    const readded = await setNew(who, [p.loser.id, p.survivor.id]);
    const removedMoved = await setNew(who, [p.loser.id]);
    const { h } = await admin();
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);

    await setRemove(who, removedKept, p.survivor.id).expect(200);
    await setRemove(who, readded, p.survivor.id).expect(200);
    await setAdd(who, readded, p.survivor.id).expect(201);
    await setRemove(who, removedMoved, p.survivor.id).expect(200);
    const after = await setNew(who, [p.survivor.id]);

    const res = await revert(h, merged.body.merge_id).expect(200);
    expect(await setItems(untouched)).toEqual(
      [p.loser.id, p.survivor.id].sort(),
    );
    expect(await setItems(removedKept)).toEqual([]);
    expect(await setItems(readded)).toEqual([p.survivor.id]);
    expect(await setItems(removedMoved)).toEqual([]);
    expect(await setItems(after)).toEqual([p.survivor.id]);
    const skipped = (res.body.skipped as { kind: string }[]).filter(
      (x) => x.kind === 'comparison_item',
    );
    expect(skipped).toHaveLength(3);
  });

  it('17. collections: an admin edit after the merge is respected (left as the admin made it); without one, both items come back', async () => {
    const p = await pairOnSale();
    const { a, h } = await admin();
    const collections = app.get(PlatformCollectionsService);
    const col = async (ids: string[]) => {
      const c = await prisma.platformCollection.create({
        data: {
          slug: f.unique('col'),
          titleAr: 'مختارات',
          titleEn: 'Picks',
          sortOrder: 0,
          createdById: a.userId,
        },
      });
      await prisma.platformCollectionItem.createMany({
        data: ids.map((canonicalProductId, sortOrder) => ({
          collectionId: c.id,
          canonicalProductId,
          sortOrder,
          addedById: a.userId,
        })),
      });
      return c.id;
    };
    const items = async (id: string) =>
      (
        await prisma.platformCollectionItem.findMany({
          where: { collectionId: id },
          orderBy: { sortOrder: 'asc' },
        })
      ).map((i) => i.canonicalProductId);
    const untouched = await col([p.loser.id, p.survivor.id]);
    const edited = await col([p.loser.id, p.survivor.id]);
    const movedOnly = await col([p.loser.id]);
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
    // the admin edits one collection after the merge (removes the kept item, then adds it back)
    await collections.setItems(a.userId, correlationId, edited, []);
    await collections.setItems(a.userId, correlationId, edited, [
      p.survivor.id,
    ]);

    const res = await revert(h, merged.body.merge_id).expect(200);
    expect(await items(untouched)).toEqual([p.loser.id, p.survivor.id]);
    expect(await items(edited)).toEqual([p.survivor.id]);
    expect(await items(movedOnly)).toEqual([p.loser.id]);
    expect(
      (res.body.skipped as { kind: string; reason: string }[]).filter(
        (x) => x.kind === 'collection_item',
      ),
    ).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('edited') }),
    ]);
  });

  it('18. size guides: the revert brings an unchanged guide back; any change after the merge (rename, row content, a new version, a version state) refuses the revert whole', async () => {
    const mutations: [
      string,
      (
        g: {
          guideId: string;
          versionId: string;
          draftVersionId: string;
          rowId: string;
          cellId: string;
        },
        adminId: string,
      ) => Promise<unknown>,
    ][] = [
      [
        'rename',
        (g, adminId) =>
          app.get(SizeGuidesService).rename(adminId, correlationId, g.guideId, {
            name_ar: 'دليل جديد',
            name_en: 'New guide',
          }),
      ],
      [
        'draft content',
        (g) =>
          prisma.sizeGuideCell.update({
            where: { id: g.cellId },
            data: { minTenths: 990 },
          }),
      ],
      // one draft and one published version per guide: the published one retires, the draft is published, a new draft opens (as the admin screens do)
      [
        'new version',
        async (g, adminId) => {
          await prisma.sizeGuideVersion.update({
            where: { id: g.versionId },
            data: { status: 'RETIRED', retiredAt: new Date() },
          });
          await prisma.sizeGuideVersion.update({
            where: { id: g.draftVersionId },
            data: {
              status: 'PUBLISHED',
              publishedAt: new Date(),
              publishedById: adminId,
            },
          });
          await prisma.sizeGuideVersion.create({
            data: { guideId: g.guideId, version: 3, status: 'DRAFT' },
          });
        },
      ],
      [
        'version state',
        (g) =>
          prisma.sizeGuideVersion.update({
            where: { id: g.versionId },
            data: { status: 'RETIRED', retiredAt: new Date() },
          }),
      ],
    ];
    {
      const p = await pairOnSale();
      const { a, h } = await admin();
      const g = await guideOf(p.loser.id, a.userId);
      const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
      expect(
        (await prisma.sizeGuide.findUniqueOrThrow({ where: { id: g.guideId } }))
          .canonicalProductId,
      ).toBe(p.survivor.id);
      await revert(h, merged.body.merge_id).expect(200);
      expect(
        (await prisma.sizeGuide.findUniqueOrThrow({ where: { id: g.guideId } }))
          .canonicalProductId,
      ).toBe(p.loser.id);
    }
    for (const [name, mutate] of mutations) {
      const p = await pairOnSale();
      const { a, h } = await admin();
      const g = await guideOf(p.loser.id, a.userId);
      const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
      await mutate(g, a.userId);
      const before = await mergedState(p);
      const res = await revert(h, merged.body.merge_id);
      expect({ name, status: res.status }).toEqual({ name, status: 409 });
      expect(details(res.body)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'size_guide', id: g.guideId }),
        ]),
      );
      expect(await mergedState(p)).toBe(before);
    }
  });

  it('19. edits racing the revert (favourite removal and addition, comparison and collection edits, a guide rename, an identity change, a second revert) end like SOME serial order: no duplicate, no resurrected removal, no partial revert', async () => {
    for (let round = 0; round < 2; round += 1) {
      const p = await pairOnSale();
      const { a, h } = await admin();
      const g = await guideOf(p.loser.id, a.userId);
      const fan = await f.account();
      await favAdd(fan, p.loser.id).expect(201);
      await favAdd(fan, p.survivor.id).expect(201);
      const setId = await setNew(fan, [p.loser.id, p.survivor.id]);
      const c = await prisma.platformCollection.create({
        data: {
          slug: f.unique('col'),
          titleAr: 'مختارات',
          titleEn: 'Picks',
          sortOrder: 0,
          createdById: a.userId,
        },
      });
      await prisma.platformCollectionItem.createMany({
        data: [p.loser.id, p.survivor.id].map(
          (canonicalProductId, sortOrder) => ({
            collectionId: c.id,
            canonicalProductId,
            sortOrder,
            addedById: a.userId,
          }),
        ),
      });
      const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
      const [kept] = await favOf(fan);
      const late = await f.account();

      const [rv1, rv2] = await Promise.all([
        revert(h, merged.body.merge_id),
        revert(h, merged.body.merge_id),
        favRemove(fan, kept.id),
        favAdd(late, p.survivor.id),
        setRemove(fan, setId, p.survivor.id),
        app
          .get(PlatformCollectionsService)
          .setItems(a.userId, correlationId, c.id, [p.survivor.id]),
        round === 0
          ? app
              .get(SizeGuidesService)
              .rename(a.userId, correlationId, g.guideId, {
                name_ar: 'دليل جديد',
                name_en: 'New guide',
              })
          : f
              .http()
              .delete(`/api/v1/platform/identity/offers/${p.linked.o.id}/link`)
              .set(h())
              .send({ reason: 'checked again' }),
      ]);
      const statuses = [rv1.status, rv2.status].sort();
      const applied = statuses.includes(200);
      // at most one revert applies; the other is refused (already reverted, or a conflict)
      expect(statuses.filter((x) => x === 200).length).toBeLessThanOrEqual(1);
      const loser = await prisma.canonicalProduct.findUniqueOrThrow({
        where: { id: p.loser.id },
      });
      const record = await prisma.canonicalProductMerge.findUniqueOrThrow({
        where: { id: merged.body.merge_id },
      });
      if (applied) {
        expect(loser).toMatchObject({
          status: 'PUBLISHED',
          mergedIntoId: null,
        });
        expect(record.status).toBe('REVERTED');
        expect(await offerRow(p.onLoser.offerId)).toMatchObject({
          canonicalProductId: p.loser.id,
        });
      } else {
        expect(loser).toMatchObject({
          status: 'MERGED',
          mergedIntoId: p.survivor.id,
        });
        expect(record.status).toBe('APPLIED');
        expect(await offerRow(p.onLoser.offerId)).toMatchObject({
          canonicalProductId: p.survivor.id,
        });
      }
      // the removed favourite never comes back; nothing is duplicated
      expect(
        await prisma.favorite.findUnique({ where: { id: kept.id } }),
      ).toBeNull();
      const favs = await favOf(fan);
      expect(new Set(favs.map((x) => x.canonicalProductId)).size).toBe(
        favs.length,
      );
      expect(favs.length).toBeLessThanOrEqual(1);
      expect(
        await prisma.favorite.count({ where: { userId: late.userId } }),
      ).toBe(1);
      const sItems = await setItems(setId);
      expect(new Set(sItems).size).toBe(sItems.length);
      expect(sItems).not.toContain(p.survivor.id);
    }
  });

  it('20. a replayed revert (same idempotency key) answers the same with no second effect; the audit names the admin, the merge, what was restored and what was skipped; a refused revert keeps its audit', async () => {
    const p = await pairOnSale();
    const { a, h } = await admin();
    const fan = await f.account();
    await favAdd(fan, p.loser.id).expect(201);
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
    const headers = { ...h(), 'Idempotency-Key': f.unique('revert') };
    const one = await f
      .http()
      .post(`/api/v1/canonical-products/merges/${merged.body.merge_id}/revert`)
      .set(headers)
      .send({ reason: 'merged by mistake' })
      .expect(200);
    const state = await mergedState(p);
    const two = await f
      .http()
      .post(`/api/v1/canonical-products/merges/${merged.body.merge_id}/revert`)
      .set(headers)
      .send({ reason: 'merged by mistake' })
      .expect(200);
    expect(two.body).toEqual(one.body);
    expect(await mergedState(p)).toBe(state);
    expect(
      await prisma.auditLog.count({
        where: {
          action: 'canonical_product.merge_reverted',
          entityId: merged.body.merge_id,
        },
      }),
    ).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: 'canonical_product.merge_reverted',
        entityId: merged.body.merge_id,
      },
    });
    expect(audit.actorId).toBe(a.userId);
    expect(audit.afterState).toMatchObject({
      restored: expect.objectContaining({ favorites: 1, offers: 2 }),
      skipped: [],
    });

    // a refused revert keeps its reasons
    const q = await pairOnSale();
    const merged2 = await merge(h, q.loser.id, q.survivor.id).expect(200);
    await report(await f.account(), q.linked.v.id).expect(201);
    await revert(h, merged2.body.merge_id).expect(409);
    const refused = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: 'canonical_product.merge_revert_conflict',
        entityId: merged2.body.merge_id,
      },
    });
    expect(refused.actorId).toBe(a.userId);
    expect(JSON.stringify(refused.afterState)).toContain('identity_evidence');
  });

  it('21. a failure half-way through the revert changes nothing (the merge stays APPLIED) and the failure is audited', async () => {
    const p = await pairOnSale();
    const fan = await f.account();
    await favAdd(fan, p.loser.id).expect(201);
    const { h } = await admin();
    const merged = await merge(h, p.loser.id, p.survivor.id).expect(200);
    const before = await mergedState(p);
    const spy = jest
      .spyOn(app.get(IdentityEvidenceService), 'invalidate')
      .mockRejectedValueOnce(new Error('simulated failure half-way'));
    const res = await revert(h, merged.body.merge_id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await mergedState(p)).toBe(before);
    expect(
      (
        await prisma.canonicalProductMerge.findUniqueOrThrow({
          where: { id: merged.body.merge_id },
        })
      ).status,
    ).toBe('APPLIED');
    const failed = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: 'canonical_product.merge_revert_failed',
        entityId: merged.body.merge_id,
      },
    });
    expect(JSON.stringify(failed.afterState)).toContain(
      'simulated failure half-way',
    );
    // and it can still be reverted afterwards
    await revert(h, merged.body.merge_id).expect(200);
  });
});
