// UI verification of M-06, M-09, M-10 (+ M-04/M-05 preserved) - node ui-fixes.cjs <chrome|msedge>
// Runs against web :3223 -> API :3222 (in-process from source, via serve.e2e-spec.ts) -> disposable clone.
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const channel = process.argv[2] || 'chrome';
const WEB = 'http://127.0.0.1:3223', API = 'http://127.0.0.1:3222/api/v1';
const OUT = path.join(__dirname, 'ui-fixes-' + channel); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const sql = (q) => execFileSync('docker', ['exec', 'via-analytics-test-postgres', 'psql', '-U', 'via_test', '-d', 'via_marketplace_test_20261127', '-At', '-c', q], { encoding: 'utf8' }).trim();
const R = []; const rec = (id, ok, e) => { R.push({ id, v: ok ? 'PASS' : 'FAIL', e: typeof e === 'string' ? e : JSON.stringify(e) }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${channel} ${id} :: ${typeof e === 'string' ? e : JSON.stringify(e)}`.slice(0, 400)); };
const W = () => Math.random().toString(36).slice(2, 7);
let tokenAdmin;
async function api(method, p, body) {
  if (!tokenAdmin) tokenAdmin = (await (await fetch(API + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: roster[3].phone, password: roster[3].password }) })).json()).session_token;
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokenAdmin, 'Idempotency-Key': 'uif-' + Math.random() }, body: body ? JSON.stringify(body) : undefined });
  return { s: r.status, b: await r.json().catch(() => null) };
}
async function shownLang(p) { const t = (await p.locator('button.lang-switch').first().innerText().catch(() => '')).trim().toUpperCase(); return t === 'AR' ? 'en' : 'ar'; }
async function setLang(p, lang) { if ((await shownLang(p)) === lang) return; await p.locator('button.lang-switch').first().dispatchEvent('click'); await p.waitForTimeout(1500); }
async function settle(p) { await p.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {}); await p.waitForTimeout(800); }
async function go(p, url) { await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 240000 }); await settle(p); }
const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });

(async () => {
  // fixtures (API, disposable clone)
  const t = W();
  const reasonCat = 'سبب تقييد للواجهة ' + t;
  const cat = (await api('POST', '/categories', { name_ar: 'واجهة م06 ' + t, name_en: 'UI M06 ' + t, confirm_despite_duplicate_warning: true })).b;
  await api('POST', `/categories/${cat.id}/restrict`, { reason: reasonCat });
  const brandId = sql('select id from brands order by name limit 1');
  const prod = (await api('POST', '/canonical-products', { brand_id: brandId, category_id: sql(`select id from categories where "isRestricted"=false and "nameAr"<>'' order by id limit 1`), model_name: 'UI M06 product ' + t, confirm_despite_duplicate_warning: true })).b;
  const reasonProd = 'سبب تقييد منتج للواجهة ' + t;
  await api('POST', `/canonical-products/${prod.id}/restrict`, { reason: reasonProd });
  const brandA = (await api('POST', '/brands', { name: 'Uibrand' + t, confirm_despite_duplicate_warning: true })).b;
  const brandB = (await api('POST', '/brands', { name: 'Zz' + W() + W(), confirm_despite_duplicate_warning: true })).b;
  const collection = sql(`select id from platform_collections where slug like 'p2-acceptance-%' limit 1`);

  const b = await chromium.launch({ channel });
  const p = await (await b.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message.slice(0, 160)));
  const fails = []; p.on('response', (r) => { if (r.url().includes(':3222/') && r.status() >= 500) fails.push(r.status() + ' ' + r.url()); });
  await p.goto(WEB + '/login?next=%2Fadmin', { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(1500);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 240000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
  await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 240000 });

  for (const lang of ['ar', 'en']) {
    await setLang(p, lang);
    // M-06 categories: reason visible after a fresh load
    await go(p, '/admin/categories');
    const catRow = p.locator('.card > div').filter({ has: p.locator('strong', { hasText: 'واجهة م06 ' + t }) }).first();
    const catReason = await catRow.getByTestId('category-restriction-reason').innerText().catch(() => '');
    await catRow.scrollIntoViewIfNeeded().catch(() => {}); await shot(p, `m06-categories-${lang}`);
    rec(`M-06 ${lang} categories show the reason after reload`, catReason.includes(reasonCat) && (lang === 'ar' ? catReason.startsWith('سبب التقييد:') : catReason.startsWith('Restriction reason:')), catReason);
    // M-06 canonical detail
    await go(p, '/admin/canonical-products/' + prod.id);
    const prodReason = await p.getByTestId('canonical-restriction-reason').innerText().catch(() => '');
    await shot(p, `m06-canonical-${lang}`);
    rec(`M-06 ${lang} canonical detail shows the reason after reload`, prodReason.includes(reasonProd), prodReason);
    // M-09 brand rename warning + save anyway (only once, in this language)
    await go(p, '/admin/brands');
    const row = (name) => p.locator('.card > div').filter({ has: p.locator('strong', { hasText: name }) }).first();
    const target = lang === 'ar' ? brandB.name : (await api('GET', '/brands')).b.find((x) => x.id === brandB.id).name;
    await row(target).getByRole('button', { name: lang === 'ar' ? 'تعديل' : 'Edit' }).click();
    const input = p.locator('.card > div input').first();
    await input.fill(brandA.name.toUpperCase());
    await p.locator('.card > div').getByRole('button', { name: lang === 'ar' ? /^حفظ$/ : /^Save$/ }).first().click(); await settle(p);
    const exactMsg = (await p.locator('.card [role=alert], .card .error-banner, .card .notice-banner').allInnerTexts()).join(' | ');
    rec(`M-09 ${lang} exact duplicate refused with a message`, exactMsg.length > 0 && sql(`select name from brands where id='${brandB.id}'`) === target, exactMsg.slice(0, 140));
    const similarName = brandA.name + 'q' + lang;
    await input.fill(similarName);
    await p.locator('.card > div').getByRole('button', { name: lang === 'ar' ? /^حفظ$/ : /^Save$/ }).first().click(); await settle(p);
    const warn = p.getByTestId('brand-rename-duplicates');
    const warnText = await warn.innerText().catch(() => '');
    await shot(p, `m09-brand-warning-${lang}`);
    rec(`M-09 ${lang} similar name shows the duplicate warning`, warnText.includes(brandA.name) && sql(`select name from brands where id='${brandB.id}'`) === target, warnText.replace(/\n/g, ' | ').slice(0, 160));
    await warn.getByRole('button').click(); await settle(p);
    rec(`M-09 ${lang} "save anyway" saves the similar name`, sql(`select name from brands where id='${brandB.id}'`) === similarName, sql(`select name from brands where id='${brandB.id}'`));
    // M-10 collection detail at phone widths (no horizontal page scroll)
    for (const w of [360, 390]) {
      await p.setViewportSize({ width: w, height: 800 });
      await go(p, '/admin/collections/' + collection);
      const m = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        wide: [...document.querySelectorAll('.admin-collection-fields *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1).length }));
      await shot(p, `m10-collection-${lang}-${w}`);
      rec(`M-10 ${lang} collection detail at ${w}px has no horizontal scroll`, m.sw <= m.cw + 1 && m.wide === 0, m);
    }
    await p.setViewportSize({ width: 1366, height: 900 });
    const desk = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    rec(`M-10 ${lang} desktop layout unchanged (no overflow)`, desk.sw <= desk.cw + 1, desk);
  }
  await setLang(p, 'ar');
  rec('no page errors / 5xx during the UI checks', !errs.length && !fails.length, { errs, fails });
  await b.close();
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e.message.split('\n')[0]); process.exit(1); });
