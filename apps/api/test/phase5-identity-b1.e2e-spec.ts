import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { AppModule } from './../src/app.module';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { CanonicalProductMergeService } from './../src/matching/canonical-product-merge.service';
import { OfferIdentityService } from './../src/matching/offer-identity.service';
import { IdentityEvidenceService } from './../src/matching/identity-evidence.service';
import { OutboxRelayService } from './../src/outbox/outbox-relay.service';
import { PrismaService } from './../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';

/**
 * VIA Phase 5, batch 1 (simplified identity): the offer's MODEL link
 * (VendorOffer.canonicalProductId) is the source of truth, exact variant
 * links are optional and stay inside it, an unlinked offer is shown on its
 * own card, and every identity change is audited and reversible only by
 * compare-and-set.
 */
describe('Phase 5 batch 1 - offer identity and standalone offers (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let identity: OfferIdentityService;
  let evidence: IdentityEvidenceService;
  const f = tb26Fixtures(() => app);
  const correlationId = 'phase5-b1';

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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    identity = app.get(OfferIdentityService);
    evidence = app.get(IdentityEvidenceService);
    app.get(OutboxRelayService).onModuleDestroy();
  });
  afterAll(async () => {
    await app.close();
  });

  type Store = Awaited<ReturnType<typeof f.store>>;
  const token = () => `P5B1${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  /** A PUBLISHED model with two exact variants (black/M, red/M). */
  async function product(name: string, status: 'PUBLISHED' | 'DRAFT' = 'PUBLISHED') {
    const brand = await prisma.brand.create({
      data: { name: f.unique('Brand'), normalizedName: f.unique('b') },
    });
    const category = await prisma.category.create({
      data: { nameAr: f.unique('فئة'), nameEn: f.unique('C') },
    });
    const p = await prisma.canonicalProduct.create({
      data: {
        brandId: brand.id,
        categoryId: category.id,
        modelName: name,
        canonicalNameAr: name,
        canonicalNameEn: name,
        status,
      },
    });
    const variant = (color: string) =>
      prisma.canonicalProductVariant.create({
        data: {
          canonicalProductId: p.id,
          structuralAttributes: { color, size: 'M' },
          platformProductBarcode: f.unique('pb'),
        },
      });
    return { id: p.id, black: (await variant('black')).id, red: (await variant('red')).id };
  }

  /** An offer with two variants and stock; ACTIVE unless told otherwise. */
  async function offer(
    s: Store,
    title: string,
    status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE',
  ) {
    const o = await prisma.vendorOffer.create({
      data: { vendorId: s.vendorId, titleAr: title, titleEn: title, status: 'DRAFT' },
    });
    const v = async (colour: string, price: number) => {
      const row = await prisma.offerVariant.create({
        data: {
          vendorId: s.vendorId,
          vendorOfferId: o.id,
          sellerSku: f.unique('sku'),
          storeInventoryBarcode: f.unique('sib'),
          basePrice: price,
          colour,
        },
      });
      await prisma.branchStock.create({
        data: { vendorId: s.vendorId, branchId: s.branchA, offerVariantId: row.id, quantity: 7 },
      });
      return row.id;
    };
    const black = await v('black', 100);
    const red = await v('red', 110);
    await prisma.vendorOffer.update({ where: { id: o.id }, data: { status } });
    return { id: o.id, black, red };
  }

  const discover = async (q: string, browse = false) =>
    (
      await f
        .http()
        .get(`/api/v1/discovery/all?q=${encodeURIComponent(q)}${browse ? '&sort=newest' : ''}`)
        .expect(200)
    ).body as {
      total: number;
      items: {
        kind: string;
        canonical_product_id: string | null;
        offer_id: string | null;
        store_count: number;
      }[];
    };

  /** Batch 2: since the evidence gate, a link needs evidence in force -
   * these batch-1 tests stand in for the admin's inspection (model +
   * each exact pair) before linking VERIFIED. */
  type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];
  const inspect = async (
    tx: Tx,
    offerId: string,
    canonicalProductId: string,
    variantLinks: { offerVariantId: string; canonicalVariantId: string }[],
  ) => {
    // the real callers lock first (product -> offer), then write evidence:
    // an evidence row takes a key-share lock on the offer (FK), so writing
    // it before the lock could deadlock two concurrent links
    await tx.$queryRaw`SELECT id FROM canonical_products WHERE id = ${canonicalProductId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${offerId} FOR UPDATE`;
    const admin = { type: 'SYSTEM' as const, userId: null, role: 'TEST_ADMIN_INSPECTION' };
    await evidence.record(tx, { vendorOfferId: offerId, canonicalProductId, kind: 'ADMIN_INSPECTION', polarity: 'SUPPORTS', strength: 'STRONG', scope: 'PRODUCT' }, admin, correlationId);
    for (const l of variantLinks) {
      await evidence.record(
        tx,
        { vendorOfferId: offerId, canonicalProductId, kind: 'ADMIN_INSPECTION', polarity: 'SUPPORTS', strength: 'STRONG', scope: 'VARIANT', offerVariantId: l.offerVariantId, canonicalVariantId: l.canonicalVariantId },
        admin,
        correlationId,
      );
    }
  };
  const link = (offerId: string, canonicalProductId: string, variantLinks: { offerVariantId: string; canonicalVariantId: string }[] = []) =>
    prisma.$transaction(async (tx) => {
      await inspect(tx, offerId, canonicalProductId, variantLinks);
      return identity.link(tx, {
        offerId,
        canonicalProductId,
        variantLinks,
        actor: { userId: null, role: 'PLATFORM_ADMIN' },
        source: 'ADMIN',
        trust: 'VERIFIED',
        reason: 'test',
        correlationId,
      });
    });
  const unlink = (offerId: string) =>
    prisma.$transaction((tx) =>
      identity.unlink(tx, {
        offerId,
        actor: { userId: null, role: 'PLATFORM_ADMIN' },
        reason: 'test',
        correlationId,
      }),
    );

  /** Price, stock and holds of an offer - must never move with identity. */
  async function commerceSnapshot(offerId: string) {
    const variants = await prisma.offerVariant.findMany({
      where: { vendorOfferId: offerId },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        basePrice: true,
        salePrice: true,
        discountPercent: true,
        branchStocks: { select: { branchId: true, quantity: true } },
      },
    });
    const offerRow = await prisma.vendorOffer.findUniqueOrThrow({
      where: { id: offerId },
      select: { status: true, titleAr: true, defaultPrice: true },
    });
    return JSON.stringify({ variants, offerRow });
  }

  it('1. an ACTIVE unlinked offer is listed on its own card; inactive, held or unpublished-store offers are not', async () => {
    const t = token();
    const s = await f.store();
    const shown = await offer(s, `${t} shown`);
    await offer(s, `${t} inactive`, 'INACTIVE');
    const held = await offer(s, `${t} held`);
    const admin = await f.account('PLATFORM_ADMIN');
    await prisma.offerPlatformHold.create({
      data: { vendorId: s.vendorId, vendorOfferId: held.id, action: 'HIDE', reason: 'test', placedById: admin.userId },
    });
    const hidden = await f.store();
    await prisma.vendor.update({ where: { id: hidden.vendorId }, data: { storefrontPublished: false } });
    await offer(hidden, `${t} unpublished-store`);

    for (const browse of [false, true]) {
      const body = await discover(t, browse);
      expect(body.items.map((i) => i.offer_id)).toEqual([shown.id]);
      expect(body.items[0]).toMatchObject({ kind: 'offer', canonical_product_id: null, store_count: 1 });
    }
    // The store's own offer page shows it too.
    const slug = (await prisma.vendor.findUniqueOrThrow({ where: { id: s.vendorId } })).slug;
    const page = await f.http().get(`/api/v1/storefronts/${slug}/offers/${shown.id}`).expect(200);
    expect(page.body.variants.every((v: { canonical_product_id: string | null }) => v.canonical_product_id === null)).toBe(true);
  });

  it('2. a PENDING or REJECTED proposal is not a shared match - the offer stays standalone', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    await prisma.offerVariant.update({
      where: { id: o.black },
      data: { proposedCanonicalVariantId: p.black, matchProposalStatus: 'PENDING' },
    });
    await prisma.offerVariant.update({
      where: { id: o.red },
      data: { proposedCanonicalVariantId: p.red, matchProposalStatus: 'REJECTED' },
    });
    const body = await discover(t);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ kind: 'offer', offer_id: o.id });
    await f.http().get(`/api/v1/canonical-products/${p.id}/comparison-card`).expect(404);
  });

  it('3. linking moves the offer onto the shared product without a duplicate; unlinking brings it back - price and stock untouched', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const a = await f.store();
    const b = await f.store();
    const oa = await offer(a, `${t} a`);
    const ob = await offer(b, `${t} b`);
    const before = await commerceSnapshot(oa.id);

    await link(oa.id, p.id, [{ offerVariantId: oa.black, canonicalVariantId: p.black }]);
    await link(ob.id, p.id); // model only - no exact variant yet
    let body = await discover(t);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ kind: 'product', canonical_product_id: p.id, store_count: 2, offer_id: null });

    const cmp = await f.http().get(`/api/v1/canonical-products/${p.id}/comparison`).expect(200);
    expect(cmp.body.comparison_scope).toBe('MODEL');
    // Exact comparison: only the confirmed black/M of store A.
    const exact = await f.http().get(`/api/v1/canonical-products/${p.id}/comparison?canonical_variant_id=${p.black}`).expect(200);
    expect(exact.body.comparison_scope).toBe('EXACT');
    expect(exact.body.offers.map((o: { offer_variant_id: string }) => o.offer_variant_id)).toEqual([oa.black]);
    expect(exact.body.variants.map((v: { id: string }) => v.id)).toEqual([p.black]);

    await unlink(oa.id);
    body = await discover(t);
    const kinds = body.items.map((i) => `${i.kind}:${i.offer_id ?? i.canonical_product_id}`).sort();
    expect(kinds).toEqual([`offer:${oa.id}`, `product:${p.id}`].sort());
    expect(await commerceSnapshot(oa.id)).toBe(before);
  });

  it('4. one offer never spans two models - refused by the service and by the database at commit', async () => {
    const t = token();
    const p1 = await product(`${t} one`);
    const p2 = await product(`${t} two`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    await link(o.id, p1.id, [{ offerVariantId: o.black, canonicalVariantId: p1.black }]);

    await expect(
      link(o.id, p1.id, [{ offerVariantId: o.red, canonicalVariantId: p2.red }]),
    ).rejects.toMatchObject({ response: { code: 'VARIANT_LINK_OUTSIDE_MODEL' } });
    await expect(link(o.id, p2.id)).rejects.toMatchObject({ response: { code: 'OFFER_ALREADY_LINKED' } });

    // A direct write that bypasses the service is refused at commit.
    await expect(
      prisma.$executeRaw`UPDATE offer_variants SET "canonicalVariantId" = ${p2.red} WHERE id = ${o.red}`,
    ).rejects.toThrow(/OFFER_IDENTITY_INCONSISTENT/);
    await expect(
      prisma.$executeRaw`UPDATE vendor_offers SET "canonicalProductId" = ${p2.id} WHERE id = ${o.id}`,
    ).rejects.toThrow(/OFFER_IDENTITY_INCONSISTENT/);
    const after = await prisma.offerVariant.findMany({ where: { vendorOfferId: o.id }, orderBy: { id: 'asc' } });
    expect(after.find((v) => v.id === o.red)!.canonicalVariantId).toBeNull();
    expect(after.find((v) => v.id === o.black)!.canonicalVariantId).toBe(p1.black);
  });

  it('5. removing one wrong exact link keeps the model link and the other exact links', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    await link(o.id, p.id, [
      { offerVariantId: o.black, canonicalVariantId: p.black },
      { offerVariantId: o.red, canonicalVariantId: p.red },
    ]);
    await prisma.$transaction((tx) =>
      identity.unlinkVariant(tx, {
        offerId: o.id,
        offerVariantId: o.red,
        actor: { userId: null, role: 'PLATFORM_ADMIN' },
        reason: 'wrong colour',
        correlationId,
      }),
    );
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap.canonical_product_id).toBe(p.id);
    expect(snap.variant_links).toEqual([{ offer_variant_id: o.black, canonical_variant_id: p.black }]);
  });

  it('6. concurrent links to two models: exactly one wins; repeating the same link is idempotent (one audit row)', async () => {
    const t = token();
    const p1 = await product(`${t} one`);
    const p2 = await product(`${t} two`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const results = await Promise.allSettled([link(o.id, p1.id), link(o.id, p2.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(['OFFER_ALREADY_LINKED', 'IDENTITY_CHANGED_CONCURRENTLY']).toContain(rejected.reason.response.code);

    const winner = (await prisma.vendorOffer.findUniqueOrThrow({ where: { id: o.id } })).canonicalProductId!;
    const again = await link(o.id, winner);
    expect(again.changed).toBe(false);
    const audits = await prisma.auditLog.count({
      where: { entityId: o.id, action: 'vendor_offer.identity_linked' },
    });
    expect(audits).toBe(1);
  });

  it('7. a failure in the middle of a link rolls everything back (links, revision, audit)', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const before = await prisma.vendorOffer.findUniqueOrThrow({ where: { id: o.id } });
    await expect(
      prisma.$transaction(async (tx) => {
        await inspect(tx, o.id, p.id, [{ offerVariantId: o.black, canonicalVariantId: p.black }]);
        await identity.link(tx, {
          offerId: o.id,
          canonicalProductId: p.id,
          variantLinks: [{ offerVariantId: o.black, canonicalVariantId: p.black }],
          actor: { userId: null, role: 'PLATFORM_ADMIN' },
          source: 'ADMIN',
          trust: 'VERIFIED',
          correlationId,
        });
        throw new Error('injected failure after the link');
      }),
    ).rejects.toThrow('injected failure');
    const after = await prisma.vendorOffer.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.canonicalProductId).toBeNull();
    expect(after.identityRevision).toBe(before.identityRevision);
    expect((await prisma.offerVariant.findUniqueOrThrow({ where: { id: o.black } })).canonicalVariantId).toBeNull();
    expect(await prisma.auditLog.count({ where: { entityId: o.id } })).toBe(0);
  });

  it('8. admin rollback is compare-and-set: a newer change is never overwritten, and the conflict is recorded', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const admin = await f.account('PLATFORM_ADMIN');
    const ws = await f.enter(admin, { type: 'platform' });
    const h = () => f.staffHeaders(admin, ws);

    const linked = await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ canonical_product_id: p.id, variant_links: [{ offer_variant_id: o.black, canonical_variant_id: p.black }], reason: 'same model', inspection_note: 'checked the label and the photos' })
      .expect(200);
    const rev = linked.body.after.identity_revision;
    // Stale expected revision is refused.
    await f
      .http()
      .delete(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ reason: 'x', expected_revision: rev - 1 })
      .expect(409);
    const unlinked = await f
      .http()
      .delete(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ reason: 'not the same model', expected_revision: rev })
      .expect(200);

    // Rolling back the LINK would overwrite the newer unlink: refused, recorded.
    const conflict = await f
      .http()
      .post(`/api/v1/platform/identity/changes/${linked.body.audit_log_id}/revert`)
      .set(h())
      .send({ reason: 'undo link' })
      .expect(409);
    expect(conflict.body.code ?? conflict.body.error?.code).toBe('IDENTITY_CHANGED_SINCE');
    expect(
      await prisma.auditLog.count({ where: { entityId: o.id, action: 'vendor_offer.identity_revert_conflict' } }),
    ).toBe(1);
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: o.id } })).canonicalProductId).toBeNull();

    // Rolling back the latest change (the unlink) restores the link exactly.
    await f
      .http()
      .post(`/api/v1/platform/identity/changes/${unlinked.body.audit_log_id}/revert`)
      .set(h())
      .send({ reason: 'unlink was a mistake' })
      .expect(200);
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap.canonical_product_id).toBe(p.id);
    expect(snap.variant_links).toEqual([{ offer_variant_id: o.black, canonical_variant_id: p.black }]);

    const history = await f.http().get(`/api/v1/platform/identity/offers/${o.id}`).set(h()).expect(200);
    expect(history.body.history.map((e: { action: string }) => e.action)).toEqual([
      'vendor_offer.identity_linked',
      'vendor_offer.identity_unlinked',
      'vendor_offer.identity_revert_conflict',
      'vendor_offer.identity_reverted',
    ]);
  });

  it('9. a store unlinks only its own offer; never a competitor\'s', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const a = await f.store();
    const b = await f.store();
    const ob = await offer(b, `${t} b`);
    await link(ob.id, p.id);
    const wsA = await f.enter(a.owner, { type: 'vendor', vendor_id: a.vendorId });
    // Store A's path with store B's offer: not found for A.
    await f
      .http()
      .delete(`/api/v1/vendors/${a.vendorId}/offers/${ob.id}/identity-link`)
      .set(f.staffHeaders(a.owner, wsA))
      .send({})
      .expect(404);
    // Store B's path as store A's owner: not a member.
    const res = await f
      .http()
      .delete(`/api/v1/vendors/${b.vendorId}/offers/${ob.id}/identity-link`)
      .set(f.staffHeaders(a.owner, wsA))
      .send({});
    expect([403, 404]).toContain(res.status);
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: ob.id } })).canonicalProductId).toBe(p.id);
    // Store B's owner may.
    const wsB = await f.enter(b.owner, { type: 'vendor', vendor_id: b.vendorId });
    await f
      .http()
      .delete(`/api/v1/vendors/${b.vendorId}/offers/${ob.id}/identity-link`)
      .set(f.staffHeaders(b.owner, wsB))
      .send({ reason: 'not the same product' })
      .expect(200);
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: ob.id } })).canonicalProductId).toBeNull();
  });

  it('10. an offer linked to a product that is not public stays visible as a standalone offer', async () => {
    const t = token();
    const draft = await product(`${t} draft`, 'DRAFT');
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    await link(o.id, draft.id, [{ offerVariantId: o.black, canonicalVariantId: draft.black }]);
    const body = await discover(t);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ kind: 'offer', offer_id: o.id, canonical_product_id: null });
    const slug = (await prisma.vendor.findUniqueOrThrow({ where: { id: s.vendorId } })).slug;
    const page = await f.http().get(`/api/v1/storefronts/${slug}/offers/${o.id}`).expect(200);
    expect(page.body.variants.every((v: { canonical_product_id: string | null }) => v.canonical_product_id === null)).toBe(true);
  });

  it('12. the admin identity routes refuse anyone without the platform admin role', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const shopper = await f.account();
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('k') })
      .send({ canonical_product_id: p.id, reason: 'x' })
      .expect(403);
    const ws = await f.enter(s.owner, { type: 'vendor', vendor_id: s.vendorId });
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(f.staffHeaders(s.owner, ws))
      .send({ canonical_product_id: p.id, reason: 'x' })
      .expect(403);
    await f.http().get(`/api/v1/platform/identity/offers/${o.id}`).set(f.bearer(shopper.token)).expect(403);
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: o.id } })).canonicalProductId).toBeNull();
  });

  it('11. a merge moves an offer linked to the model only (no exact link) to the survivor', async () => {
    const t = token();
    const loser = await product(`${t} loser`);
    const survivor = await product(`${t} survivor`);
    const s = await f.store();
    const modelOnly = await offer(s, `${t} model-only`);
    const exact = await offer(s, `${t} exact`);
    await link(modelOnly.id, loser.id);
    await link(exact.id, loser.id, [{ offerVariantId: exact.black, canonicalVariantId: loser.black }]);
    await prisma.$transaction((tx) =>
      app.get(CanonicalProductMergeService).merge(tx, loser.id, survivor.id, (null as unknown) as string, correlationId),
    );
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: modelOnly.id } })).canonicalProductId).toBe(survivor.id);
    const ex = await prisma.$transaction((tx) => identity.snapshot(tx, exact.id));
    expect(ex.canonical_product_id).toBe(survivor.id);
    expect(ex.variant_links).toEqual([{ offer_variant_id: exact.black, canonical_variant_id: survivor.black }]);
  });

  // ---- Codex review of batch 1 -------------------------------------

  it('13. a standalone card is favourited by its OFFER: the heart stays on when the cheapest version changes', async () => {
    const t = token();
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const shopper = await f.account();
    const card = async () => {
      const items = (await discover(t)).items as unknown as {
        kind: string;
        offer_id: string | null;
        canonical_product_id: string | null;
        cheapest_offer: { offer_variant_id: string };
      }[];
      expect(items).toHaveLength(1);
      return items[0];
    };
    // the web client's key and favourite set (useProductFavorites.ts)
    const keyOf = (c: { canonical_product_id: string | null; offer_id: string | null }) =>
      c.canonical_product_id ?? `offer:${c.offer_id ?? ''}`;
    const favouriteKeys = async () => {
      const rows = (
        await f.http().get('/api/v1/favorites').set(f.bearer(shopper.token)).expect(200)
      ).body as { target_type: string; offer_id: string | null; canonical_product_id: string | null }[];
      return new Set(
        rows.flatMap((r) =>
          r.target_type === 'PRODUCT' && r.canonical_product_id
            ? [r.canonical_product_id]
            : r.target_type === 'OFFER' && r.offer_id
              ? [`offer:${r.offer_id}`]
              : [],
        ),
      );
    };

    const before = await card();
    expect(before).toMatchObject({ kind: 'offer', offer_id: o.id });
    expect(before.cheapest_offer.offer_variant_id).toBe(o.black);
    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'OFFER', offer_variant_id: before.cheapest_offer.offer_variant_id })
      .expect(201);
    expect((await favouriteKeys()).has(keyOf(before))).toBe(true);

    // The other version becomes the cheapest one.
    await prisma.offerVariant.update({ where: { id: o.red }, data: { basePrice: 40 } });
    const after = await card();
    expect(after.cheapest_offer.offer_variant_id).toBe(o.red);
    expect(keyOf(after)).toBe(keyOf(before));
    expect((await favouriteKeys()).has(keyOf(after))).toBe(true);
    // still exactly one favourite (no second one is needed to show the heart)
    expect(await prisma.favorite.count({ where: { userId: shopper.userId } })).toBe(1);
  });

  it('14. exact comparison: a variant of another product is refused; EXACT only when offers are confirmed for that variant', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const other = await product(`${t} other`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    await link(o.id, p.id, [{ offerVariantId: o.black, canonicalVariantId: p.black }]);
    const compare = (variant?: string) =>
      f
        .http()
        .get(
          `/api/v1/canonical-products/${p.id}/comparison${variant ? `?canonical_variant_id=${variant}` : ''}`,
        );

    const foreign = await compare(other.black).expect(404);
    expect(foreign.body.error.code).toBe('CANONICAL_VARIANT_NOT_IN_PRODUCT');
    await compare('00000000-0000-4000-8000-000000000000').expect(404);

    const exact = await compare(p.black).expect(200);
    expect(exact.body.comparison_scope).toBe('EXACT');
    expect(exact.body.offers).toHaveLength(1);

    // red/M is a real variant of the model, but no offer is confirmed for it
    const none = await compare(p.red).expect(200);
    expect(none.body.comparison_scope).toBe('NONE');
    expect(none.body.offers).toEqual([]);

    const model = await compare().expect(200);
    expect(model.body.comparison_scope).toBe('MODEL');
  });

  it('15. the following feed lists a followed store\'s standalone offer (with its category); never an unfollowed one, never twice once linked', async () => {
    const t = token();
    const followed = await f.store();
    const unfollowed = await f.store();
    const mine = await offer(followed, `${t} mine`);
    const theirs = await offer(unfollowed, `${t} theirs`);
    await prisma.vendorOfferCategory.create({
      data: { vendorId: followed.vendorId, vendorOfferId: mine.id, categoryCode: 'JEANS' },
    });
    const shopper = await f.account();
    await prisma.storeFollow.create({ data: { userId: shopper.userId, vendorId: followed.vendorId } });
    const feed = async () =>
      (
        await f
          .http()
          .get(`/api/v1/customers/me/following/feed?q=${encodeURIComponent(t)}`)
          .set(f.bearer(shopper.token))
          .expect(200)
      ).body as {
        total: number;
        collection_counts: Record<string, number>;
        items: { kind: string; offer_id: string | null; canonical_product_id: string | null; category_name: string | null }[];
      };

    const standalone = await feed();
    expect(standalone.total).toBe(1);
    expect(standalone.collection_counts.ALL).toBe(1);
    expect(standalone.items).toEqual([
      expect.objectContaining({ kind: 'offer', offer_id: mine.id, canonical_product_id: null, category_name: 'جينز' }),
    ]);
    expect(standalone.items.some((i) => i.offer_id === theirs.id)).toBe(false);

    // Linked to a public product: the offer is shown on that product's card only.
    const p = await product(`${t} model`);
    await link(mine.id, p.id);
    const linked = await feed();
    expect(linked.items).toEqual([
      expect.objectContaining({ kind: 'product', canonical_product_id: p.id }),
    ]);
  });


  // ---- Codex 2nd review of batch 1 ---------------------------------

  // The web client's card key and favourite key (apps/web/src/lib/card-key.ts,
  // unit-tested there with node --test) - mirrored to check the API contract.
  const cardKeyOf = (c: { canonical_product_id: string | null; offer_id?: string | null }) =>
    c.canonical_product_id ?? `offer:${c.offer_id ?? ''}`;
  const favoriteRowKey = (r: { target_type: string; canonical_product_id: string | null; offer_id?: string | null }) =>
    r.target_type === 'PRODUCT'
      ? r.canonical_product_id
      : (r.canonical_product_id ?? (r.offer_id ? `offer:${r.offer_id}` : null));

  it('16. following feed pages: standalone offers and products across several cursor pages - each exactly once', async () => {
    const t = token();
    const s = await f.store();
    const standalone: string[] = [];
    const products: string[] = [];
    // interleaved: offer, product, offer, product, offer
    for (let i = 0; i < 5; i += 1) {
      const o = await offer(s, `${t} item ${i}`);
      if (i % 2 === 0) {
        standalone.push(o.id);
      } else {
        const p = await product(`${t} model ${i}`);
        await link(o.id, p.id);
        products.push(p.id);
      }
    }
    const shopper = await f.account();
    await prisma.storeFollow.create({ data: { userId: shopper.userId, vendorId: s.vendorId } });

    const keys: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await f
        .http()
        .get(
          `/api/v1/customers/me/following/feed?q=${encodeURIComponent(t)}&page_size=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        )
        .set(f.bearer(shopper.token))
        .expect(200);
      expect(res.body.total).toBe(5);
      keys.push(...(res.body.items as { canonical_product_id: string | null; offer_id: string | null }[]).map(cardKeyOf));
      cursor = res.body.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(new Set(keys).size).toBe(keys.length); // no card twice
    expect([...keys].sort()).toEqual(
      [...products, ...standalone.map((id) => `offer:${id}`)].sort(),
    );
  });

  it('17. an offer favourite follows the offer through link and unlink, and stays removable from the card', async () => {
    const t = token();
    const p = await product(`${t} model`);
    const s = await f.store();
    const o = await offer(s, `${t} offer`);
    const shopper = await f.account();
    const favourites = async () =>
      (await f.http().get('/api/v1/favorites').set(f.bearer(shopper.token)).expect(200)).body as {
        id: string;
        target_type: string;
        canonical_product_id: string | null;
        offer_id: string | null;
      }[];
    const lit = async () => {
      const items = (await discover(t)).items as unknown as { canonical_product_id: string | null; offer_id: string | null }[];
      expect(items).toHaveLength(1);
      const key = cardKeyOf(items[0]);
      return { key, rows: (await favourites()).filter((r) => favoriteRowKey(r) === key) };
    };

    await f
      .http()
      .post('/api/v1/favorites')
      .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('fav') })
      .send({ target_type: 'OFFER', offer_variant_id: o.black })
      .expect(201);
    expect((await lit()).key).toBe(`offer:${o.id}`);
    expect((await lit()).rows).toHaveLength(1);

    // linked: the card is now the shared product's, and the heart is still on
    await link(o.id, p.id);
    expect((await lit()).key).toBe(p.id);
    expect((await lit()).rows).toHaveLength(1);

    // unlinked: back on the standalone card, still on
    await unlink(o.id);
    expect((await lit()).key).toBe(`offer:${o.id}`);
    expect((await lit()).rows).toHaveLength(1);

    // linked again, then the heart is turned off from the product card:
    // the client removes every favourite showing on that card
    await link(o.id, p.id);
    const on = await lit();
    expect(on.key).toBe(p.id);
    for (const row of on.rows) {
      await f
        .http()
        .delete(`/api/v1/favorites/${row.id}`)
        .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('unfav') })
        .expect((r) => expect([200, 204]).toContain(r.status));
    }
    expect((await lit()).rows).toEqual([]);
    expect(await prisma.favorite.count({ where: { userId: shopper.userId } })).toBe(0);
  });

});
