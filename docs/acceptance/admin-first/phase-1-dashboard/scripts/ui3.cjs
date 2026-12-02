// Post-fix Dashboard checks on VIA DEMO. Browser = argv[2] (chrome | msedge).
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path');
const WEB = 'http://127.0.0.1:3213'; const channel = process.argv[2] || 'chrome';
const OUT = path.join(__dirname, 'shots-after-' + channel); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const R = []; const rec = (id, v, e) => { R.push({ id, v, e }); console.log(`[${v}] ${id} :: ${e}`); };
const kpi = (p) => p.getByTestId('an-kpi-gmv');
const ARABIC = /[\u0600-\u06FF]/;

// The toggle names the OTHER language ("AR" while English is shown), so it
// is the reliable signal; html[lang] is "ar" from the server render until
// LangEffect applies the account's saved preference.
async function shownLang(p) {
  const btn = p.locator('button.lang-switch').first();
  await btn.waitFor({ timeout: 30000 });
  return (await btn.innerText()).trim().toUpperCase() === 'AR' ? 'en' : 'ar';
}
async function setLang(p, lang) {
  await p.waitForTimeout(1000);
  if ((await shownLang(p)) === lang) return;
  // Force past the Next.js dev-tools badge (dev only). The app also saves
  // the choice to the account (PATCH /customers/me), as a user's click does.
  await p.locator('button.lang-switch').first().dispatchEvent('click');
  await p.waitForFunction((l) => document.documentElement.lang === l, lang, { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(1200);
  if ((await shownLang(p)) !== lang) throw new Error('language did not switch to ' + lang);
}

(async () => {
  const b = await chromium.launch({ channel });
  const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } }); const p = await ctx.newPage();
  const consoleErrs = []; const apiFails = [];
  p.on('console', (m) => m.type() === 'error' && consoleErrs.push(m.text().slice(0, 160)));
  p.on('pageerror', (e) => consoleErrs.push('PAGEERROR ' + e.message.slice(0, 160)));
  p.on('response', (r) => r.status() >= 400 && r.url().includes(':3212/') && apiFails.push(r.status() + ' ' + r.url().replace(/^.*api\/v1/, '')));

  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 120000 }); await p.waitForTimeout(1500);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 120000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
  await p.getByTestId('ws-enter-confirm').click(); await kpi(p).waitFor({ timeout: 120000 }); await p.waitForTimeout(1500);
  await setLang(p, 'ar');

  // Figures after the DEMO data correction, against the API of the same session.
  const token = await p.evaluate(() => localStorage.getItem('finalpro_session_token'));
  const api = await p.evaluate(async (tk) => (await fetch('http://127.0.0.1:3212/api/v1/admin/analytics/dashboard', { headers: { authorization: 'Bearer ' + tk } })).json(), token);
  const L = (s) => s.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٬,]/g, '');
  const body = L(await p.locator('.wide-shell').first().innerText());
  const want = { gmv: api.last_30_days.gmv, completed: String(api.last_30_days.completed_orders), cancelled_lines: String(api.last_30_days.cancelled_lines), orders_total: String(api.orders_total) };
  const miss = Object.entries(want).filter(([, v]) => !body.includes(v));
  rec('A01 dashboard figures = API (after data correction)', miss.length ? 'FAIL' : 'PASS', JSON.stringify(want) + (miss.length ? ' missing ' + JSON.stringify(miss) : ''));
  await p.screenshot({ path: path.join(OUT, 'dashboard-ar.png'), fullPage: true });

  // Activity names (Arabic)
  const rows = await p.locator('[data-testid="an-activity"] li').evaluateAll((ls) => ls.map((l) => ({ code: l.querySelector('[data-action]')?.getAttribute('data-action'), shown: l.querySelector('[data-action]')?.textContent.trim(), entity: l.querySelectorAll('span')[0]?.textContent.trim() })));
  const rawShown = rows.filter((r) => r.shown === r.code);
  rec('A02 activity names translated (AR), raw code kept in data/title', rows.length && !rawShown.length ? 'PASS' : 'FAIL', JSON.stringify(rows.slice(0, 3)) + ` rows=${rows.length} untranslated=${rawShown.length}`);

  // D15 approvals failure -> error + Retry -> recovers
  let n = 0;
  await p.route('**/api/v1/admin/approval-center/summary', (r) => (n++ === 0 ? r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"SERVICE_UNAVAILABLE"}}' }) : r.continue()));
  await p.reload({ waitUntil: 'domcontentloaded' }); await kpi(p).waitFor({ timeout: 60000 });
  const ae = p.getByTestId('an-approvals-error'); await ae.waitFor({ timeout: 20000 }).catch(() => {});
  const aeText = await ae.innerText().catch(() => '');
  await p.screenshot({ path: path.join(OUT, 'approvals-error.png') });
  await ae.getByRole('button').click().catch(() => {});
  await p.waitForTimeout(2500);
  const apprAfter = await p.getByTestId('an-approvals').innerText().catch(() => '');
  rec('D15 approvals failure -> message + Retry recovers', aeText && n === 2 && /6/.test(L(apprAfter)) && !(await ae.count()) ? 'PASS' : 'FAIL', `msg="${aeText.replace(/\n/g, ' ')}" calls=${n} after="${apprAfter.split('\n').slice(0, 2).join(' ')}"`);
  await p.unroute('**/api/v1/admin/approval-center/summary');

  // D16 workspaces failure -> gate error (not forbidden) + Retry
  await p.route('**/api/v1/me/workspaces**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"SERVICE_UNAVAILABLE"}}' }));
  await p.reload({ waitUntil: 'domcontentloaded' });
  const ge = p.getByTestId('an-gate-error'); await ge.waitFor({ timeout: 30000 }).catch(() => {});
  const geText = await ge.innerText().catch(() => '');
  const forb = /لموظفي المنصة فقط|platform staff only/.test(await p.locator('body').innerText());
  await p.screenshot({ path: path.join(OUT, 'gate-error-ar.png') });
  await p.unroute('**/api/v1/me/workspaces**');
  await ge.getByRole('button').click().catch(() => {});
  await kpi(p).waitFor({ timeout: 60000 }).catch(() => {});
  const back = await kpi(p).isVisible().catch(() => false);
  rec('D16 workspaces 503 -> error + Retry (not "forbidden")', geText && !forb && back ? 'PASS' : 'FAIL', `msg="${geText.replace(/\n/g, ' ')}" forbiddenShown=${forb} recoveredAfterRetry=${back}`);

  // English
  await setLang(p, 'en');
  const enText = await p.locator('.wide-shell').first().innerText();
  const dir = await p.evaluate(() => document.documentElement.dir);
  const arabicLeft = [...new Set(enText.split('\n').filter((l) => ARABIC.test(l)))].slice(0, 10);
  const descs = await p.locator('.hub-grid a.hub-tile span').allInnerTexts();
  const enRows = await p.locator('[data-testid="an-activity"] [data-action]').allInnerTexts();
  await p.screenshot({ path: path.join(OUT, 'dashboard-en.png'), fullPage: true });
  rec('D17 EN: 24 descriptions English, no Arabic left, dir=ltr', descs.length === 24 && !descs.some((d) => ARABIC.test(d)) && !arabicLeft.length && dir === 'ltr' ? 'PASS' : 'FAIL', `descs=${descs.length} arabicLines=${JSON.stringify(arabicLeft)} dir=${dir}`);
  rec('A03 activity names translated (EN)', enRows.length && !enRows.some((t) => /^[a-z_]+\.[a-z_.]+$/.test(t) || ARABIC.test(t)) ? 'PASS' : 'FAIL', JSON.stringify(enRows.slice(0, 4)));

  // D16 again in English
  await p.route('**/api/v1/me/workspaces**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"SERVICE_UNAVAILABLE"}}' }));
  await p.reload({ waitUntil: 'domcontentloaded' });
  await ge.waitFor({ timeout: 30000 }).catch(() => {});
  const geEn = await ge.innerText().catch(() => '');
  await p.screenshot({ path: path.join(OUT, 'gate-error-en.png') });
  rec('D16b gate error text in English', geEn && !ARABIC.test(geEn) ? 'PASS' : 'FAIL', `"${geEn.replace(/\n/g, ' ')}"`);
  await p.unroute('**/api/v1/me/workspaces**');
  await p.reload({ waitUntil: 'domcontentloaded' }); await kpi(p).waitFor({ timeout: 60000 });

  // Phone width in both languages
  await p.setViewportSize({ width: 390, height: 844 });
  for (const lang of ['en', 'ar']) {
    await setLang(p, lang); await p.reload({ waitUntil: 'domcontentloaded' }); await kpi(p).waitFor({ timeout: 60000 }); await p.waitForTimeout(1200);
    const m = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, dir: document.documentElement.dir }));
    await p.screenshot({ path: path.join(OUT, `mobile-${lang}.png`), fullPage: true });
    rec(`D18 phone 390px ${lang.toUpperCase()}: no horizontal page scroll`, m.sw <= m.cw + 1 ? 'PASS' : 'FAIL', JSON.stringify(m));
  }

  // New errors: only what the forced failures above produced is expected.
  const unexpectedApi = apiFails.filter((f) => !/approval-center\/summary|me\/workspaces/.test(f));
  const unexpectedConsole = consoleErrs.filter((e) => !/503|Service Unavailable|Failed to load resource/.test(e));
  rec('A04 no unexpected API failures or console errors', !unexpectedApi.length && !unexpectedConsole.length ? 'PASS' : 'FAIL', `api=${JSON.stringify(unexpectedApi)} console=${JSON.stringify(unexpectedConsole.slice(0, 5))}`);
  // Leave the account on Arabic (its original preference), via the toggle.
  await p.setViewportSize({ width: 1366, height: 900 });
  await setLang(p, 'ar');
  rec('Z restore admin language to AR', (await shownLang(p)) === 'ar' ? 'PASS' : 'FAIL', 'shown=' + (await shownLang(p)));
  await b.close();
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
