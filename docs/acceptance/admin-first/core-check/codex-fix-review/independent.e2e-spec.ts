// Independent verification of Codex's M-08 / M-07 / M-04 / M-05 fixes.
// Runs the CURRENT source (ts-jest) against the disposable clone via_marketplace_test_20261127.
// Every status change is restored in afterAll; created rows are disposable test data.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import * as fs from 'fs';
import { AppModule } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/app.module';
import { HttpExceptionFilter } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/common/filters/http-exception.filter';
import { PrismaService } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/prisma/prisma.service';

const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const OUT = 'C:/Users/HP/AppData/Local/Temp/claude/79982163568dfcd8/f00a4770-f042-4cc6-aeb0-e99aea68b9f8/scratchpad/verify/results.json';
const R: { id: string; v: string; e: string }[] = [];
const rec = (id: string, pass: boolean, e: unknown) => { R.push({ id, v: pass ? 'PASS' : 'FAIL', e: typeof e === 'string' ? e : JSON.stringify(e) }); };
let n = 0; const key = () => `indep-${Date.now()}-${n++}`;

describe('Independent verification (clone)', () => {
  let app: INestApplication; let prisma: PrismaService; let http: () => any;
  const tok: Record<string, string> = {};
  let P: { id: string; model: string; offer: string; slug: string; variant: string };
  const originalStatus: Record<string, string> = {};

  beforeAll(async () => {
    const db = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    if (db !== 'via_marketplace_test_20261127') throw new Error('refusing: not the disposable clone (' + db + ')');
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init(); prisma = app.get(PrismaService); http = () => app.getHttpServer();
    for (const [name, i] of [['admin', 3], ['customer', 2], ['owner', 0], ['reviewer', 4]] as const) {
      const r = await request(http()).post('/api/v1/auth/login').send({ phone: roster[i].phone, password: roster[i].password });
      if (!r.body.session_token) throw new Error('login ' + name + ' ' + JSON.stringify(r.body));
      tok[name] = r.body.session_token;
    }
    const rows = await prisma.$queryRaw<any[]>`
      SELECT p.id, p."modelName" AS model, o.id AS offer, v.slug, ov.id AS variant
        FROM canonical_products p
        JOIN canonical_product_variants cv ON cv."canonicalProductId" = p.id
        JOIN offer_variants ov ON ov."canonicalVariantId" = cv.id
        JOIN vendor_offers o ON o.id = ov."vendorOfferId"
        JOIN vendors v ON v.id = o."vendorId"
       WHERE p.status = 'PUBLISHED' AND o.status = 'ACTIVE' AND v.status = 'ACTIVE' AND v."storefrontPublished"
         AND NOT EXISTS (SELECT 1 FROM offer_platform_holds h WHERE h."vendorOfferId" = o.id AND h."releasedAt" IS NULL)
         AND EXISTS (SELECT 1 FROM reviews r WHERE r."canonicalProductId" = p.id AND r."moderationStatus" = 'VISIBLE')
       ORDER BY p.id LIMIT 1`;
    P = rows[0]; originalStatus[P.id] = 'PUBLISHED';
  });

  afterAll(async () => {
    for (const [id, st] of Object.entries(originalStatus)) await prisma.canonicalProduct.update({ where: { id }, data: { status: st as any } });
    fs.writeFileSync(OUT, JSON.stringify(R, null, 1));
    await app.close();
  });

  const get = (path: string, who?: string) => { const r = request(http()).get('/api/v1' + path); return who ? r.set('Authorization', 'Bearer ' + tok[who]) : r; };
  const has = (body: unknown) => JSON.stringify(body).includes(P.id);

  it('M-08 public surfaces hide every non-PUBLISHED status; admin keeps access', async () => {
    // favourite + follow while still PUBLISHED
    const fav = await request(http()).post('/api/v1/favorites').set('Authorization', 'Bearer ' + tok.customer).set('Idempotency-Key', key())
      .send({ target_type: 'PRODUCT', canonical_product_id: P.id });
    await request(http()).put('/api/v1/customers/me/following/' + P.slug).set('Authorization', 'Bearer ' + tok.customer).set('Idempotency-Key', key());
    const probe = async () => ({
      list: has((await get('/canonical-products')).body),
      get: (await get('/canonical-products/' + P.id)).status,
      variants: (await get('/canonical-products/' + P.id + '/variants')).status,
      card: (await get('/canonical-products/' + P.id + '/comparison-card')).status,
      storeCmp: (await get('/canonical-products/' + P.id + '/store-comparison')).status,
      cross: has((await get('/comparison/cross?products=' + P.id)).body),
      discovery: has((await get('/discovery/all?q=' + encodeURIComponent(P.model))).body),
      reviews: (await get('/canonical-products/' + P.id + '/reviews')).status,
      favourites: has((await get('/favorites', 'customer')).body),
      followFeed: has((await get('/customers/me/following/feed', 'customer')).body),
      offerDetail: (await get(`/storefronts/${P.slug}/offers/${P.offer}`)).status,
      customerGet: (await get('/canonical-products/' + P.id, 'customer')).status,
      ownerGet: (await get('/canonical-products/' + P.id, 'owner')).status,
      reviewerGet: (await get('/canonical-products/' + P.id, 'reviewer')).status,
      adminGet: (await get('/canonical-products/' + P.id, 'admin')).status,
      adminVariants: (await get('/canonical-products/' + P.id + '/variants', 'admin')).status,
      adminList: has((await get('/canonical-products', 'admin')).body),
      badToken: (await request(http()).get('/api/v1/canonical-products/' + P.id).set('Authorization', 'Bearer not-a-real-session')).status,
    });
    const base = await probe();
    rec('M-08 baseline (PUBLISHED) visible everywhere', base.list && base.get === 200 && base.card === 200 && base.storeCmp === 200 && base.discovery && base.reviews === 200 && base.favourites, { fav: fav.status, ...base });
    for (const st of ['DRAFT', 'PENDING_REVIEW', 'ARCHIVED', 'MERGED']) {
      await prisma.canonicalProduct.update({ where: { id: P.id }, data: { status: st as any } });
      const r = await probe();
      const hidden = !r.list && r.get === 404 && r.variants === 404 && r.card === 404 && r.storeCmp === 404 && !r.cross && !r.discovery && !r.favourites && !r.followFeed && [r.customerGet, r.ownerGet, r.reviewerGet, r.badToken].every((s) => s === 404);
      const admin = r.adminGet === 200 && r.adminVariants === 200 && r.adminList;
      rec(`M-08 ${st}: hidden on fixed public surfaces, admin keeps access`, hidden && admin, r);
      rec(`M-08 ${st}: /canonical-products/:id/reviews (listed in the requirement)`, r.reviews === 404, `reviews=${r.reviews}`);
      rec(`M-08 ${st}: offer product-detail page /storefronts/:slug/offers/:offerId`, r.offerDetail !== 200, `offerDetail=${r.offerDetail} (offer-based page; canonical status not checked)`);
    }
    await prisma.canonicalProduct.update({ where: { id: P.id }, data: { status: 'PUBLISHED' } });
    const back = await probe();
    rec('M-08 restore PUBLISHED: visible again', back.get === 200 && back.discovery && back.favourites, back);
    if (fav.body?.id) await request(http()).delete('/api/v1/favorites/' + fav.body.id).set('Authorization', 'Bearer ' + tok.customer).set('Idempotency-Key', key());
    await request(http()).delete('/api/v1/customers/me/following/' + P.slug).set('Authorization', 'Bearer ' + tok.customer).set('Idempotency-Key', key());
  });

  it('M-07 duplicate variants under concurrency', async () => {
    const brand = (await prisma.brand.findFirst({ select: { id: true } }))!.id;
    const category = (await prisma.category.findFirst({ where: { isRestricted: false, nameAr: { not: '' } }, select: { id: true } }))!.id;
    const prod = await request(http()).post('/api/v1/canonical-products').set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key())
      .send({ brand_id: brand, category_id: category, model_name: 'Indep M07 ' + Date.now(), confirm_despite_duplicate_warning: true });
    const pid = prod.body.id;
    const create = (attrs: unknown) => request(http()).post(`/api/v1/canonical-products/${pid}/variants`).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ structural_attributes: attrs });
    const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => create(i % 2 ? { size: 'L', color: 'BLACK' } : { color: 'BLACK', size: 'L' })));
    const codes = burst.map((r) => r.status).sort();
    const count = await prisma.canonicalProductVariant.count({ where: { canonicalProductId: pid } });
    rec('M-07 12 concurrent identical creates (mixed key order) -> exactly one row', codes.filter((c) => c === 201).length === 1 && codes.filter((c) => c === 409).length === 11 && count === 1, { codes, rows: count, code409: burst.find((r) => r.status === 409)?.body?.error?.code });
    const nested = await Promise.all([create({ size: 'M', dims: { w: 1, h: 2 } }), create({ dims: { h: 2, w: 1 }, size: 'M' })]);
    rec('M-07 nested objects compared by value', nested.map((r) => r.status).sort().join() === '201,409', nested.map((r) => r.status));
    const distinct = await Promise.all([create({ size: 'S' }), create({ size: 's' }), create({ size: 'S', color: 'RED' }), create({ size: 1 }), create({ size: '1' })]);
    rec('M-07 distinct attribute sets still accepted (case, extra key, number vs string)', distinct.every((r) => r.status === 201), distinct.map((r) => r.status));
    // parallel creates on two different products are not blocked by each other
    const other = await request(http()).post('/api/v1/canonical-products').set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key())
      .send({ brand_id: brand, category_id: category, model_name: 'Indep M07b ' + Date.now(), confirm_despite_duplicate_warning: true });
    const cross = await Promise.all([create({ size: 'XL' }), request(http()).post(`/api/v1/canonical-products/${other.body.id}/variants`).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ structural_attributes: { size: 'XL' } })]);
    rec('M-07 same attributes on two different products both allowed', cross.every((r) => r.status === 201), cross.map((r) => r.status));
    // merge still works with matching variants
    const loser = await request(http()).post('/api/v1/canonical-products').set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key())
      .send({ brand_id: brand, category_id: category, model_name: 'Indep M07 loser ' + Date.now(), confirm_despite_duplicate_warning: true });
    await request(http()).post(`/api/v1/canonical-products/${loser.body.id}/variants`).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ structural_attributes: { size: 'S' } });
    const merge = await request(http()).post(`/api/v1/canonical-products/${loser.body.id}/merge`).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ into_canonical_product_id: pid });
    rec('M-07 merge regression: matching variants still merge', merge.status < 300, `${merge.status} ${merge.body?.error?.code ?? ''}`);
    const nonAdmin = await request(http()).post(`/api/v1/canonical-products/${pid}/variants`).set('Authorization', 'Bearer ' + tok.owner).set('Idempotency-Key', key()).send({ structural_attributes: { size: 'Z' } });
    rec('M-07 non-admin still refused', nonAdmin.status === 403, nonAdmin.status);
    const missing = await request(http()).post('/api/v1/canonical-products/00000000-0000-4000-8000-000000000000/variants').set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ structural_attributes: { size: 'S' } });
    rec('M-07 unknown product -> 404 (lock path)', missing.status === 404, missing.status);
  });

  it('M-04 category names trimmed and non-empty', async () => {
    const post = (b: object) => request(http()).post('/api/v1/categories').set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send({ confirm_despite_duplicate_warning: true, ...b });
    const blanks = await Promise.all([post({ name_ar: '   ', name_en: 'x' }), post({ name_ar: 'x', name_en: '' }), post({ name_ar: '\t\n', name_en: 'x' }), post({ name_ar: '\u00a0', name_en: 'x' }), post({ name_en: 'x' })]);
    rec('M-04 create: blank/whitespace/NBSP/missing names -> 400', blanks.every((r) => r.status === 400), blanks.map((r) => r.status));
    const zw = await post({ name_ar: '\u200b', name_en: 'Indep zero-width ' + Date.now() });
    rec('M-04 note: zero-width space only (not trimmed by JS trim)', true, `status=${zw.status} (informational)`);
    const ok = await post({ name_ar: '  تصنيف مستقل  ', name_en: '  Indep ' + Date.now() + '  ' });
    const row = await prisma.category.findUnique({ where: { id: ok.body.id } });
    rec('M-04 create stores trimmed names', ok.status === 201 && row!.nameAr === 'تصنيف مستقل' && !row!.nameEn.startsWith(' ') && !row!.nameEn.endsWith(' '), { status: ok.status, ar: row?.nameAr, en: row?.nameEn });
    const patch = (b: object) => request(http()).patch('/api/v1/categories/' + ok.body.id).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key()).send(b);
    const ups = await Promise.all([patch({ name_ar: '  ' }), patch({ name_en: null }), patch({ name_ar: '' })]);
    rec('M-04 update: blank/null names -> 400', ups.every((r) => r.status === 400), ups.map((r) => r.status));
    const partial = await patch({ name_en: '  Indep renamed ' + Date.now() + ' ' });
    const after = await prisma.category.findUnique({ where: { id: ok.body.id } });
    rec('M-04 update: partial update trimmed, other name untouched', partial.status === 200 && after!.nameAr === 'تصنيف مستقل' && after!.nameEn === after!.nameEn.trim(), { status: partial.status, ar: after?.nameAr, en: after?.nameEn });
    if (zw.status === 201) await request(http()).delete('/api/v1/categories/' + zw.body.id).set('Authorization', 'Bearer ' + tok.admin).set('Idempotency-Key', key());
  });

  it('M-05 parent with children cannot be deleted; no orphaning under concurrency', async () => {
    const admin = 'Bearer ' + tok.admin;
    const mk = (b: object) => request(http()).post('/api/v1/categories').set('Authorization', admin).set('Idempotency-Key', key()).send({ confirm_despite_duplicate_warning: true, ...b });
    const del = (id: string) => request(http()).delete('/api/v1/categories/' + id).set('Authorization', admin).set('Idempotency-Key', key());
    const parent = (await mk({ name_ar: 'أب مستقل', name_en: 'Indep parent ' + Date.now() })).body;
    const child = (await mk({ name_ar: 'ابن مستقل', name_en: 'Indep child ' + Date.now(), parent_id: parent.id })).body;
    const blocked = await del(parent.id);
    const c = await prisma.category.findUnique({ where: { id: child.id } });
    rec('M-05 delete parent with child -> 409 CATEGORY_HAS_CHILDREN, child keeps its parent', blocked.status === 409 && blocked.body.error.code === 'CATEGORY_HAS_CHILDREN' && c!.parentId === parent.id, { status: blocked.status, code: blocked.body?.error?.code, childParent: c?.parentId === parent.id });
    const leaf = await del(child.id); const thenParent = await del(parent.id);
    rec('M-05 leaf delete then parent delete succeed', leaf.status === 204 && thenParent.status === 204, [leaf.status, thenParent.status]);
    let orphans = 0; const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      const p = (await mk({ name_ar: 'سباق ' + i, name_en: `Indep race ${Date.now()} ${i}` })).body;
      const [k, d] = await Promise.all([mk({ name_ar: 'فرع سباق ' + i, name_en: `Indep race child ${Date.now()} ${i}`, parent_id: p.id }), del(p.id)]);
      outcomes.push(`${k.status}/${d.status}`);
      if (k.status === 201) { const row = await prisma.category.findUnique({ where: { id: k.body.id } }); if (row && row.parentId === null) orphans++; await del(k.body.id); }
      if (d.status !== 204) await del(p.id);
    }
    rec('M-05 concurrent create-child vs delete-parent never orphans (8 rounds)', orphans === 0, { orphans, outcomes });
    const moveTarget = (await mk({ name_ar: 'هدف نقل', name_en: 'Indep move ' + Date.now() })).body;
    const mover = (await mk({ name_ar: 'منقول', name_en: 'Indep mover ' + Date.now() })).body;
    const [mv, dl] = await Promise.all([request(http()).patch('/api/v1/categories/' + mover.id).set('Authorization', admin).set('Idempotency-Key', key()).send({ parent_id: moveTarget.id }), del(moveTarget.id)]);
    const moverRow = await prisma.category.findUnique({ where: { id: mover.id } });
    rec('M-05 concurrent re-parent vs delete-parent never orphans', !(mv.status === 200 && dl.status === 204 && moverRow!.parentId === null), { move: mv.status, del: dl.status, parent: moverRow?.parentId });
    const inUse = await prisma.$queryRaw<{ id: string }[]>`SELECT "categoryId" AS id FROM canonical_products LIMIT 1`;
    const used = await del(inUse[0].id);
    rec('M-05 regression: category in use still refused', used.status === 409 && used.body.error.code === 'CATEGORY_IN_USE', used.status);
    const nonAdmin = await request(http()).delete('/api/v1/categories/' + inUse[0].id).set('Authorization', 'Bearer ' + tok.owner);
    rec('M-05 non-admin delete refused', nonAdmin.status === 403, nonAdmin.status);
  });
});
