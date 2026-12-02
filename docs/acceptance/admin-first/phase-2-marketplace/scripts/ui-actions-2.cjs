// UI part 2 on the ISOLATED clone: categories, brands, collections, size guides, reported reviews.
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const channel = process.argv[2] || 'chrome';
const WEB = 'http://127.0.0.1:3223', API = 'http://127.0.0.1:3222/api/v1';
const OUT = path.join(__dirname, 'out', 'actions2-' + channel); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const sql = (q) => execFileSync('docker', ['exec', 'via-analytics-test-postgres', 'psql', '-U', 'via_test', '-d', 'via_marketplace_test_20261127', '-At', '-F', '|', '-c', q], { encoding: 'utf8' }).trim();
const R = []; const rec = (id, v, e, sev = '') => { R.push({ id, v, sev, e }); console.log(`[${v}]${sev ? '[' + sev + ']' : ''} ${id} :: ${e}`.slice(0, 380)); };
const W = () => Math.random().toString(36).slice(2, 8); // distinctive words avoid the similarity warning
const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
async function settle(p) { await p.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {}); await p.waitForTimeout(700); }
async function go(p, url) { await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 180000 }); await settle(p); }
async function api(method, p, idx, body) {
  const t = (await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: roster[idx].phone, password: roster[idx].password }) })).json()).session_token;
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, 'Idempotency-Key': 'p2ui-' + Math.random() }, body: body ? JSON.stringify(body) : undefined });
  return { s: r.status, b: await r.json().catch(() => null) };
}
const row = (p, name) => p.locator('.card > div').filter({ has: p.locator('strong', { hasText: name }) }).first();

