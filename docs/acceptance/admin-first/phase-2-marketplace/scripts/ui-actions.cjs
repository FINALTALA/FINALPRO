// UI interactions on the ISOLATED clone (web :3223 -> API :3222 -> via_marketplace_test_20261127), with DB checks.
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const channel = process.argv[2] || 'chrome';
const WEB = 'http://127.0.0.1:3223', API = 'http://127.0.0.1:3222/api/v1';
const OUT = path.join(__dirname, 'out', 'actions-' + channel); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const sql = (q) => execFileSync('docker', ['exec', 'via-analytics-test-postgres', 'psql', '-U', 'via_test', '-d', 'via_marketplace_test_20261127', '-At', '-F', '|', '-c', q], { encoding: 'utf8' }).trim();
const R = []; const rec = (id, v, e, sev = '') => { R.push({ id, v, sev, e }); console.log(`[${v}]${sev ? '[' + sev + ']' : ''} ${id} :: ${e}`.slice(0, 380)); };
const T = Date.now(); const FASHION = '7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f';
async function api(method, p, idx, body) {
  const t = (await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: roster[idx].phone, password: roster[idx].password }) })).json()).session_token;
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, 'Idempotency-Key': 'p2ui-' + Math.random() }, body: body ? JSON.stringify(body) : undefined });
  return { s: r.status, b: await r.json().catch(() => null) };
}
const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
async function settle(p) { await p.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {}); await p.waitForTimeout(700); }
async function go(p, url) { await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 180000 }); await settle(p); }

