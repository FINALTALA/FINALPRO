// Phase 1 fixes - API verification from CURRENT SOURCE on the disposable clone: M-06, M-09 (+ M-04/M-05/M-07/M-08 preserved).
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import * as fs from 'fs';
import { AppModule } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/app.module';
import { HttpExceptionFilter } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/common/filters/http-exception.filter';
import { PrismaService } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/prisma/prisma.service';

const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const OUT = 'C:/Users/HP/AppData/Local/Temp/claude/79982163568dfcd8/f00a4770-f042-4cc6-aeb0-e99aea68b9f8/scratchpad/verify/fixes-results.json';
const R: { id: string; v: string; e: string }[] = [];
const rec = (id: string, pass: boolean, e: unknown) => R.push({ id, v: pass ? 'PASS' : 'FAIL', e: typeof e === 'string' ? e : JSON.stringify(e) });
let n = 0; const key = () => `fix-${Date.now()}-${n++}`; const W = () => Math.random().toString(36).slice(2, 8);

describe('Phase 1 fixes (clone)', () => {
  let app: INestApplication; let prisma: PrismaService; let http: () => any;
  const tok: Record<string, string> = {};
  beforeAll(async () => {
    if (new URL(process.env.DATABASE_URL!).pathname.slice(1) !== 'via_marketplace_test_20261127') throw new Error('not the clone');
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter()); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init(); prisma = app.get(PrismaService); http = () => app.getHttpServer();
    for (const [name, i] of [['admin', 3], ['customer', 2], ['owner', 0], ['reviewer', 4]] as const) {
      const r = await request(http()).post('/api/v1/auth/login').send({ phone: roster[i].phone, password: roster[i].password });
      tok[name] = r.body.session_token;
    }
  });
  afterAll(async () => { fs.writeFileSync(OUT, JSON.stringify(R, null, 1)); await app.close(); });
  const as = (who: string | null, r: request.Test) => (who ? r.set('Authorization', 'Bearer ' + tok[who]) : r);
  const post = (who: string, path: string, body: object) => request(http()).post('/api/v1' + path).set('Authorization', 'Bearer ' + tok[who]).set('Idempotency-Key', key()).send(body);
  const patch = (who: string, path: string, body: object) => request(http()).patch('/api/v1' + path).set('Authorization', 'Bearer ' + tok[who]).set('Idempotency-Key', key()).send(body);

  it('M-06 restriction reason: admin reads keep it after reload, nobody else ever sees it', async () => {
    const reason = 'سبب تقييد تحقق M06 ' + W();
    const cat = (await post('admin', '/categories', { name_ar: 'تصنيف م06 ' + W(), name_en: 'M06 cat ' + W(), confirm_despite_duplicate_warning: true })).body;
    const child = (await post('admin', '/categories', { name_ar: 'فرع م06 ' + W(), name_en: 'M06 child ' + W(), parent_id: cat.id, confirm_despite_duplicate_warning: true })).body;
    await post('admin', `/categories/${child.id}/restrict`, { reason });
    const adminList = (await as('admin', request(http()).get('/api/v1/categories'))).body.find((c: any) => c.id === child.id);
    const adminGet = (await as('admin', request(http()).get('/api/v1/categories/' + child.id))).body;
    const adminParent = (await as('admin', request(http()).get('/api/v1/categories/' + cat.id))).body;
    rec('M-06 categories: admin list + get + children carry the reason', adminList?.restriction_reason === reason && adminGet.restriction_reason === reason && adminParent.children?.[0]?.restriction_reason === reason, { list: adminList?.restriction_reason, get: adminGet.restriction_reason, child: adminParent.children?.[0]?.restriction_reason });
    for (const who of [null, 'customer', 'owner', 'reviewer']) {
      const l = (await as(who, request(http()).get('/api/v1/categories'))).body.find((c: any) => c.id === child.id);
      const g = (await as(who, request(http()).get('/api/v1/categories/' + child.id))).body;
      const p = (await as(who, request(http()).get('/api/v1/categories/' + cat.id))).body;
      const leaked = JSON.stringify([l, g, p]).includes(reason) || 'restriction_reason' in (l ?? {}) || 'restriction_reason' in g;
      rec(`M-06 categories: ${who ?? 'anonymous'} never sees the reason (field absent)`, !leaked && l?.is_restricted === true, { field: 'restriction_reason' in (l ?? {}), restricted: l?.is_restricted });
    }
    const bad = await request(http()).get('/api/v1/categories').set('Authorization', 'Bearer not-a-session');
    rec('M-06 categories: invalid session is treated as public', !JSON.stringify(bad.body).includes(reason), bad.status);
    await post('admin', `/categories/${child.id}/unrestrict`, {});
    const after = (await as('admin', request(http()).get('/api/v1/categories/' + child.id))).body;
    rec('M-06 categories: after unrestrict the reason is cleared', after.is_restricted === false && !after.restriction_reason, { restricted: after.is_restricted, reason: after.restriction_reason });

    const brand = (await prisma.brand.findFirst({ select: { id: true } }))!.id;
    const prod = (await post('admin', '/canonical-products', { brand_id: brand, category_id: cat.id, model_name: 'M06 product ' + W(), confirm_despite_duplicate_warning: true })).body;
    await post('admin', `/canonical-products/${prod.id}/variants`, { structural_attributes: { size: 'S' } });
    for (const to of ['PENDING_REVIEW', 'PUBLISHED']) await post('admin', `/canonical-products/${prod.id}/status-transition`, { to_status: to });
    const preason = 'سبب تقييد منتج M06 ' + W();
    await post('admin', `/canonical-products/${prod.id}/restrict`, { reason: preason });
    const ag = (await as('admin', request(http()).get('/api/v1/canonical-products/' + prod.id))).body;
    const al = (await as('admin', request(http()).get('/api/v1/canonical-products'))).body.find((p: any) => p.id === prod.id);
    rec('M-06 canonical: admin get + list carry the reason after reload', ag.restriction_reason === preason && al?.restriction_reason === preason, { get: ag.restriction_reason, list: al?.restriction_reason });
    for (const who of [null, 'customer', 'owner']) {
      const g = (await as(who, request(http()).get('/api/v1/canonical-products/' + prod.id))).body;
      const l = (await as(who, request(http()).get('/api/v1/canonical-products'))).body.find((p: any) => p.id === prod.id);
      rec(`M-06 canonical: ${who ?? 'anonymous'} sees the published product without the reason`, g.id === prod.id && !('restriction_reason' in g) && !!l && !('restriction_reason' in l) && !JSON.stringify([g, l]).includes(preason), { status: g.status, field: 'restriction_reason' in g });
    }
    // M-08 preserved: a DRAFT product stays hidden from the public and visible to the admin
    const draft = (await post('admin', '/canonical-products', { brand_id: brand, category_id: cat.id, model_name: 'M06 draft ' + W(), confirm_despite_duplicate_warning: true })).body;
    const pubDraft = await request(http()).get('/api/v1/canonical-products/' + draft.id);
    const admDraft = await as('admin', request(http()).get('/api/v1/canonical-products/' + draft.id));
    rec('M-08 preserved: DRAFT 404 for the public, 200 for the admin', pubDraft.status === 404 && admDraft.status === 200, [pubDraft.status, admDraft.status]);
  });

  it('M-09 brand rename follows the duplicate rules', async () => {
    const base = 'Fixbrand' + W();
    const a = (await post('admin', '/brands', { name: base, confirm_despite_duplicate_warning: true })).body;
    const b = (await post('admin', '/brands', { name: 'Other' + W(), confirm_despite_duplicate_warning: true })).body;
    const exact = await patch('admin', '/brands/' + b.id, { name: base });
    const exactCase = await patch('admin', '/brands/' + b.id, { name: '  ' + base.toUpperCase() + '  ' });
    const exactConfirm = await patch('admin', '/brands/' + b.id, { name: base.toLowerCase(), confirm_despite_duplicate_warning: true });
    rec('M-09 exact duplicate (case/spaces, even with confirm) -> 409 BRAND_ALREADY_EXISTS', [exact, exactCase, exactConfirm].every((r) => r.status === 409 && r.body.error.code === 'BRAND_ALREADY_EXISTS'), [exact, exactCase, exactConfirm].map((r) => `${r.status} ${r.body?.error?.code}`));
    const similar = await patch('admin', '/brands/' + b.id, { name: base + 'x' });
    const selfInDetails = (similar.body?.error?.details ?? []).some((d: any) => d.id === b.id);
    rec('M-09 similar name -> 409 POSSIBLE_DUPLICATE with details (never itself)', similar.status === 409 && similar.body.error.code === 'POSSIBLE_DUPLICATE' && !selfInDetails && (similar.body.error.details ?? []).some((d: any) => d.id === a.id), { status: similar.status, code: similar.body?.error?.code, details: (similar.body?.error?.details ?? []).map((d: any) => d.name) });
    const confirmed = await patch('admin', '/brands/' + b.id, { name: base + 'x', confirm_despite_duplicate_warning: true });
    const row = await prisma.brand.findUnique({ where: { id: b.id } });
    rec('M-09 similar name with explicit confirmation -> 200 and saved', confirmed.status === 200 && row!.name === base + 'x', { status: confirmed.status, db: row?.name });
    const same = await patch('admin', '/brands/' + a.id, { name: base });
    const caseOnly = await patch('admin', '/brands/' + a.id, { name: base.toUpperCase() });
    rec('M-09 keeping its own name / changing only its case is allowed', same.status === 200 && caseOnly.status === 200, [same.status, caseOnly.status, caseOnly.body?.error?.code]);
    const distinct = await patch('admin', '/brands/' + b.id, { name: 'Zq' + W() + W() });
    rec('M-09 a clearly different name is saved without warnings', distinct.status === 200, distinct.status);
    const nonAdmin = await patch('owner', '/brands/' + b.id, { name: 'x' + W() });
    rec('M-09 non-admin rename refused', nonAdmin.status === 403, nonAdmin.status);
    const badType = await patch('admin', '/brands/' + b.id, { name: 'Y' + W(), confirm_despite_duplicate_warning: 'yes' });
    rec('M-09 invalid confirm flag refused', badType.status === 400, badType.status);
    const created = await post('admin', '/brands', { name: base });
    rec('M-09 regression: create still warns on the same name', created.status === 409, `${created.status} ${created.body?.error?.code}`);
  });

  it('Preserved: M-04, M-05, M-07', async () => {
    const blank = await post('admin', '/categories', { name_ar: '  ', name_en: 'x', confirm_despite_duplicate_warning: true });
    const p = (await post('admin', '/categories', { name_ar: 'أب حفظ ' + W(), name_en: 'Keep parent ' + W(), confirm_despite_duplicate_warning: true })).body;
    await post('admin', '/categories', { name_ar: 'ابن حفظ ' + W(), name_en: 'Keep child ' + W(), parent_id: p.id, confirm_despite_duplicate_warning: true });
    const del = await request(http()).delete('/api/v1/categories/' + p.id).set('Authorization', 'Bearer ' + tok.admin);
    rec('M-04 preserved: blank name -> 400', blank.status === 400, blank.status);
    rec('M-05 preserved: parent with child -> 409 CATEGORY_HAS_CHILDREN', del.status === 409 && del.body.error.code === 'CATEGORY_HAS_CHILDREN', del.status);
    const brand = (await prisma.brand.findFirst({ select: { id: true } }))!.id;
    const prod = (await post('admin', '/canonical-products', { brand_id: brand, category_id: p.id, model_name: 'Keep M07 ' + W(), confirm_despite_duplicate_warning: true })).body;
    const burst = await Promise.all(Array.from({ length: 8 }, () => post('admin', `/canonical-products/${prod.id}/variants`, { structural_attributes: { size: 'M', color: 'RED' } })));
    rec('M-07 preserved: 8 concurrent identical variants -> one row', burst.filter((r) => r.status === 201).length === 1 && (await prisma.canonicalProductVariant.count({ where: { canonicalProductId: prod.id } })) === 1, burst.map((r) => r.status));
  });
});