(async () => {
  const b = await chromium.launch({ channel });
  const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } }); const p = await ctx.newPage();
  const errs = []; p.on('response', (r) => { if (r.url().includes(':3222/') && r.status() >= 500) errs.push(r.status() + ' ' + r.url()); });
  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 180000 }); await p.waitForTimeout(1200);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 180000 }); await settle(p); await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 180000 });

  // ---- categories ----
  const AR = 'صنف' + W(), EN = 'Cat' + W();
  await go(p, '/admin/categories');
  await p.locator('#cat-name-ar').fill(AR); await p.locator('#cat-name-en').fill(EN);
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const catId = sql(`select id from categories where "nameEn"='${EN}'`);
  rec('UI-C1 create category in the UI', catId ? 'PASS' : 'FAIL', catId || 'not created');
  await p.locator('#cat-name-ar').fill(AR); await p.locator('#cat-name-en').fill(EN);
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const anyway = p.getByRole('button', { name: 'إنشاء رغم التشابه' });
  rec('UI-C2 duplicate shows a warning with "create anyway"', (await anyway.isVisible()) ? 'PASS' : 'FAIL', ''); await shot(p, 'category-duplicate-warning');
  await p.locator('#cat-name-ar').fill(''); await p.locator('#cat-name-en').fill(''); await settle(p);
  await row(p, AR).getByRole('button', { name: 'تعديل' }).click();
  const editInputs = p.locator('.card > div input');
  await editInputs.nth(0).fill(''); await editInputs.nth(1).fill('');
  const save = p.locator('.card > div').getByRole('button', { name: /^حفظ/ }).first();
  const saveDisabled = await save.isDisabled();
  await shot(p, 'category-edit-empty');
  if (!saveDisabled) { await save.click(); await settle(p); }
  const blank = sql(`select '['||"nameAr"||']['||"nameEn"||']' from categories where id='${catId}'`);
  rec('UI-C3 editing a category to empty names is blocked', saveDisabled || blank !== '[][]' ? 'PASS' : 'FAIL', `saveDisabled=${saveDisabled} db=${blank}`, saveDisabled || blank !== '[][]' ? '' : 'MINOR');
  await shot(p, 'category-after-empty-save');
  if (blank === '[][]') { await api('PATCH', `/categories/${catId}`, 3, { name_ar: AR, name_en: EN }); }
  await go(p, '/admin/categories');
  await row(p, AR).getByRole('button', { name: 'تقييد' }).click();
  await p.locator('.card textarea').first().fill('سبب تقييد للاختبار P2');
  await row(p, AR).locator('button.button').first().click(); await settle(p);
  rec('UI-C4 restrict a category in the UI', sql(`select "isRestricted" from categories where id='${catId}'`) === 't' ? 'PASS' : 'FAIL', `badge="${await row(p, AR).locator('.badge').innerText().catch(() => '')}"`);
  await go(p, '/admin/categories'); await shot(p, 'category-restricted-reload');
  const rowText = await row(p, AR).innerText();
  rec('UI-C5 restriction reason visible to the admin after reload', rowText.includes('سبب تقييد للاختبار') ? 'PASS' : 'FAIL', `row="${rowText.replace(/\n/g, ' | ')}"`, rowText.includes('سبب تقييد للاختبار') ? '' : 'MINOR');
  await row(p, AR).getByRole('button', { name: 'إلغاء التقييد' }).click();
  await row(p, AR).locator('button.button').first().click(); await settle(p);
  rec('UI-C5b unrestrict in the UI', sql(`select "isRestricted" from categories where id='${catId}'`) === 'f' ? 'PASS' : 'FAIL', '');
  await row(p, AR).getByRole('button', { name: 'حذف' }).click();
  await shot(p, 'category-delete-confirm');
  await row(p, AR).getByRole('button', { name: /تأكيد/ }).click(); await settle(p);
  rec('UI-C6 two-step delete in the UI', sql(`select count(*) from categories where id='${catId}'`) === '0' ? 'PASS' : 'FAIL', '');
  const used = sql(`select c."nameAr" from categories c where exists (select 1 from canonical_products p where p."categoryId"=c.id) order by c."nameAr" limit 1`);
  await row(p, used).getByRole('button', { name: 'حذف' }).click(); await row(p, used).getByRole('button', { name: /تأكيد/ }).click(); await settle(p);
  const inUseMsg = (await p.locator('[role=alert], .field-error, .error, .notice-banner').allInnerTexts()).join(' | ');
  await shot(p, 'category-delete-in-use');
  rec('UI-C6b deleting a category in use shows a clear refusal', inUseMsg ? 'PASS' : 'FAIL', `"${inUseMsg.slice(0, 160)}"`);

  // ---- brands ----
  const BN = 'Brand' + W();
  await go(p, '/admin/brands');
  await p.locator('#brand-name').fill(BN); await p.locator('form button[type=submit]').first().click(); await settle(p);
  const bid = sql(`select id from brands where name='${BN}'`);
  await row(p, BN).getByRole('button', { name: 'تعديل' }).click();
  await p.locator('.card > div input').first().fill(BN + 'x');
  await p.locator('.card > div').getByRole('button', { name: /^حفظ/ }).first().click(); await settle(p);
  const renamed = sql(`select name from brands where id='${bid}'`) === BN + 'x';
  await row(p, BN + 'x').getByRole('button', { name: 'حذف' }).click(); await row(p, BN + 'x').getByRole('button', { name: /تأكيد/ }).click(); await settle(p);
  rec('UI-C7 brand create / edit / delete in the UI', bid && renamed && sql(`select count(*) from brands where id='${bid}'`) === '0' ? 'PASS' : 'FAIL', `created=${!!bid} renamed=${renamed}`); await shot(p, 'brands-after');

  // ---- collections ----
  const slug = 'p2-ui-' + W();
  await go(p, '/admin/collections');
  await p.locator('#col-slug').fill(slug); await p.locator('#col-title-ar').fill('مجموعة واجهة'); await p.locator('#col-title-en').fill('UI collection');
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const col = sql(`select id||'|'||status from platform_collections where slug='${slug}'`);
  rec('UI-C8 create a collection in the UI', col.endsWith('|DRAFT') ? 'PASS' : 'FAIL', `${col} url=${p.url().replace(WEB, '')}`); await shot(p, 'collection-created');
  if (col) {
    const cid = col.split('|')[0];
    await go(p, `/admin/collections/${cid}`);
    const search = p.locator('input[placeholder*="حرفان"], input[type=search]').last();
    const firstProduct = sql(`select p."canonicalNameAr" from canonical_products p where p.status='PUBLISHED' and exists (select 1 from vendor_offers o where o."canonicalProductId"=p.id and o.status='ACTIVE') order by p."canonicalNameAr" limit 1`);
    await search.fill(firstProduct.slice(0, 6)); await p.waitForTimeout(1500);
    await p.getByRole('button', { name: /إضافة/ }).first().click().catch(() => {}); await p.waitForTimeout(500);
    await p.getByRole('button', { name: 'حفظ المنتجات' }).click().catch(() => {}); await settle(p);
    await shot(p, 'collection-items');
    rec('UI-C8b add a product to a collection in the UI', Number(sql(`select count(*) from platform_collection_items where "collectionId"='${cid}'`)) >= 1 ? 'PASS' : 'FAIL', `items=${sql(`select count(*) from platform_collection_items where "collectionId"='${cid}'`)} search="${firstProduct.slice(0, 6)}"`);
  }

  // ---- size guide ----
  const code = 'p2-ui-' + W();
  await go(p, '/admin/size-guides');
  await p.locator('#sg-code').fill(code); await p.locator('#sg-name-ar').fill('دليل واجهة'); await p.locator('#sg-name-en').fill('UI guide');
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const gid = sql(`select id from size_guides where code='${code}'`);
  rec('UI-C9 create a size guide in the UI', gid ? 'PASS' : 'FAIL', `${gid} url=${p.url().replace(WEB, '')}`); await shot(p, 'size-guide-created');

  // ---- reported review: dismiss ----
  const pendingRev = sql(`select r.id from reviews r join review_reports x on x."reviewId"=r.id where x.status='PENDING' limit 1`);
  await go(p, '/admin/reviews'); await shot(p, 'reviews-list');
  if (pendingRev) {
    const cardCount = await p.getByRole('button', { name: /تجاهل/ }).count();
    await p.getByRole('button', { name: /تجاهل/ }).first().click(); await settle(p);
    rec('UI-C10 dismiss a report in the UI', sql(`select count(*) from review_reports where "reviewId"='${pendingRev}' and status='PENDING'`) === '0' && sql(`select "moderationStatus" from reviews where id='${pendingRev}'`) === 'VISIBLE' ? 'PASS' : 'FAIL', `cards=${cardCount}`);
    await shot(p, 'reviews-after');
  } else rec('UI-C10 dismiss a report in the UI', 'UNVERIFIED', 'no pending report');
  rec('UI-Z no 5xx during the UI flows', errs.length ? 'FAIL' : 'PASS', JSON.stringify(errs));
  await b.close(); fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e.message.split('\n')[0]); process.exit(1); });