const rowOf = (p, text) => p.getByText(text, { exact: false }).last().locator("xpath=ancestor::*[.//button[normalize-space()=\"تعديل\"]][1]");
(async () => {
  // fixtures the DEMO lacks: a pending rename request and a reported review (created through the real APIs)
  const target = sql(`select o."canonicalProductId" from vendor_offers o where o."vendorId"='${FASHION}' and o."canonicalProductId" is not null order by o.id desc limit 1`);
  const nr = await api('POST', `/vendors/${FASHION}/canonical-products/${target}/name-change-requests`, 0, { requested_name_ar: 'اسم واجهة P2', requested_name_en: 'P2 UI name', reason: 'P2 UI test' });
  const revId = sql(`select r.id from reviews r where r."moderationStatus"='VISIBLE' and not exists (select 1 from review_reports p where p."reviewId"=r.id and p.status='PENDING') order by r.id limit 1`);
  const rp = await api('POST', `/reviews/${revId}/report`, 5, { reason: 'P2 UI acceptance report' });
  rec('FIX fixtures created via API (rename request, review report)', nr.s < 300 && rp.s < 300 ? 'PASS' : 'FAIL', `rename=${nr.s} report=${rp.s} ${JSON.stringify(rp.b).slice(0, 100)}`);

  const b = await chromium.launch({ channel });
  const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } }); const p = await ctx.newPage();
  const apiErr = []; p.on('response', (r) => { if (r.url().includes(':3222/') && r.status() >= 500) apiErr.push(r.status() + ' ' + r.url()); });
  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 180000 }); await p.waitForTimeout(1200);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 180000 }); await settle(p); await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 180000 });

  if (process.env.FROM_CATEGORIES) { await go(p, '/admin/categories'); } else {
  // ---- stores list: filter + search ----
  await go(p, '/admin/vendors');
  const rows = async () => p.locator('table tbody tr, ul li').count();
  const all = await p.locator('table tbody tr').count();
  await p.locator('select').first().selectOption('SUSPENDED'); await settle(p);
  const susp = await p.locator('table tbody tr').count();
  await p.locator('select').first().selectOption(''); await settle(p);
  const search = p.locator('input[type="search"], input[type="text"]').first();
  await search.fill('الأناقة'); await search.press('Enter'); await settle(p);
  const hits = await p.locator('table tbody tr').count(); await shot(p, 'vendors-search');
  rec('UI-A1 stores list: status filter + search', all >= 12 || all === 20 ? (susp === 1 && hits === 1 ? 'PASS' : 'FAIL') : 'FAIL', `all=${all} suspended=${susp} search=${hits}`);
  await search.fill('x'); await search.press('Enter'); await settle(p);
  const oneChar = (await p.locator('[role=alert], .error, .notice-banner').allInnerTexts()).join(' | ');
  rec('UI-A2 one-letter search gives a readable message', oneChar ? 'PASS' : 'PARTIAL', `"${oneChar.slice(0, 120)}"`);

  // ---- store detail: suspend + reactivate through the panel ----
  await go(p, `/admin/vendors/${FASHION}`);
  await p.getByRole('button', { name: 'تعليق المتجر' }).click();
  await p.locator('#reason-code').selectOption('POLICY_VIOLATION');
  await p.locator('#reason').fill('قصير'); await p.waitForTimeout(300);
  const blockedShort = await p.locator('.card button.button, section button.button').filter({ hasNotText: 'إلغاء' }).last().isDisabled().catch(() => null);
  await p.locator('#reason').fill('اختبار قبول P2 عبر الواجهة - تعليق مؤقت'); await p.waitForTimeout(300);
  await shot(p, 'vendor-suspend-panel');
  const confirm = p.locator('button.button').filter({ hasText: /تأكيد|تعليق/ }).last();
  await confirm.click(); await settle(p);
  const st1 = sql(`select status from vendors where id='${FASHION}'`); await shot(p, 'vendor-suspended');
  const shownSusp = /معل.?ّ?.?ق/.test(await p.locator('main, .page-shell').first().innerText());
  rec('UI-A3 suspend through the panel', st1 === 'SUSPENDED' ? 'PASS' : 'FAIL', `db=${st1} shortReasonBlocked=${blockedShort} pageShowsSuspended=${shownSusp}`);
  await p.getByRole('button', { name: 'إعادة تفعيل المتجر' }).click();
  await p.locator('#reason').fill('اختبار قبول P2 - إعادة التفعيل بعد الفحص');
  await p.locator('button.button').filter({ hasText: /تأكيد|إعادة تفعيل/ }).last().click(); await settle(p);
  rec('UI-A4 reactivate through the panel', sql(`select status from vendors where id='${FASHION}'`) === 'ACTIVE' ? 'PASS' : 'FAIL', `db=${sql(`select status from vendors where id='${FASHION}'`)}`);

  // ---- verification: tabs + approve a pending branch ----
  await go(p, '/admin/verification');
  const pend = await p.locator('table tbody tr').count();
  await p.getByRole('tab').nth(1).click(); await settle(p);
  const dec = await p.locator('table tbody tr').count(); await shot(p, 'verification-decided');
  rec('UI-A5 verification tabs', pend >= 1 && dec >= 1 ? 'PASS' : 'FAIL', `pending=${pend} decided=${dec}`);
  const item = sql(`select b."vendorId"||'|'||b.id from store_branches b join vendors v on v.id=b."vendorId" where b."isPhysical" and b."verificationStatus"='PENDING' and b."evidenceSubmittedAt" is not null and v.status in ('UNDER_REVIEW','ACTIVE') limit 1`);
  if (item) {
    const [vid, bid] = item.split('|');
    await go(p, `/admin/verification/${vid}?kind=BRANCH&item=${bid}`); await shot(p, 'verification-detail');
    await p.getByLabel(/^رفض/).check();
    const rejDisabled = await p.locator('button.button').filter({ hasText: /إرسال|تأكيد|حفظ القرار/ }).last().isDisabled().catch(() => null);
    await p.getByLabel('اعتماد', { exact: true }).check();
    await p.locator('button.button').filter({ hasText: /إرسال|تأكيد|حفظ القرار/ }).last().click(); await settle(p);
    rec('UI-A6 approve branch evidence in the UI', sql(`select "verificationStatus" from store_branches where id='${bid}'`) === 'APPROVED' ? 'PASS' : 'FAIL', `db=${sql(`select "verificationStatus" from store_branches where id='${bid}'`)} rejectWithoutReasonBlocked=${rejDisabled}`);
    await shot(p, 'verification-after');
  } else rec('UI-A6 approve branch evidence in the UI', 'UNVERIFIED', 'no pending branch left in the clone');

  // ---- offers list filters + hold/restore through the UI ----
  await go(p, '/admin/offers');
  const selects = p.locator('select');
  const nSel = await selects.count();
  await selects.nth(0).selectOption({ index: 2 }).catch(() => {}); await settle(p);
  await shot(p, 'offers-filter');
  rec('UI-B1 offers list renders with filters', nSel >= 2 ? 'PASS' : 'PARTIAL', `selects=${nSel} rows=${await p.locator('table tbody tr, [data-testid^="om-row"]').count()}`);
  const off = sql(`select o.id from vendor_offers o where o."vendorId"='${FASHION}' and o.status='ACTIVE' and not exists (select 1 from offer_platform_holds h where h."vendorOfferId"=o.id) order by o.id desc limit 1`);
  await go(p, `/admin/offers/${off}`);
  await p.locator('#om-reason').fill('صورة مضللة - اختبار P2');
  await p.getByTestId('om-hide').click(); await p.getByTestId('small-confirm').waitFor(); await shot(p, 'offer-hide-confirm');
  await p.getByTestId('small-confirm-ok').click(); await settle(p);
  const held = sql(`select action from offer_platform_holds where "vendorOfferId"='${off}' and "releasedAt" is null`);
  const pubTxt = await p.getByTestId('om-public').innerText().catch(() => '');
  rec('UI-B2 hide an offer through the UI', held === 'HIDE' ? 'PASS' : 'FAIL', `db=${held} public="${pubTxt}"`); await shot(p, 'offer-held');
  await p.locator('#om-note').fill('تمت المراجعة - P2'); await p.getByTestId('om-restore').click();
  await p.getByTestId('small-confirm-ok').click().catch(() => {}); await settle(p);
  rec('UI-B3 restore through the UI', sql(`select count(*) from offer_platform_holds where "vendorOfferId"='${off}' and "releasedAt" is null`) === '0' ? 'PASS' : 'FAIL', '');

  // ---- canonical: create via UI + status change on detail ----
  await go(p, '/admin/canonical-products');
  await p.locator('#cp-brand').selectOption({ index: 1 }); await p.locator('#cp-category').selectOption({ index: 1 });
  await p.locator('#cp-model').fill('P2 UI Model ' + T);
  await p.locator('button[type=submit]').first().click(); await settle(p);
  const created = sql(`select id||'|'||status from canonical_products where "modelName"='P2 UI Model ${T}'`);
  rec('UI-B4 create canonical product in the UI', created.endsWith('|DRAFT') ? 'PASS' : 'FAIL', created || 'not created'); await shot(p, 'canonical-created');
  if (created) {
    const cid = created.split('|')[0];
    await go(p, `/admin/canonical-products/${cid}`); await shot(p, 'canonical-draft-detail');
    const buttons = (await p.locator('button').allInnerTexts()).map((s) => s.trim()).filter(Boolean);
    rec('UI-B5 DRAFT detail offers "archive" (the review bypass path)', buttons.some((t) => /أرشفة/.test(t)) ? 'REVIEW' : 'PASS', `buttons=${JSON.stringify(buttons.slice(0, 14))}`);
  }

  // ---- rename request: approve in the UI ----
  await go(p, '/admin/name-change-requests'); await shot(p, 'name-change-list');
  const before = sql(`select "canonicalNameEn" from canonical_products where id='${target}'`);
  await p.locator('button.button').filter({ hasText: /موافقة|اعتماد|قبول/ }).first().click(); await settle(p);
  const after = sql(`select "canonicalNameEn" from canonical_products where id='${target}'`);
  rec('UI-B6 approve a rename request in the UI', after === 'P2 UI name' ? 'PASS' : 'FAIL', `${before} -> ${after}`); await shot(p, 'name-change-after');

  }
  if (process.env.STOP_AT_CATEGORIES) { rec('UI-Z no 5xx during the UI flows', apiErr.length ? 'FAIL' : 'PASS', JSON.stringify(apiErr)); await b.close(); fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1)); return; }
  // ---- categories: create, duplicate confirm, edit with empty names, restrict, delete ----
  await go(p, '/admin/categories');
  await p.locator('#cat-name-ar').fill('تصنيف واجهة ' + T); await p.locator('#cat-name-en').fill('UI Category ' + T);
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const catId = sql(`select id from categories where "nameEn"='UI Category ${T}'`);
  rec('UI-C1 create category in the UI', catId ? 'PASS' : 'FAIL', catId);
  await p.locator('#cat-name-ar').fill('تصنيف واجهة ' + T); await p.locator('#cat-name-en').fill('UI Category ' + T);
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const warn = (await p.locator('form').first().innerText()); await shot(p, 'category-duplicate-warning');
  rec('UI-C2 duplicate shows a warning with "create anyway"', /مشابه|موجود|تكرار/.test(warn) ? 'PASS' : 'FAIL', `"${warn.replace(/\n/g, ' | ').slice(0, 160)}"`);
  await p.locator('#cat-name-ar').fill(''); await p.locator('#cat-name-en').fill('');
  const row = rowOf(p, 'UI Category ' + T);
  await row.getByRole('button', { name: 'تعديل' }).click();
  const inputs = row.locator('input'); await inputs.nth(0).fill(''); await inputs.nth(1).fill('');
  const saveDisabled = await row.getByRole('button', { name: /حفظ/ }).isDisabled();
  if (!saveDisabled) { await row.getByRole('button', { name: /حفظ/ }).click(); await settle(p); }
  const blank = sql(`select '['||"nameAr"||']['||"nameEn"||']' from categories where id='${catId}'`);
  rec('UI-C3 editing a category to empty names is blocked', saveDisabled || blank !== '[][]' ? 'PASS' : 'FAIL', `saveDisabled=${saveDisabled} db=${blank}`, saveDisabled || blank !== '[][]' ? '' : 'MINOR');
  await shot(p, 'category-edit-empty');
  if (blank === '[][]') await api('PATCH', `/categories/${catId}`, 3, { name_ar: 'تصنيف واجهة ' + T, name_en: 'UI Category ' + T });
  await go(p, '/admin/categories');
  const row2 = rowOf(p, 'UI Category ' + T);
  await row2.getByRole('button', { name: /^تقييد$/ }).click();
  await p.locator('textarea').first().fill('سبب تقييد للاختبار P2');
  await p.locator('button').filter({ hasText: /تأكيد التقييد|تقييد/ }).last().click(); await settle(p);
  rec('UI-C4 restrict a category in the UI', sql(`select "isRestricted" from categories where id='${catId}'`) === 't' ? 'PASS' : 'FAIL', '');
  await shot(p, 'category-restricted');
  const row3 = rowOf(p, 'UI Category ' + T);
  const reasonShown = (await row3.innerText()).includes('سبب تقييد للاختبار');
  rec('UI-C5 restriction reason visible to the admin after reload', reasonShown ? 'PASS' : 'FAIL', `row="${(await row3.innerText()).replace(/\n/g, ' | ').slice(0, 140)}"`, reasonShown ? '' : 'MINOR');
  await row3.getByRole('button', { name: /رفع التقييد|إلغاء التقييد/ }).click().catch(() => {});
  await p.locator('button').filter({ hasText: /تأكيد|رفع/ }).last().click().catch(() => {}); await settle(p);
  const row4 = rowOf(p, 'UI Category ' + T);
  await row4.getByRole('button', { name: 'حذف' }).click();
  await rowOf(p, 'UI Category ' + T).getByRole('button', { name: /تأكيد/ }).click(); await settle(p);
  rec('UI-C6 two-step delete in the UI', sql(`select count(*) from categories where id='${catId}'`) === '0' ? 'PASS' : 'FAIL', `restricted after unrestrict? deleted=${sql(`select count(*) from categories where id='${catId}'`) === '0'}`);

  // ---- brands ----
  await go(p, '/admin/brands');
  await p.locator('#brand-name').fill('P2 UI Brand ' + T); await p.locator('form button[type=submit]').first().click(); await settle(p);
  const bid = sql(`select id from brands where name='P2 UI Brand ${T}'`);
  const brow = rowOf(p, 'P2 UI Brand ' + T);
  await brow.getByRole('button', { name: 'تعديل' }).click(); await brow.locator('input').fill('P2 UI Brand ' + T + ' edited');
  await brow.getByRole('button', { name: /حفظ/ }).click(); await settle(p);
  const brow2 = rowOf(p, 'edited');
  await brow2.getByRole('button', { name: 'حذف' }).click(); await rowOf(p, 'edited').getByRole('button', { name: /تأكيد/ }).click(); await settle(p);
  rec('UI-C7 brand create / edit / delete in the UI', bid && sql(`select count(*) from brands where id='${bid}'`) === '0' ? 'PASS' : 'FAIL', `created=${!!bid}`); await shot(p, 'brands-after');

  // ---- collections: create via UI, publish blocked/allowed ----
  await go(p, '/admin/collections');
  await p.locator('#col-slug').fill('p2-ui-' + T); await p.locator('#col-title-ar').fill('مجموعة واجهة'); await p.locator('#col-title-en').fill('UI collection');
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const colId = sql(`select id||'|'||status from platform_collections where slug='p2-ui-${T}'`);
  rec('UI-C8 create a collection in the UI', colId.endsWith('|DRAFT') ? 'PASS' : 'FAIL', colId); await shot(p, 'collections-created');

  // ---- size guides: create via UI ----
  await go(p, '/admin/size-guides');
  await p.locator('#sg-code').fill('p2-ui-' + T); await p.locator('#sg-name-ar').fill('دليل واجهة'); await p.locator('#sg-name-en').fill('UI guide');
  await p.locator('form button[type=submit]').first().click(); await settle(p);
  const gid = sql(`select id from size_guides where code='p2-ui-${T}'`);
  rec('UI-C9 create a size guide in the UI', gid ? 'PASS' : 'FAIL', `${gid} url=${p.url().replace(WEB, '')}`); await shot(p, 'size-guide-created');

  // ---- reported reviews: dismiss in the UI ----
  await go(p, '/admin/reviews'); await shot(p, 'reviews-list');
  const card = p.locator('li, article, section').filter({ hasText: 'P2 UI acceptance report' }).first();
  const hasCard = await card.count();
  if (hasCard) {
    await card.getByRole('button', { name: /تجاهل|رفض البلاغ/ }).first().click(); await settle(p);
    rec('UI-C10 dismiss a report in the UI', sql(`select count(*) from review_reports where "reviewId"='${revId}' and status='PENDING'`) === '0' && sql(`select "moderationStatus" from reviews where id='${revId}'`) === 'VISIBLE' ? 'PASS' : 'FAIL', `review=${sql(`select "moderationStatus" from reviews where id='${revId}'`)}`);
  } else rec('UI-C10 dismiss a report in the UI', 'FAIL', 'reported review card not found');
  rec('UI-Z no 5xx during the UI flows', apiErr.length ? 'FAIL' : 'PASS', JSON.stringify(apiErr));
  await b.close(); fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e.message.split('\n')[0]); process.exit(1); });
