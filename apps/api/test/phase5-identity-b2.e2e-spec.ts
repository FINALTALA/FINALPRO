import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { runLegacyReverify } from '../scripts/identity-legacy-reverify';
import { AppModule } from './../src/app.module';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { IdentityEvidenceService } from './../src/matching/identity-evidence.service';
import { IdentityGateService } from './../src/matching/identity-gate.service';
import {
  IdentityRecheckService,
  RECHECK_MAX_ATTEMPTS,
} from './../src/matching/identity-recheck.service';
import { MatchReportsService } from './../src/matching/match-reports.service';
import { OfferIdentityService } from './../src/matching/offer-identity.service';
import { OutboxRelayService } from './../src/outbox/outbox-relay.service';
import { PrismaService } from './../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';
import { storeCode, validGtin, withWrongCheckDigit } from './helpers/valid-gtin';

/**
 * VIA Phase 5, batch 2 - the evidence gate. A store's confirmation is
 * evidence, not a link: linked at once (CORROBORATED) only with strong
 * evidence and nothing against it; otherwise the link waits for the
 * platform admin (identity verification request). The admin links only
 * with an inspection (VERIFIED) and never past evidence against it that
 * was not explicitly invalidated. Legacy links are re-verified (D-1).
 */
describe('Phase 5 batch 2 - evidence gate (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let identity: OfferIdentityService;
  let gate: IdentityGateService;
  let evidenceSvc: IdentityEvidenceService;
  let recheck: IdentityRecheckService;
  const f = tb26Fixtures(() => app);
  const correlationId = 'phase5-b2';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    identity = app.get(OfferIdentityService);
    gate = app.get(IdentityGateService);
    evidenceSvc = app.get(IdentityEvidenceService);
    recheck = app.get(IdentityRecheckService);
    app.get(OutboxRelayService).onModuleDestroy();
  });
  afterAll(async () => {
    await app.close();
  });

  type Store = Awaited<ReturnType<typeof f.store>>;
  const code = (body: { code?: string; error?: { code?: string } }) => body.code ?? body.error?.code;

  async function brand() {
    return (await prisma.brand.create({ data: { name: f.unique('Brand'), normalizedName: f.unique('b') } })).id;
  }

  /** A PUBLISHED model of `brandId` with two variants (black, red). */
  async function product(brandId: string, v: { gtin?: string | null; mpn?: string | null }[] = [{}, {}]) {
    const category = await prisma.category.create({ data: { nameAr: f.unique('فئة'), nameEn: f.unique('C') } });
    const name = f.unique('Model');
    const p = await prisma.canonicalProduct.create({
      data: { brandId, categoryId: category.id, modelName: name, canonicalNameAr: name, canonicalNameEn: name, status: 'PUBLISHED' },
    });
    const ids: string[] = [];
    for (const [i, x] of v.entries()) {
      const row = await prisma.canonicalProductVariant.create({
        data: {
          canonicalProductId: p.id,
          structuralAttributes: { color: i === 0 ? 'black' : 'red', size: 'M' },
          platformProductBarcode: f.unique('pb'),
          gtin: x.gtin ?? null,
          mpn: x.mpn ?? null,
        },
      });
      ids.push(row.id);
    }
    return { id: p.id, variants: ids };
  }

  async function shop() {
    const s = await f.store();
    const ws = await f.enter(s.owner, { type: 'vendor', vendor_id: s.vendorId });
    return { ...s, h: () => f.staffHeaders(s.owner, ws) };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;

  async function offer(s: Store, brandId: string | null) {
    return prisma.vendorOffer.create({
      data: { vendorId: s.vendorId, titleAr: f.unique('عرض'), titleEn: f.unique('Offer'), status: 'DRAFT', brandId },
    });
  }

  /** A variant through the store's real route (proposal computed there). */
  async function variant(s: Shop, offerId: string, identifier?: { type: string; value: string }) {
    const res = await f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants`)
      .set(s.h())
      .send({
        seller_sku: f.unique('sku'),
        base_price: 100,
        ...(identifier ? { identifier_type: identifier.type, identifier_value: identifier.value } : {}),
      })
      .expect(201);
    return res.body as { id: string; match_proposal_status: string; proposed_canonical_variant_id: string | null };
  }

  const confirm = (s: Shop, offerId: string, variantId: string) =>
    f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants/${variantId}/match-confirmation`)
      .set(s.h())
      .send({ decision: 'confirm' });

  async function approveCandidate(s: Shop, offerId: string, variantId: string, canonicalVariantId: string, status = 200) {
    const c = await prisma.matchReviewCandidate.create({
      data: { vendorId: s.vendorId, offerVariantId: variantId, canonicalVariantId, score: 0.6 },
    });
    return f
      .http()
      .post(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants/${variantId}/match-review/candidates/${c.id}/decision`)
      .set(s.h())
      .send({ decision: 'approve' })
      .expect(status);
  }

  async function admin() {
    const a = await f.account('PLATFORM_ADMIN');
    const ws = await f.enter(a, { type: 'platform' });
    return () => f.staffHeaders(a, ws);
  }

  const offerRow = (id: string) =>
    prisma.vendorOffer.findUniqueOrThrow({ where: { id }, select: { canonicalProductId: true, identityTrust: true, identityRevision: true } });
  const pendingOf = (offerId: string) =>
    prisma.identityVerificationRequest.findFirst({ where: { vendorOfferId: offerId, status: 'PENDING' } });

  async function commerceSnapshot(offerId: string) {
    const variants = await prisma.offerVariant.findMany({
      where: { vendorOfferId: offerId },
      orderBy: { id: 'asc' },
      select: { id: true, basePrice: true, salePrice: true, branchStocks: { select: { branchId: true, quantity: true } } },
    });
    const o = await prisma.vendorOffer.findUniqueOrThrow({ where: { id: offerId }, select: { status: true, titleAr: true } });
    return JSON.stringify({ variants, o });
  }

  // ------------------------------------------------------------------

  it('1. a valid GTIN of the model + the store\'s confirmation = linked at once (CORROBORATED), exact link included', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    expect(v.match_proposal_status).toBe('PENDING');
    expect(v.proposed_canonical_variant_id).toBe(p.variants[0]);

    const res = await confirm(s, o.id, v.id).expect(200);
    expect(res.body.identity_gate).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
    expect(res.body.canonical_variant_id).toBe(p.variants[0]);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id, identityTrust: 'CORROBORATED' });
    const kinds = (await prisma.identityEvidence.findMany({ where: { vendorOfferId: o.id } })).map((e) => e.kind).sort();
    expect(kinds).toEqual(['GTIN_VALID_MATCH', 'SELLER_CONFIRM']);
    expect(await pendingOf(o.id)).toBeNull();
  });

  it('2. a similarity candidate approved by the store (no strong evidence) waits for the admin; the admin links it only with an inspection', async () => {
    const b = await brand();
    const p = await product(b);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id);
    const res = await approveCandidate(s, o.id, v.id, p.variants[0], 200);
    expect(res.body.identity_gate).toMatchObject({ outcome: 'PENDING_ADMIN', missing: ['STRONG_EVIDENCE'] });
    expect(res.body.status).toBe('APPROVED'); // the store's decision is recorded
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    const req = (await pendingOf(o.id))!;
    expect(req).toMatchObject({ origin: 'SELLER_REVIEW_CANDIDATE', canonicalProductId: p.id });

    const h = await admin();
    // the admin's list pages by cursor (other requests may come first)
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await f
        .http()
        .get(`/api/v1/platform/identity/requests?limit=100${cursor ? `&cursor=${cursor}` : ''}`)
        .set(h())
        .expect(200);
      listed.push(...page.body.items.map((r: { id: string }) => r.id));
      cursor = page.body.next_cursor;
    } while (cursor && !listed.includes(req.id));
    expect(listed).toContain(req.id);
    expect(new Set(listed).size).toBe(listed.length); // no request twice across pages
    // no inspection note - refused by validation, nothing changes
    await f.http().post(`/api/v1/platform/identity/requests/${req.id}/approve`).set(h()).send({}).expect(400);
    const ok = await f
      .http()
      .post(`/api/v1/platform/identity/requests/${req.id}/approve`)
      .set(h())
      .send({ inspection_note: 'compared photos, label and size chart', inspection_attachments: ['media:abc'] })
      .expect(200);
    expect(ok.body.request.status).toBe('APPROVED');
    expect(ok.body.current_identity).toMatchObject({
      canonical_product_id: p.id,
      identity_trust: 'VERIFIED',
      variant_links: [{ offer_variant_id: v.id, canonical_variant_id: p.variants[0] }],
    });
  });

  it('3. MPN only inside the brand: no brand or another brand = no proposal; same brand = proposal, strong for the exact variant', async () => {
    const b = await brand();
    const mpn = `MPN-${Date.now()}`;
    const p = await product(b, [{ mpn }, {}]);
    const s = await shop();
    const noBrand = await variant(s, (await offer(s, null)).id, { type: 'MPN', value: mpn });
    expect(noBrand.match_proposal_status).toBe('NONE');
    const other = await variant(s, (await offer(s, await brand())).id, { type: 'MPN', value: mpn });
    expect(other.match_proposal_status).toBe('NONE');
    const o = await offer(s, b);
    const same = await variant(s, o.id, { type: 'MPN', value: mpn.toLowerCase().replace('-', ' ') });
    expect(same).toMatchObject({ match_proposal_status: 'PENDING', proposed_canonical_variant_id: p.variants[0] });
    const res = await confirm(s, o.id, same.id).expect(200);
    expect(res.body.identity_gate).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
    expect(res.body.canonical_variant_id).toBe(p.variants[0]);
  });

  it('4. a wrong check digit or an in-store (2x) code is never proposed - a store code never links two stores', async () => {
    const b = await brand();
    const g = validGtin();
    const sc = storeCode();
    await product(b, [{ gtin: g }, { gtin: sc }]);
    const s = await shop();
    const o = await offer(s, b);
    expect((await variant(s, o.id, { type: 'GTIN', value: withWrongCheckDigit(g) })).match_proposal_status).toBe('NONE');
    expect((await variant(s, o.id, { type: 'EAN', value: sc })).match_proposal_status).toBe('NONE');
  });

  it('5. a GTIN of another model opposes the link: it waits, and the admin passes only by invalidating that evidence explicitly', async () => {
    const b = await brand();
    const g1 = validGtin();
    const g2 = validGtin();
    const p1 = await product(b, [{ gtin: g1 }, {}]);
    await product(b, [{ gtin: g2 }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    await variant(s, o.id, { type: 'GTIN', value: g2 }); // another model's GTIN on the same offer
    const v1 = await variant(s, o.id, { type: 'GTIN', value: g1 });
    const res = await confirm(s, o.id, v1.id).expect(200);
    expect(res.body.identity_gate).toMatchObject({ outcome: 'PENDING_ADMIN', missing: ['OPPOSING_EVIDENCE'] });
    expect(res.body.canonical_variant_id).toBeNull();
    const req = (await pendingOf(o.id))!;
    expect(req.canonicalProductId).toBe(p1.id);

    const h = await admin();
    const blocked = await f
      .http()
      .post(`/api/v1/platform/identity/requests/${req.id}/approve`)
      .set(h())
      .send({ inspection_note: 'looks right to me' })
      .expect(409);
    expect(code(blocked.body)).toBe('IDENTITY_OPPOSING_EVIDENCE');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null }); // nothing written
    const conflict = await prisma.identityEvidence.findFirstOrThrow({ where: { vendorOfferId: o.id, kind: 'GTIN_CONFLICT' } });
    await f
      .http()
      .post(`/api/v1/platform/identity/requests/${req.id}/approve`)
      .set(h())
      .send({ inspection_note: 'the second GTIN is a store typo - checked the box', invalidate_evidence_ids: [conflict.id] })
      .expect(200);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p1.id, identityTrust: 'VERIFIED' });
    // the invalidated fact stays invalidated when facts are recomputed
    await prisma.$transaction((tx) => evidenceSvc.refreshDerived(tx, o.id, p1.id, correlationId));
    const inForce = await prisma.$transaction((tx) => evidenceSvc.inForce(tx, o.id, p1.id));
    expect(inForce.some((e) => e.kind === 'GTIN_CONFLICT')).toBe(false);
  });

  it('6. the admin cannot link without an inspection, nor past a brand contradiction; link() itself refuses missing evidence for anyone', async () => {
    const p = await product(await brand());
    const s = await shop();
    const o = await offer(s, await brand()); // another brand
    const v = await variant(s, o.id);
    const h = await admin();
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ canonical_product_id: p.id, reason: 'same model' })
      .expect(400);
    const blocked = await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ canonical_product_id: p.id, reason: 'same model', inspection_note: 'checked the photos' })
      .expect(409);
    expect(code(blocked.body)).toBe('IDENTITY_OPPOSING_EVIDENCE');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null });

    // the service's last line: no evidence -> no link, for the admin too
    await expect(
      prisma.$transaction((tx) =>
        identity.link(tx, {
          offerId: o.id,
          canonicalProductId: p.id,
          actor: { userId: null, role: 'PLATFORM_ADMIN' },
          source: 'ADMIN',
          trust: 'VERIFIED',
          correlationId,
        }),
      ),
    ).rejects.toMatchObject({ response: { code: 'IDENTITY_EVIDENCE_INSUFFICIENT' } });
    // an exact link without evidence for that pair is refused even when the model link may stand
    const o2 = await offer(s, null);
    const v2 = await variant(s, o2.id);
    await expect(
      prisma.$transaction(async (tx) => {
        await evidenceSvc.record(tx, { vendorOfferId: o2.id, canonicalProductId: p.id, kind: 'ADMIN_INSPECTION', polarity: 'SUPPORTS', strength: 'STRONG', scope: 'PRODUCT' }, { type: 'SYSTEM', userId: null, role: 'TEST' }, correlationId);
        return identity.link(tx, {
          offerId: o2.id,
          canonicalProductId: p.id,
          variantLinks: [{ offerVariantId: v2.id, canonicalVariantId: p.variants[0] }],
          actor: { userId: null, role: 'PLATFORM_ADMIN' },
          source: 'ADMIN',
          trust: 'VERIFIED',
          correlationId,
        });
      }),
    ).rejects.toMatchObject({ response: { code: 'IDENTITY_VARIANT_EVIDENCE_MISSING' } });
    expect(v.id).toBeTruthy();
  });

  it('7. disputes: PRODUCT ends the model link and keeps a request with the old links; VARIANT ends only that exact link', async () => {
    const b = await brand();
    const g1 = validGtin();
    const g2 = validGtin();
    const p = await product(b, [{ gtin: g1 }, { gtin: g2 }]);
    const s = await shop();
    const o = await offer(s, b);
    const v1 = await variant(s, o.id, { type: 'GTIN', value: g1 });
    const v2 = await variant(s, o.id, { type: 'GTIN', value: g2 });
    await confirm(s, o.id, v1.id).expect(200);
    await confirm(s, o.id, v2.id).expect(200);
    const commerce = await commerceSnapshot(o.id);
    const h = await admin();

    // VARIANT: only v2's exact link ends
    await f.http().post(`/api/v1/platform/identity/offers/${o.id}/dispute`).set(h()).send({ scope: 'VARIANT', reason: 'red is a different shade' }).expect(400);
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/dispute`)
      .set(h())
      .send({ scope: 'VARIANT', offer_variant_id: v2.id, reason: 'red is a different shade' })
      .expect(200);
    let snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap).toMatchObject({ canonical_product_id: p.id, identity_trust: 'CORROBORATED' });
    expect(snap.variant_links.map((l) => l.offer_variant_id)).toEqual([v1.id]);
    // the system re-check does not bring v2's link (or its evidence) back
    expect(await gate.reassess(o.id, 'test', correlationId)).toBe('UNCHANGED');

    // PRODUCT: the whole link ends, a request keeps what was linked
    const res = await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/dispute`)
      .set(h())
      .send({ scope: 'PRODUCT', reason: 'reported as a copy' })
      .expect(200);
    expect(res.body.after).toMatchObject({ canonical_product_id: null, identity_trust: null, variant_links: [] });
    const req = (await prisma.identityVerificationRequest.findUniqueOrThrow({ where: { id: res.body.request_id } }));
    expect(req).toMatchObject({ origin: 'ADMIN_DISPUTE', status: 'PENDING' });
    expect(req.missing).toContain('ADMIN_DECISION');
    expect(req.variantLinks).toEqual([{ offer_variant_id: v1.id, canonical_variant_id: p.variants[0] }]);
    expect(await commerceSnapshot(o.id)).toBe(commerce);

    // the store re-confirming does not settle an admin dispute
    const again = await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${req.id}/reconfirm`).set(s.h()).expect(200);
    expect(again.body).toMatchObject({ outcome: 'PENDING_ADMIN' });
    expect(again.body.missing).toContain('ADMIN_DECISION');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null });
    // the admin restores it, verified
    await f
      .http()
      .post(`/api/v1/platform/identity/requests/${req.id}/approve`)
      .set(h())
      .send({ inspection_note: 'checked the original packaging' })
      .expect(200);
    snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap).toMatchObject({ canonical_product_id: p.id, identity_trust: 'VERIFIED' });
    expect(snap.variant_links).toEqual([{ offer_variant_id: v1.id, canonical_variant_id: p.variants[0] }]);
  });

  it('8. evidence is append-only and trust never stands without a link (database-enforced)', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    await confirm(s, o.id, v.id).expect(200);
    const row = await prisma.identityEvidence.findFirstOrThrow({ where: { vendorOfferId: o.id } });
    await expect(prisma.$executeRawUnsafe(`UPDATE identity_evidence SET strength = 'WEAK' WHERE id = '${row.id}'`)).rejects.toThrow(/APPEND_ONLY/);
    await expect(prisma.$executeRawUnsafe(`DELETE FROM identity_evidence WHERE id = '${row.id}'`)).rejects.toThrow(/APPEND_ONLY/);
    await expect(prisma.$executeRawUnsafe('TRUNCATE identity_evidence')).rejects.toThrow(/APPEND_ONLY/);
    const other = await offer(s, b);
    await expect(
      prisma.vendorOffer.update({ where: { id: other.id }, data: { identityTrust: 'VERIFIED' } }),
    ).rejects.toThrow();
    // an INVALIDATION must point at evidence of the same offer
    await expect(
      prisma.identityEvidence.create({
        data: { vendorId: s.vendorId, vendorOfferId: other.id, canonicalProductId: p.id, kind: 'INVALIDATION', polarity: 'NEUTRAL', strength: 'NEUTRAL', scope: 'NONE', actorType: 'SYSTEM', invalidatesEvidenceId: row.id },
      }),
    ).rejects.toThrow();
    // the revision moves with the trust too (CAS covers it)
    const before = await offerRow(o.id);
    await prisma.$transaction(async (tx) => {
      await evidenceSvc.record(tx, { vendorOfferId: o.id, canonicalProductId: p.id, kind: 'ADMIN_INSPECTION', polarity: 'SUPPORTS', strength: 'STRONG', scope: 'PRODUCT' }, { type: 'SYSTEM', userId: null, role: 'TEST' }, correlationId);
      await identity.link(tx, { offerId: o.id, canonicalProductId: p.id, actor: { userId: null, role: 'PLATFORM_ADMIN' }, source: 'ADMIN', trust: 'VERIFIED', correlationId });
    });
    const after = await offerRow(o.id);
    expect(after.identityTrust).toBe('VERIFIED');
    expect(after.identityRevision).toBe(before.identityRevision + 1);
  });

  it("9. the store sees its own requests with sanitised evidence; another store can neither see nor act on them", async () => {
    const b = await brand();
    const sc = storeCode();
    const p = await product(b);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'EAN', value: sc }); // the store's own in-store code
    await approveCandidate(s, o.id, v.id, p.variants[0], 200);
    const mine = await f.http().get(`/api/v1/vendors/${s.vendorId}/identity-requests`).set(s.h()).expect(200);
    expect(mine.body.items).toHaveLength(1);
    const item = mine.body.items[0];
    expect(item.missing).toEqual(['STRONG_EVIDENCE']);
    const text = JSON.stringify(item);
    expect(text).not.toContain(sc);
    expect(text).not.toContain('actor_user_id');
    expect(text).not.toContain('payload');
    expect(item.evidence.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(['SELLER_CONFIRM', 'STORE_CODE']));

    const other = await shop();
    const theirs = await f.http().get(`/api/v1/vendors/${other.vendorId}/identity-requests`).set(other.h()).expect(200);
    expect(theirs.body.items).toEqual([]);
    await f.http().post(`/api/v1/vendors/${other.vendorId}/identity-requests/${item.id}/reconfirm`).set(other.h()).expect(404);
    await f.http().post(`/api/v1/vendors/${other.vendorId}/identity-requests/${item.id}/withdraw`).set(other.h()).expect(404);

    // the store withdraws: closed, its confirmation stops counting, the candidate is no longer "approved"
    await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${item.id}/withdraw`).set(s.h()).expect(200);
    expect((await prisma.identityVerificationRequest.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('WITHDRAWN');
    const inForce = await prisma.$transaction((tx) => evidenceSvc.inForce(tx, o.id, p.id));
    expect(inForce.some((e) => e.kind === 'SELLER_CONFIRM')).toBe(false);
  });

  it('10. D-1: a legacy link is converted explicitly (dry-run first, the database name typed back), then re-confirmed by the store', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    // a link made before the gate: no trust, no evidence
    await prisma.vendorOffer.update({ where: { id: o.id }, data: { canonicalProductId: p.id } });
    await prisma.offerVariant.update({ where: { id: v.id }, data: { canonicalVariantId: p.variants[0], matchProposalStatus: 'CONFIRMED' } });
    const commerce = await commerceSnapshot(o.id);
    const dbName = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    const lines: string[] = [];
    const print = (l: string) => lines.push(l);

    expect(await runLegacyReverify(['--offer', o.id], prisma as never, dbName, print)).toBe(0);
    expect(lines.join('\n')).toContain('1 legacy link(s)');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id }); // dry-run wrote nothing
    expect(await runLegacyReverify(['--apply', '--offer', o.id], prisma as never, dbName, print)).toBe(2);
    expect(await runLegacyReverify(['--apply', '--confirm-db', 'via_lab_main', '--offer', o.id], prisma as never, dbName, print)).toBe(2);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id });

    lines.length = 0;
    expect(await runLegacyReverify(['--apply', '--confirm-db', dbName, '--offer', o.id], prisma as never, dbName, print)).toBe(0);
    expect(lines.join('\n')).toContain('Converted 1, skipped 0, FAILED 0 of 1');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    const req = (await pendingOf(o.id))!;
    expect(req).toMatchObject({ origin: 'LEGACY_LINK', canonicalProductId: p.id });
    expect(req.variantLinks).toEqual([{ offer_variant_id: v.id, canonical_variant_id: p.variants[0] }]);
    expect(req.missing).toEqual(['CURRENT_SELLER_CONFIRMATION']);
    // idempotent: nothing left to convert
    lines.length = 0;
    await runLegacyReverify(['--apply', '--confirm-db', dbName, '--offer', o.id], prisma as never, dbName, print);
    expect(lines.join('\n')).toContain('Converted 0, skipped 0, FAILED 0 of 0');

    // the store re-confirms: strong evidence (its valid GTIN) -> linked again with the exact link
    const res = await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${req.id}/reconfirm`).set(s.h()).expect(200);
    expect(res.body).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap).toMatchObject({ canonical_product_id: p.id, identity_trust: 'CORROBORATED', variant_links: [{ offer_variant_id: v.id, canonical_variant_id: p.variants[0] }] });
    expect((await prisma.identityVerificationRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe('APPROVED');
    expect(await commerceSnapshot(o.id)).toBe(commerce);
  });

  it('11. a shopper report becomes evidence and one admin request; dismissing it leaves the link as it is', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    await confirm(s, o.id, v.id).expect(200);
    for (let i = 0; i < 2; i += 1) {
      const shopper = await f.account();
      await f
        .http()
        .post('/api/v1/me/match-reports')
        .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('rep') })
        .send({ offer_variant_id: v.id, note: 'not the same item' })
        .expect(201);
    }
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'REPORT' } })).toBe(2);
    const reqs = await prisma.identityVerificationRequest.findMany({ where: { vendorOfferId: o.id } });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ origin: 'REPORT', status: 'PENDING', missing: ['ADMIN_DECISION'] });
    // the store cannot withdraw a shopper's report
    const no = await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${reqs[0].id}/withdraw`).set(s.h()).expect(409);
    expect(code(no.body)).toBe('IDENTITY_REQUEST_NOT_WITHDRAWABLE');
    const h = await admin();
    await f.http().post(`/api/v1/platform/identity/requests/${reqs[0].id}/reject`).set(h()).send({ note: 'checked - it is the same item' }).expect(200);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id, identityTrust: 'CORROBORATED' });
  });

  it('12. rejection memory: the same evidence the admin rejected cannot be pushed again; the proposal is reopened for a new identifier', async () => {
    const b = await brand();
    const p = await product(b);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id);
    await approveCandidate(s, o.id, v.id, p.variants[0], 200);
    const req = (await pendingOf(o.id))!;
    const h = await admin();
    await f.http().post(`/api/v1/platform/identity/requests/${req.id}/reject`).set(h()).send({ note: 'different model' }).expect(200);
    const cand = await prisma.matchReviewCandidate.findFirstOrThrow({ where: { offerVariantId: v.id } });
    expect(cand.status).toBe('REJECTED');
    const again = await approveCandidate(s, o.id, v.id, p.variants[1], 409);
    expect(code(again.body)).toBe('IDENTITY_REJECTED_SAME_EVIDENCE');
    expect(await pendingOf(o.id)).toBeNull();
  });

  it('13. a linked offer re-checked after its data changed: a contradiction ends the link as a SYSTEM dispute; fixing it lets the store re-confirm', async () => {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    // another store's trusted offer on the model gives it a profile (MEN)
    const first = await shop();
    const fo = await offer(first, b);
    const fg = await variant(first, fo.id, { type: 'GTIN', value: g });
    await confirm(first, fo.id, fg.id).expect(200);
    await prisma.vendorOfferAudience.create({ data: { vendorOfferId: fo.id, vendorId: first.vendorId, audience: 'MEN' } });

    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    await prisma.vendorOfferAudience.create({ data: { vendorOfferId: o.id, vendorId: s.vendorId, audience: 'MEN' } });
    expect((await confirm(s, o.id, v.id).expect(200)).body.identity_gate.outcome).toBe('LINKED');

    await prisma.vendorOfferAudience.updateMany({ where: { vendorOfferId: o.id }, data: { audience: 'WOMEN' } });
    expect(await gate.reassess(o.id, 'a classification change', correlationId)).toBe('DISPUTED');
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    const req = (await pendingOf(o.id))!;
    expect(req.origin).toBe('SYSTEM_DISPUTE');
    expect(req.missing).toEqual(expect.arrayContaining(['OPPOSING_EVIDENCE', 'CURRENT_SELLER_CONFIRMATION']));
    // still contradicting: re-confirming does not link
    expect((await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${req.id}/reconfirm`).set(s.h()).expect(200)).body.outcome).toBe('PENDING_ADMIN');
    // fixed: re-confirming links again (system disputes are the store's to settle)
    await prisma.vendorOfferAudience.updateMany({ where: { vendorOfferId: o.id }, data: { audience: 'MEN' } });
    const ok = await f.http().post(`/api/v1/vendors/${s.vendorId}/identity-requests/${req.id}/reconfirm`).set(s.h()).expect(200);
    expect(ok.body).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
  });

  it('14. an admin rollback brings the recorded trust back with the link', async () => {
    const b = await brand();
    const p = await product(b);
    const s = await shop();
    const o = await offer(s, b);
    await variant(s, o.id);
    const h = await admin();
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${o.id}/link`)
      .set(h())
      .send({ canonical_product_id: p.id, reason: 'same model', inspection_note: 'checked label and photos' })
      .expect(200);
    const un = await f.http().delete(`/api/v1/platform/identity/offers/${o.id}/link`).set(h()).send({ reason: 'mistake?' }).expect(200);
    expect(un.body.after).toMatchObject({ canonical_product_id: null, identity_trust: null });
    await f.http().post(`/api/v1/platform/identity/changes/${un.body.audit_log_id}/revert`).set(h()).send({ reason: 'it was right' }).expect(200);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id, identityTrust: 'VERIFIED' });
  });

  it('15. a replayed confirmation (same idempotency key) answers the same and records no second confirmation', async () => {
    const b = await brand();
    const g = validGtin();
    await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    const headers = s.h();
    const url = `/api/v1/vendors/${s.vendorId}/offers/${o.id}/variants/${v.id}/match-confirmation`;
    const one = await f.http().post(url).set(headers).send({ decision: 'confirm' }).expect(200);
    const two = await f.http().post(url).set(headers).send({ decision: 'confirm' }).expect(200);
    expect(two.body).toEqual(one.body);
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'SELLER_CONFIRM' } })).toBe(1);
  });

  // ---------------------------------------------- trust must not outlive its evidence

  const clearIdentifier = (s: Shop, offerId: string, variantId: string) =>
    f
      .http()
      .put(`/api/v1/vendors/${s.vendorId}/offers/${offerId}/variants/${variantId}`)
      .set(s.h())
      .send({ identifier_type: null, identifier_value: null })
      .expect(200);

  it('16. CORROBORATED loses strong data evidence: an independent strong fact keeps the link; with none left the link ends (SYSTEM dispute), commerce untouched', async () => {
    const b = await brand();
    const g1 = validGtin();
    const g2 = validGtin();
    const p = await product(b, [{ gtin: g1 }, { gtin: g2 }]);
    const s = await shop();
    const o = await offer(s, b);
    const a = await variant(s, o.id); // no identifier: linked through the store's approval
    const b1 = await variant(s, o.id, { type: 'GTIN', value: g1 }); // proposals only, never confirmed
    const b2 = await variant(s, o.id, { type: 'GTIN', value: g2 });
    const linked = await approveCandidate(s, o.id, a.id, p.variants[0]);
    expect(linked.body.identity_gate).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
    const commerce = await commerceSnapshot(o.id);

    // one strong fact gone, an independent one left: the link stays
    await clearIdentifier(s, o.id, b1.id);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id, identityTrust: 'CORROBORATED' });
    expect(await pendingOf(o.id)).toBeNull();

    // the last strong fact gone: CORROBORATED no longer holds - the link ends
    await clearIdentifier(s, o.id, b2.id);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    const req = (await pendingOf(o.id))!;
    expect(req).toMatchObject({ origin: 'SYSTEM_DISPUTE', canonicalProductId: p.id });
    expect(req.missing).toContain('STRONG_EVIDENCE');
    const audit = await prisma.auditLog.findFirst({
      where: { entityType: 'VendorOffer', entityId: o.id, action: 'vendor_offer.identity_unlinked' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(JSON.stringify(audit)).toContain('no longer holds');
    expect(await commerceSnapshot(o.id)).toBe(commerce);
  });

  it('17. an exact link loses its evidence: only that exact link ends while the model holds; when no strong fact is left the model link ends too', async () => {
    const b = await brand();
    const g1 = validGtin();
    const g2 = validGtin();
    const p = await product(b, [{ gtin: g1 }, { gtin: g2 }]);
    const s = await shop();
    const o = await offer(s, b);
    const v1 = await variant(s, o.id, { type: 'GTIN', value: g1 });
    const v2 = await variant(s, o.id, { type: 'GTIN', value: g2 });
    await confirm(s, o.id, v1.id).expect(200);
    await confirm(s, o.id, v2.id).expect(200);
    const commerce = await commerceSnapshot(o.id);
    const h = await admin();
    const disputeVariant = (id: string) =>
      f
        .http()
        .post(`/api/v1/platform/identity/offers/${o.id}/dispute`)
        .set(h())
        .send({ scope: 'VARIANT', offer_variant_id: id, reason: 'a different shade' })
        .expect(200);

    await disputeVariant(v1.id);
    const snap = await prisma.$transaction((tx) => identity.snapshot(tx, o.id));
    expect(snap).toMatchObject({ canonical_product_id: p.id, identity_trust: 'CORROBORATED' });
    expect(snap.variant_links).toEqual([{ offer_variant_id: v2.id, canonical_variant_id: p.variants[1] }]);

    // v2's evidence was the last strong fact: the model link cannot stay CORROBORATED
    await disputeVariant(v2.id);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    const req = (await pendingOf(o.id))!;
    expect(req.origin).toBe('SYSTEM_DISPUTE');
    expect(req.missing).toContain('STRONG_EVIDENCE');
    expect(await commerceSnapshot(o.id)).toBe(commerce);
  });

  // ---------------------------------------------- durable re-checks and escalations

  /** A model linked CORROBORATED whose only strong fact is variant b1's GTIN. */
  async function linkedOnOneGtin() {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const a = await variant(s, o.id);
    const b1 = await variant(s, o.id, { type: 'GTIN', value: g });
    const res = await approveCandidate(s, o.id, a.id, p.variants[1]);
    expect(res.body.identity_gate).toMatchObject({ outcome: 'LINKED', trust: 'CORROBORATED' });
    return { p, s, o, b1 };
  }
  const recheckJobOf = (offerId: string) =>
    prisma.identityRecheckJob.findFirstOrThrow({
      where: { vendorOfferId: offerId, kind: 'RECHECK' },
      orderBy: { createdAt: 'desc' },
    });
  const makeDue = (jobId: string) =>
    prisma.identityRecheckJob.update({ where: { id: jobId }, data: { availableAt: new Date(Date.now() - 1000) } });

  it('18. a re-check that fails after a data change is never a silent success: the job stays FAILED (on the admin list), is retried after its backoff, and then ends the link', async () => {
    const { p, s, o, b1 } = await linkedOnOneGtin();
    const spy = jest.spyOn(gate, 'reassessIn').mockRejectedValueOnce(new Error('simulated re-check failure'));
    await clearIdentifier(s, o.id, b1.id); // the store's own change still succeeds
    spy.mockRestore();

    const job = await recheckJobOf(o.id);
    expect(job).toMatchObject({ status: 'FAILED', attemptCount: 1, lastError: 'simulated re-check failure' });
    expect(job.availableAt.getTime()).toBeGreaterThan(Date.now());
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id }); // not re-checked yet - and flagged:
    const h = await admin();
    const listed = await f.http().get('/api/v1/platform/identity/recheck-jobs').set(h()).expect(200);
    expect(listed.body.items.find((j: { id: string }) => j.id === job.id)).toMatchObject({
      status: 'FAILED',
      offer_id: o.id,
      attempt_count: 1,
      last_error: 'simulated re-check failure',
    });

    await recheck.runDue(); // not due before its backoff
    expect((await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('FAILED');
    await makeDue(job.id);
    await recheck.runDue(); // what the periodic tick does
    expect(await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'DONE',
      outcome: 'DISPUTED',
      lastError: null,
      attemptCount: 2,
    });
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    expect((await pendingOf(o.id))!.origin).toBe('SYSTEM_DISPUTE');
  });

  it('19. a re-check that keeps failing is given up visibly (DEAD, on the admin list); the admin retry completes it', async () => {
    const { p, s, o, b1 } = await linkedOnOneGtin();
    const spy = jest.spyOn(gate, 'reassessIn').mockRejectedValue(new Error('still failing'));
    try {
      await clearIdentifier(s, o.id, b1.id);
      let job = await recheckJobOf(o.id);
      while (job.attemptCount < RECHECK_MAX_ATTEMPTS) {
        await makeDue(job.id);
        await recheck.runDue();
        job = await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } });
      }
      expect(job).toMatchObject({ status: 'DEAD', attemptCount: RECHECK_MAX_ATTEMPTS, lastError: 'still failing' });
      await makeDue(job.id);
      expect(await recheck.runDue()).toBe(0); // DEAD is never picked up again on its own
    } finally {
      spy.mockRestore();
    }
    const job = await recheckJobOf(o.id);
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: p.id });
    const h = await admin();
    const dead = await f.http().get('/api/v1/platform/identity/recheck-jobs?status=DEAD').set(h()).expect(200);
    expect(dead.body.items.find((j: { id: string }) => j.id === job.id)).toMatchObject({ status: 'DEAD', offer_id: o.id, last_error: 'still failing' });
    // the store cannot see or retry it
    const denied = await f.http().post(`/api/v1/platform/identity/recheck-jobs/${job.id}/retry`).set(s.h());
    expect([401, 403]).toContain(denied.status);
    expect((await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DEAD');

    const retried = await f.http().post(`/api/v1/platform/identity/recheck-jobs/${job.id}/retry`).set(h()).expect(200);
    expect(retried.body).toMatchObject({ job_id: job.id, status: 'DONE', outcome: 'DISPUTED', error: null });
    expect(await offerRow(o.id)).toMatchObject({ canonicalProductId: null, identityTrust: null });
    // repeating the retry changes nothing
    const again = await f.http().post(`/api/v1/platform/identity/recheck-jobs/${job.id}/retry`).set(h()).expect(200);
    expect(again.body).toMatchObject({ status: 'DONE', outcome: 'DISPUTED' });
  });

  it('20. a shopper report whose escalation fails is never lost or doubled: the report is kept, the answer says QUEUED, the retry records it exactly once', async () => {
    const b = await brand();
    const g = validGtin();
    await product(b, [{ gtin: g }, {}]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    await confirm(s, o.id, v.id).expect(200);
    const shopper = await f.account();
    const report = (key: string) =>
      f
        .http()
        .post('/api/v1/me/match-reports')
        .set({ ...f.bearer(shopper.token), 'Idempotency-Key': key })
        .send({ offer_variant_id: v.id, note: 'not the same item' })
        .expect(201);

    const spy = jest.spyOn(gate, 'recordReport').mockRejectedValueOnce(new Error('simulated escalation failure'));
    const res = await report(f.unique('rep'));
    spy.mockRestore();
    expect(res.body.identity_escalation).toBe('RETRYING'); // failed, retry scheduled - not a misleading "done"
    expect(await prisma.matchReport.count({ where: { id: res.body.id } })).toBe(1);
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'REPORT' } })).toBe(0);
    const job = await prisma.identityRecheckJob.findFirstOrThrow({ where: { kind: 'REPORT', reportId: res.body.id } });
    expect(job).toMatchObject({ status: 'FAILED', lastError: 'simulated escalation failure', vendorOfferId: o.id });

    await makeDue(job.id);
    await recheck.runDue();
    expect((await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DONE');
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'REPORT' } })).toBe(1);
    const reqs = await prisma.identityVerificationRequest.findMany({ where: { vendorOfferId: o.id, status: 'PENDING' } });
    expect(reqs).toMatchObject([{ origin: 'REPORT', sourceRef: res.body.id }]);

    // the same shopper again (a new key): the same report - nothing doubled
    const again = await report(f.unique('rep'));
    expect(again.body).toMatchObject({ id: res.body.id, identity_escalation: 'RECORDED' });
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'REPORT' } })).toBe(1);
    expect(await prisma.identityRecheckJob.count({ where: { kind: 'REPORT', reportId: res.body.id } })).toBe(1);
    expect(await prisma.identityVerificationRequest.count({ where: { vendorOfferId: o.id } })).toBe(1);
  });

  // ------------------------------------- a report is about the link AS REPORTED

  /** A model with two variants (GTINs g1, g2); the store's v1 (g1) and v2 (g2) confirmed: exact links v1->cv0, v2->cv1. */
  async function reportable() {
    const b = await brand();
    const g1 = validGtin();
    const g2 = validGtin();
    const p = await product(b, [{ gtin: g1 }, { gtin: g2 }]);
    const s = await shop();
    const o = await offer(s, b);
    const v1 = await variant(s, o.id, { type: 'GTIN', value: g1 });
    const v2 = await variant(s, o.id, { type: 'GTIN', value: g2 });
    await confirm(s, o.id, v1.id).expect(200);
    await confirm(s, o.id, v2.id).expect(200);
    const shopper = await f.account();
    const h = await admin();
    const report = () =>
      f
        .http()
        .post('/api/v1/me/match-reports')
        .set({ ...f.bearer(shopper.token), 'Idempotency-Key': f.unique('rep') })
        .send({ offer_variant_id: v1.id, note: 'not the same item' })
        .expect(201);
    const disputeProduct = async () =>
      (
        await f
          .http()
          .post(`/api/v1/platform/identity/offers/${o.id}/dispute`)
          .set(h())
          .send({ scope: 'PRODUCT', reason: 'checking the label again' })
          .expect(200)
      ).body.request_id as string;
    const approve = (requestId: string) =>
      f
        .http()
        .post(`/api/v1/platform/identity/requests/${requestId}/approve`)
        .set(h())
        .send({ inspection_note: 'checked the label - same model' })
        .expect(200);
    /** runs `change` after the report committed, before its escalation runs */
    const beforeEscalation = (change: () => Promise<unknown>) => {
      const original = recheck.runNow.bind(recheck);
      return jest.spyOn(recheck, 'runNow').mockImplementationOnce(async (jobId: string) => {
        await change();
        return original(jobId);
      });
    };
    const reportEvidence = () => prisma.identityEvidence.count({ where: { vendorOfferId: o.id, kind: 'REPORT' } });
    const reportRequests = () => prisma.identityVerificationRequest.count({ where: { vendorOfferId: o.id, origin: 'REPORT' } });
    const jobOf = (reportId: string) => prisma.identityRecheckJob.findFirstOrThrow({ where: { kind: 'REPORT', reportId } });
    const notAppliedAudit = (reportId: string) =>
      prisma.auditLog.findFirst({ where: { action: 'match_report.identity_escalation_not_applied', entityId: reportId } });
    return { p, s, o, v1, v2, h, report, disputeProduct, approve, beforeEscalation, reportEvidence, reportRequests, jobOf, notAppliedAudit };
  }

  it('21. unlinked and linked again before the report is processed: STALE_LINK - kept against the old link, nothing put on the new one', async () => {
    const t = await reportable();
    const revisionAtReport = (await offerRow(t.o.id)).identityRevision;
    const spy = t.beforeEscalation(async () => t.approve(await t.disputeProduct()));
    const res = await t.report();
    spy.mockRestore();

    expect(res.body.identity_escalation).toBe('STALE_LINK');
    // the new link (same model, re-verified) stands and is not blamed for the old report
    const now = await offerRow(t.o.id);
    expect(now).toMatchObject({ canonicalProductId: t.p.id, identityTrust: 'VERIFIED' });
    expect(now.identityRevision).toBeGreaterThan(revisionAtReport);
    expect(await t.reportEvidence()).toBe(0);
    expect(await t.reportRequests()).toBe(0);
    // the report itself and what it was about are kept
    expect(await prisma.matchReport.count({ where: { id: res.body.id } })).toBe(1);
    expect(await t.jobOf(res.body.id)).toMatchObject({
      status: 'DONE',
      outcome: 'STALE_LINK',
      reportedCanonicalProductId: t.p.id,
      reportedCanonicalVariantId: t.p.variants[0],
      reportedIdentityRevision: revisionAtReport,
    });
    const audit = (await t.notAppliedAudit(res.body.id))!;
    expect(audit.beforeState).toMatchObject({ reported_link: { identity_revision: revisionAtReport, canonical_variant_id: t.p.variants[0] } });
    expect(audit.afterState).toMatchObject({ outcome: 'STALE_LINK', current_link: { canonical_product_id: t.p.id } });
  });

  it('22. unlinked before the report is processed: NOT_LINKED - nothing escalated, the dispute stays as it is', async () => {
    const t = await reportable();
    const spy = t.beforeEscalation(() => t.disputeProduct());
    const res = await t.report();
    spy.mockRestore();

    expect(res.body.identity_escalation).toBe('NOT_LINKED');
    expect(await offerRow(t.o.id)).toMatchObject({ canonicalProductId: null });
    expect(await t.reportEvidence()).toBe(0);
    const reqs = await prisma.identityVerificationRequest.findMany({ where: { vendorOfferId: t.o.id } });
    expect(reqs.map((r) => r.origin)).toEqual(['ADMIN_DISPUTE']);
    expect((await t.jobOf(res.body.id)).outcome).toBe('NOT_LINKED');
    expect((await t.notAppliedAudit(res.body.id))!.afterState).toMatchObject({ outcome: 'NOT_LINKED', current_link: { canonical_product_id: null } });
  });

  it('23. the link changes while the escalation waits for its retry: the retry finds STALE_LINK and blames neither the new state nor the model', async () => {
    const t = await reportable();
    const spy = jest.spyOn(gate, 'recordReport').mockRejectedValueOnce(new Error('simulated escalation failure'));
    const res = await t.report();
    spy.mockRestore();
    expect(res.body.identity_escalation).toBe('RETRYING');
    const job = await t.jobOf(res.body.id);
    expect(job.status).toBe('FAILED');

    // meanwhile the admin ends v1's exact link (the model link stays through v2)
    await f
      .http()
      .post(`/api/v1/platform/identity/offers/${t.o.id}/dispute`)
      .set(t.h())
      .send({ scope: 'VARIANT', offer_variant_id: t.v1.id, reason: 'a different shade' })
      .expect(200);
    expect(await offerRow(t.o.id)).toMatchObject({ canonicalProductId: t.p.id });

    await makeDue(job.id);
    await recheck.runDue();
    expect(await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: 'DONE', outcome: 'STALE_LINK' });
    expect(await t.reportEvidence()).toBe(0);
    expect(await t.reportRequests()).toBe(0);
    // v1 has no exact link any more: there is nothing to report on it now
    const shopper2 = await f.account();
    const none = await f
      .http()
      .post('/api/v1/me/match-reports')
      .set({ ...f.bearer(shopper2.token), 'Idempotency-Key': f.unique('rep') })
      .send({ offer_variant_id: t.v1.id })
      .expect(409);
    expect(code(none.body)).toBe('OFFER_NOT_MATCHED');
  });

  it('24. an escalation that keeps failing is FAILED (DEAD), never "queued"; the admin retry records it and the answer becomes RECORDED', async () => {
    const t = await reportable();
    const spy = jest.spyOn(gate, 'recordReport').mockRejectedValue(new Error('escalation keeps failing'));
    let reportId: string;
    try {
      const res = await t.report();
      reportId = res.body.id;
      expect(res.body.identity_escalation).toBe('RETRYING');
      let job = await t.jobOf(reportId);
      while (job.attemptCount < RECHECK_MAX_ATTEMPTS) {
        await makeDue(job.id);
        await recheck.runDue();
        job = await prisma.identityRecheckJob.findUniqueOrThrow({ where: { id: job.id } });
      }
      expect(job.status).toBe('DEAD');
      const again = await t.report();
      expect(again.body).toMatchObject({ id: reportId, identity_escalation: 'FAILED' });
    } finally {
      spy.mockRestore();
    }
    const job = await t.jobOf(reportId);
    const retried = await f.http().post(`/api/v1/platform/identity/recheck-jobs/${job.id}/retry`).set(t.h()).expect(200);
    expect(retried.body.status).toBe('DONE');
    expect(retried.body.outcome).toMatch(/^RECORDED /);
    expect(await t.reportEvidence()).toBe(1);
    expect(await t.reportRequests()).toBe(1);
    const last = await t.report();
    expect(last.body).toMatchObject({ id: reportId, identity_escalation: 'RECORDED' });
    expect(await t.reportEvidence()).toBe(1);
  });

  // ------------------- the link read before the report's transaction must be the one in it

  /** One model, one exact link: the store's v (GTIN g) -> cv0. */
  async function oneExactLink() {
    const b = await brand();
    const g = validGtin();
    const p = await product(b, [{ gtin: g }]);
    const s = await shop();
    const o = await offer(s, b);
    const v = await variant(s, o.id, { type: 'GTIN', value: g });
    expect((await confirm(s, o.id, v.id).expect(200)).body.identity_gate.outcome).toBe('LINKED');
    return { b, p, s, o, v };
  }
  const reportAs = (token: string, offerVariantId: string) =>
    f
      .http()
      .post('/api/v1/me/match-reports')
      .set({ ...f.bearer(token), 'Idempotency-Key': f.unique('rep') })
      .send({ offer_variant_id: offerVariantId, note: 'not the same item' });
  /** `change` commits AFTER the report's first read and BEFORE its transaction reads the link */
  function betweenReadAndTransaction(change: () => Promise<unknown>) {
    const reports = app.get(MatchReportsService) as unknown as {
      reportedLink: (tx: unknown, id: string) => Promise<unknown>;
    };
    const original = reports.reportedLink.bind(reports);
    return jest.spyOn(reports, 'reportedLink').mockImplementationOnce(async (tx: unknown, id: string) => {
      await change();
      return original(tx, id);
    });
  }
  async function nothingSavedFor(offerId: string, offerVariantId: string, reporterUserId: string, candidatesBefore: number) {
    expect(await prisma.matchReport.count({ where: { reporterUserId } })).toBe(0);
    expect(await prisma.identityRecheckJob.count({ where: { kind: 'REPORT', vendorOfferId: offerId } })).toBe(0);
    expect(await prisma.matchReviewCandidate.count({ where: { offerVariantId } })).toBe(candidatesBefore);
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: offerId, kind: 'REPORT' } })).toBe(0);
  }

  it('25. the identity revision moves between the read and the transaction (same model, same exact variant id): OFFER_MATCH_CHANGED and nothing is saved', async () => {
    const t = await oneExactLink();
    const shopper = await f.account();
    const before = await offerRow(t.o.id);
    const candidates = await prisma.matchReviewCandidate.count({ where: { offerVariantId: t.v.id } });
    // same model, same exact link - only the revision moves (the trust is raised)
    const spy = betweenReadAndTransaction(() =>
      prisma.$executeRaw`UPDATE vendor_offers SET "identityTrust" = 'VERIFIED' WHERE id = ${t.o.id}`,
    );
    const res = await reportAs(shopper.token, t.v.id);
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect(code(res.body)).toBe('OFFER_MATCH_CHANGED');
    const after = await offerRow(t.o.id);
    expect(after.canonicalProductId).toBe(before.canonicalProductId);
    expect(after.identityRevision).toBe(before.identityRevision + 1);
    expect((await prisma.offerVariant.findUniqueOrThrow({ where: { id: t.v.id } })).canonicalVariantId).toBe(t.p.variants[0]);
    await nothingSavedFor(t.o.id, t.v.id, shopper.userId, candidates);

    // reported again on the link as it is now: saved, about THAT revision
    const again = await reportAs(shopper.token, t.v.id).expect(201);
    expect(again.body.identity_escalation).toBe('RECORDED');
    expect(await prisma.identityRecheckJob.findFirstOrThrow({ where: { kind: 'REPORT', reportId: again.body.id } })).toMatchObject({
      reportedCanonicalProductId: t.p.id,
      reportedCanonicalVariantId: t.p.variants[0],
      reportedIdentityRevision: after.identityRevision,
    });
  });

  it('26. the model changes with the same exact variant id: OFFER_MATCH_CHANGED and nothing is saved', async () => {
    const t = await oneExactLink();
    const shopper = await f.account();
    const candidates = await prisma.matchReviewCandidate.count({ where: { offerVariantId: t.v.id } });
    const other = await product(t.b, []); // a second model of the same brand
    // the same canonical variant id now under ANOTHER model (e.g. a catalog
    // re-organisation), the offer with it - consistent at commit
    const spy = betweenReadAndTransaction(() =>
      prisma.$transaction([
        prisma.$executeRaw`UPDATE canonical_product_variants SET "canonicalProductId" = ${other.id} WHERE id = ${t.p.variants[0]}`,
        prisma.$executeRaw`UPDATE vendor_offers SET "canonicalProductId" = ${other.id} WHERE id = ${t.o.id}`,
      ]),
    );
    const res = await reportAs(shopper.token, t.v.id);
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect(code(res.body)).toBe('OFFER_MATCH_CHANGED');
    expect(await offerRow(t.o.id)).toMatchObject({ canonicalProductId: other.id });
    expect((await prisma.offerVariant.findUniqueOrThrow({ where: { id: t.v.id } })).canonicalVariantId).toBe(t.p.variants[0]);
    await nothingSavedFor(t.o.id, t.v.id, shopper.userId, candidates);
  });

  it('27. reports racing a link change: every saved report and job is about the link as it was - none about a state nobody saw', async () => {
    const t = await oneExactLink();
    const revision = (await offerRow(t.o.id)).identityRevision;
    const shoppers = await Promise.all([1, 2, 3, 4, 5].map(() => f.account()));
    const h = await admin();
    const [dispute, ...answers] = await Promise.all([
      f.http().post(`/api/v1/platform/identity/offers/${t.o.id}/dispute`).set(h()).send({ scope: 'PRODUCT', reason: 'checking the label again' }),
      ...shoppers.map((x) => reportAs(x.token, t.v.id)),
    ]);
    expect(dispute.status).toBe(200);
    expect(await offerRow(t.o.id)).toMatchObject({ canonicalProductId: null });

    const saved = answers.filter((r) => r.status === 201);
    for (const r of answers.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(['OFFER_MATCH_CHANGED', 'OFFER_NOT_MATCHED']).toContain(code(r.body));
    }
    // a saved report always has its one job, about the link as it was read
    const jobs = await prisma.identityRecheckJob.findMany({ where: { kind: 'REPORT', vendorOfferId: t.o.id } });
    expect(jobs).toHaveLength(saved.length);
    expect(await prisma.matchReport.count({ where: { reporterUserId: { in: shoppers.map((x) => x.userId) } } })).toBe(saved.length);
    for (const j of jobs) {
      expect(j).toMatchObject({
        reportedCanonicalProductId: t.p.id,
        reportedCanonicalVariantId: t.p.variants[0],
        reportedIdentityRevision: revision,
        status: 'DONE',
      });
      expect(['RECORDED', 'NOT_LINKED', 'STALE_LINK']).toContain((j.outcome ?? '').split(' ')[0]);
    }
    for (const r of saved) expect(['RECORDED', 'NOT_LINKED', 'STALE_LINK']).toContain(r.body.identity_escalation);
    // evidence only for reports escalated while the link was still that one
    const recorded = jobs.filter((j) => (j.outcome ?? '').startsWith('RECORDED')).length;
    expect(await prisma.identityEvidence.count({ where: { vendorOfferId: t.o.id, kind: 'REPORT' } })).toBe(recorded);
  });
});
