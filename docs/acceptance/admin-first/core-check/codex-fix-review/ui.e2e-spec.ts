// UI verification (Chrome + Edge) of the M-04/M-05 frontend changes and admin access to unpublished products (M-08),
// against the CURRENT source: the API runs in-process from src and listens on :3222; web :3223 = synced test copy.
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import { AppModule } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/app.module';
import { HttpExceptionFilter } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/common/filters/http-exception.filter';
import { PrismaService } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/prisma/prisma.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');

const WEB = 'http://127.0.0.1:3223';
const DIR = 'C:/Users/HP/AppData/Local/Temp/claude/79982163568dfcd8/f00a4770-f042-4cc6-aeb0-e99aea68b9f8/scratchpad/verify';
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const R: { id: string; v: string; e: string }[] = [];
const rec = (id: string, pass: boolean, e: unknown) => R.push({ id, v: pass ? 'PASS' : 'FAIL', e: typeof e === 'string' ? e : JSON.stringify(e) });

describe('UI verification', () => {
  let app: INestApplication; let prisma: PrismaService;
  beforeAll(async () => {
    if (new URL(process.env.DATABASE_URL!).pathname.slice(1) !== 'via_marketplace_test_20261127') throw new Error('not the clone');
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.setGlobalPrefix('api/v1'); app.enableCors({ origin: true, credentials: true });
    app.useGlobalFilters(new HttpExceptionFilter()); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(3222, '127.0.0.1'); prisma = app.get(PrismaService);
  });
  afterAll(async () => { fs.writeFileSync(DIR + '/ui-results.json', JSON.stringify(R, null, 1)); await app.close(); });

  for (const channel of ['chrome', 'msedge']) {
    it(`categories + admin canonical access in ${channel}`, async () => {
      const t = Date.now();
      const parent = await prisma.category.create({ data: { nameAr: 'أب واجهة ' + t, nameEn: 'UI parent ' + t } });
      await prisma.category.create({ data: { nameAr: 'ابن واجهة ' + t, nameEn: 'UI child ' + t, parentId: parent.id } });
      const archived = await prisma.canonicalProduct.findFirst({ where: { status: 'ARCHIVED' }, select: { id: true, modelName: true, canonicalNameAr: true } });
      const b = await chromium.launch({ channel }); const p = await (await b.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
      try {
        await p.goto(WEB + '/login?next=%2Fadmin', { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(1500);
        await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
        await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 240000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
        await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 240000 });
        await p.goto(WEB + '/admin/categories', { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(800);
        const row = (name: string) => p.locator('.card > div').filter({ has: p.locator('strong', { hasText: name }) }).first();
        // M-04 edit Save button
        await row('ابن واجهة ' + t).getByRole('button', { name: 'تعديل' }).click();
        const inputs = p.locator('.card > div input'); const save = p.locator('.card > div').getByRole('button', { name: /^حفظ/ }).first();
        const s0 = await save.isDisabled();
        await inputs.nth(0).fill(''); const s1 = await save.isDisabled();
        await inputs.nth(0).fill('   '); const s2 = await save.isDisabled();
        await inputs.nth(0).fill('ابن واجهة ' + t); await inputs.nth(1).fill('  '); const s3 = await save.isDisabled();
        await p.screenshot({ path: `${DIR}/${channel}-category-edit-blank.png` });
        rec(`${channel} M-04 edit Save disabled for empty/whitespace names`, !s0 && s1 && s2 && s3, { initialDisabled: s0, emptyAr: s1, spacesAr: s2, spacesEn: s3 });
        await p.locator('.card > div').getByRole('button', { name: 'إلغاء' }).first().click().catch(() => {});
        // M-05 delete parent with child: message + no change
        await row('أب واجهة ' + t).getByRole('button', { name: 'حذف' }).click();
        await row('أب واجهة ' + t).getByRole('button', { name: /تأكيد/ }).click(); await p.waitForTimeout(1500);
        const msg = (await p.locator('[role=alert], .error, .notice-banner, .field-error').allInnerTexts()).join(' | ');
        await p.screenshot({ path: `${DIR}/${channel}-category-delete-parent.png`, fullPage: true });
        const still = await prisma.category.count({ where: { id: parent.id } });
        rec(`${channel} M-05 deleting a parent shows the refusal and keeps it`, msg.includes('تصنيفات فرعية') && still === 1, { msg: msg.slice(0, 160), parentStillExists: still === 1 });
        // M-08 admin keeps access to unpublished products in the admin UI
        if (archived) {
          const apiFails: string[] = []; p.on('response', (r: any) => { if (r.url().includes(':3222/') && r.status() >= 400) apiFails.push(r.status() + ' ' + r.url()); });
          await p.goto(WEB + '/admin/canonical-products/' + archived.id, { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(1000);
          const h1 = (await p.locator('h1').first().innerText().catch(() => '')).trim();
          await p.screenshot({ path: `${DIR}/${channel}-admin-archived-product.png` });
          await p.goto(WEB + '/admin/canonical-products', { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(1000);
          const listed = (await p.locator('body').innerText()).includes(archived.canonicalNameAr ?? archived.modelName);
          rec(`${channel} M-08 admin UI still opens an ARCHIVED product and lists it`, !!h1 && !apiFails.length && listed, { h1, listed, apiFails });
        } else rec(`${channel} M-08 admin UI`, false, 'no archived product in clone');
      } finally { await b.close(); }
    });
  }
});
