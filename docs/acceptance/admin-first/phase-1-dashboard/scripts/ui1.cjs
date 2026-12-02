// VIA DEMO admin Dashboard - UI acceptance (read-only except login/audit rows).
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs');
const path = require('path');
const WEB = 'http://127.0.0.1:3213';
const OUT = path.join(__dirname, process.argv[3] || 'shots');
fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const channel = process.argv[2] || 'chrome';
const R = [];
const rec = (id, verdict, evidence) => { R.push({ id, verdict, evidence }); console.log(`[${verdict}] ${id} :: ${evidence}`); };

async function newCtx(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, ...opts });
  const page = await ctx.newPage();
  page._errs = []; page._fails = [];
  page.on('console', (m) => m.type() === 'error' && page._errs.push(m.text().slice(0, 200)));
  page.on('pageerror', (e) => page._errs.push('PAGEERROR ' + e.message.slice(0, 200)));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().includes('/api/')) page._fails.push(r.status() + ' ' + r.url().replace(/^.*\/api\/v1/, '')); });
  return { ctx, page };
}
async function uiLogin(page, i, next = '/admin') {
  await page.goto(`${WEB}/login?next=${encodeURIComponent(next)}`, { waitUntil: 'networkidle', timeout: 120000 }).catch(() => {});
  await page.waitForTimeout(1500);
  await page.fill('#phone', roster[i].phone);
  await page.fill('#password', roster[i].password);
  await page.click('button[type=submit]');
  // Platform staff pass through the explicit "enter platform workspace" step.
  await page.waitForURL((u) => u.pathname !== '/login', { timeout: 60000 }).catch(() => {});
  const btn = page.getByTestId('ws-enter-confirm');
  await page.locator('[data-testid="ws-enter-confirm"], [data-testid="ws-enter-no-access"], [data-testid="an-kpi-gmv"], .hub-grid').first().waitFor({ timeout: 120000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1000);
  {
    if (await btn.isVisible().catch(() => false)) {
      page._enterSeen = true;
      await page.screenshot({ path: path.join(OUT, `${channel}-ws-enter-${i}.png`) });
      await btn.click();
    }
  }
}

(async () => {
  const browser = await chromium.launch({ channel, headless: true });
  try {
    // 1. Anonymous -> login redirect
    {
      const { ctx, page } = await newCtx(browser);
      await page.goto(`${WEB}/admin`, { waitUntil: 'domcontentloaded' });
      await page.waitForURL(/\/login/, { timeout: 60000 }).catch(() => {});
      const u = new URL(page.url());
      rec('D01 anon /admin redirects to login with next', u.pathname === '/login' && (u.searchParams.get('next') || '').startsWith('/admin') ? 'PASS' : 'FAIL', page.url().replace(WEB, ''));
      await ctx.close();
    }
    // 2. Admin login through UI
    const { ctx, page } = await newCtx(browser);
    const t0 = Date.now();
    await uiLogin(page, 3);
    await page.waitForURL((u) => u.pathname === '/admin', { timeout: 90000 }).catch(() => {});
    await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 90000 }).catch(() => {});
    const loaded = await page.getByTestId('an-kpi-gmv').isVisible().catch(() => false);
    rec('D02 admin UI login lands on /admin dashboard', loaded ? 'PASS' : 'FAIL', `url=${page.url().replace(WEB, '')} in ${Date.now() - t0}ms`);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(OUT, `${channel}-dashboard-ar-desktop.png`), fullPage: true });

    // 3. Compare rendered figures with the API response captured in the same session
    const token = await page.evaluate(() => Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1]);
    const api = await page.evaluate(async (tk) => (await fetch('http://127.0.0.1:3212/api/v1/admin/analytics/dashboard', { headers: { authorization: 'Bearer ' + tk } })).json(), token);
    const text = await page.locator('main, body').first().innerText();
    const kpiTexts = await page.locator('[title], [data-testid^="an-kpi"]').allInnerTexts();
    fs.writeFileSync(path.join(OUT, `${channel}-dashboard-text.txt`), text);
    const num = (s) => s.replace(/[^\d.]/g, '');
    const toLatin = (s) => s.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٬,]/g, '').replace(/٫/g, '.');
    const flat = toLatin(text);
    const checks = {
      gmv: api.last_30_days.gmv, net: api.last_30_days.net_completed, refunds: api.last_30_days.merchandise_refunds,
      registered: String(api.stores.registered), orders_total: String(api.orders_total), public_offers: String(api.catalog.public_offers),
      canonical: String(api.catalog.published_canonical_products), customers: String(api.accounts.enabled_customers),
    };
    const missing = Object.entries(checks).filter(([, v]) => !flat.includes(String(Number(v))) && !flat.includes(v));
    rec('D03 rendered KPI values match API', missing.length ? 'FAIL' : 'PASS', missing.length ? 'missing ' + JSON.stringify(missing) : JSON.stringify(checks));
    const period = await page.getByTestId('an-period').innerText().catch(() => '');
    rec('D04 period line shows from/to/days/tz + as-of', /2026-10-29/.test(period) && /2026-11-27/.test(toLatin(period)) && /Hebron/.test(period) ? 'PASS' : 'PARTIAL', period);
    rec('D05 revenue-unavailable note shown (no fake VIA revenue)', await page.getByTestId('an-revenue-note').isVisible() ? 'PASS' : 'FAIL', (await page.getByTestId('an-revenue-note').innerText().catch(() => '')).slice(0, 120));
    rec('D06 change % with empty previous period not fabricated', api.change_pct.gmv === null ? 'PASS' : 'FAIL', 'api change_pct.gmv=' + api.change_pct.gmv + '; KPI card texts sample: ' + JSON.stringify(kpiTexts.slice(0, 2)));
    const bars = await page.getByTestId('an-status-bars').innerText().catch(() => '');
    rec('D07 orders-by-status bars rendered (8 statuses, translated)', bars ? (/[A-Z_]{5,}|ao\.status/.test(bars) ? 'PARTIAL' : 'PASS') : 'FAIL', bars.replace(/\n/g, ' | ').slice(0, 300));
    const chart = await page.getByTestId('an-daily-chart').count();
    rec('D08 daily trend chart rendered', chart ? 'PASS' : 'FAIL', `figure count=${chart}, api daily rows=${api.daily.length}`);
    const appr = await page.getByTestId('an-approvals').innerText().catch(() => '');
    rec('D09 approvals panel total + sources', /6/.test(toLatin(appr)) && !/ac\.source/.test(appr) ? 'PASS' : 'PARTIAL', appr.replace(/\n/g, ' | ').slice(0, 300));
    const act = await page.getByTestId('an-activity').innerText().catch(() => '');
    rec('D10 recent admin activity list', act ? 'PASS' : 'FAIL', act.replace(/\n/g, ' | ').slice(0, 300));

    // 4. Sidebar: active state + every link
    const side = page.locator('aside nav a');
    const sideLinks = await side.evaluateAll((as) => as.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim(), current: a.getAttribute('aria-current') })));
    rec('D11 sidebar lists sections, hub is aria-current', sideLinks.find((l) => l.href === '/admin')?.current === 'page' ? 'PASS' : 'FAIL', sideLinks.map((l) => `${l.text}=${l.href}${l.current ? '*' : ''}`).join(', '));
    const tiles = await page.locator('.hub-grid a.hub-tile').evaluateAll((as) => as.map((a) => ({ href: a.getAttribute('href'), text: a.querySelector('strong')?.textContent.trim() })));
    const inline = await page.locator('[data-testid="an-open-analytics"], a.button-link').evaluateAll((as) => as.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() })));
    rec('D12 shortcut tiles match sidebar sections', JSON.stringify(tiles.map((t) => t.href)) === JSON.stringify(sideLinks.filter((l) => l.href !== '/admin').map((l) => l.href)) ? 'PASS' : 'PARTIAL', `${tiles.length} tiles: ` + tiles.map((t) => t.text + '=' + t.href).join(', '));
    const targets = [...new Map([...inline, ...tiles].map((l) => [l.href, l])).values()];
    for (const l of targets) {
      page._fails.length = 0; page._errs.length = 0;
      await page.goto(`${WEB}/admin`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 60000 }).catch(() => {});
      const link = page.locator(`main a[href="${l.href}"], .wide-shell a[href="${l.href}"]`).first();
      await link.click();
      await page.waitForURL((u) => u.pathname === l.href, { timeout: 60000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(800);
      const body = await page.locator('body').innerText();
      const forbidden = /لموظفي المنصة فقط|404|This page could not be found|Application error/.test(body);
      const ok = new URL(page.url()).pathname === l.href && !forbidden;
      const shot = `${channel}-link-${l.href.replace(/\//g, '_')}.png`;
      await page.screenshot({ path: path.join(OUT, shot) });
      rec(`D13 link "${l.text}" -> ${l.href}`, ok ? (page._fails.length || page._errs.length ? 'PARTIAL' : 'PASS') : 'FAIL', `landed=${new URL(page.url()).pathname} apiFails=${JSON.stringify(page._fails.slice(0, 3))} consoleErr=${page._errs.length} shot=${shot}`);
    }

    // 5. Error state + retry
    await page.goto(`${WEB}/admin`, { waitUntil: 'domcontentloaded' });
    let failOnce = true;
    await page.route('**/api/v1/admin/analytics/dashboard', async (route) => {
      if (failOnce) { failOnce = false; return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL', message: 'x' } }) }); }
      return route.continue();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const alert = page.locator('[role=alert]');
    await alert.waitFor({ timeout: 60000 }).catch(() => {});
    const alertText = await alert.innerText().catch(() => '');
    await page.screenshot({ path: path.join(OUT, `${channel}-error-state.png`) });
    await alert.locator('button').click().catch(() => {});
    await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 30000 }).catch(() => {});
    const recovered = await page.getByTestId('an-kpi-gmv').isVisible().catch(() => false);
    rec('D14 dashboard API 500 shows error, Retry recovers', alertText && recovered ? 'PASS' : 'FAIL', `alert="${alertText.replace(/\n/g, ' ')}" recovered=${recovered}`);
    await page.unroute('**/api/v1/admin/analytics/dashboard');

    // 6. Approvals summary failure
    await page.route('**/api/v1/admin/approval-center/summary', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"INTERNAL"}}' }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(6000);
    const apprTxt = await page.getByTestId('an-approvals').innerText().catch(() => '');
    const skel = await page.locator('[data-testid="an-approvals"] .skeleton').count();
    await page.screenshot({ path: path.join(OUT, `${channel}-approvals-fail.png`) });
    rec('D15 approvals summary failure is reported', skel ? 'FAIL' : 'PASS', `after 6s skeleton=${skel} text="${apprTxt.replace(/\n/g, ' | ')}" (no error, no retry)`);
    await page.unroute('**/api/v1/admin/approval-center/summary');

    // 7. Workspaces read failure -> what the gate shows
    await page.route('**/api/v1/me/workspaces**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"UNAVAILABLE"}}' }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(6000);
    const gateTxt = (await page.locator('body').innerText()).slice(0, 400);
    await page.screenshot({ path: path.join(OUT, `${channel}-gate-503.png`) });
    rec('D16 workspaces 503 for an admin is not shown as "forbidden"', /لموظفي المنصة فقط/.test(gateTxt) ? 'FAIL' : 'PASS', `body="${gateTxt.replace(/\n/g, ' | ').slice(0, 200)}"`);
    await page.unroute('**/api/v1/me/workspaces**');

    // 8. English
    await page.evaluate(() => localStorage.setItem('finalpro_lang_pref', 'en'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const en = await page.locator('body').innerText();
    const dir = await page.evaluate(() => document.documentElement.dir);
    const rawKeys = en.match(/\b(an|ac|ao|admin\.nav)\.[a-z_./]+/g) || [];
    const arabicLeft = (en.match(/[\u0600-\u06FF]{3,}[^\n]*/g) || []).slice(0, 8);
    await page.screenshot({ path: path.join(OUT, `${channel}-dashboard-en-desktop.png`), fullPage: true });
    rec('D17 English UI: no raw keys, no Arabic leftovers, dir=ltr', !rawKeys.length && !arabicLeft.length && dir === 'ltr' ? 'PASS' : 'PARTIAL', `dir=${dir} rawKeys=${JSON.stringify(rawKeys.slice(0, 5))} arabic=${JSON.stringify(arabicLeft)}`);
    await page.evaluate(() => localStorage.setItem('finalpro_lang_pref', 'ar'));

    // 9. Mobile 390px
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('an-kpi-gmv').waitFor({ timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, wide: [...document.querySelectorAll('body *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1); }).slice(0, 6).map((e) => e.tagName + '.' + (e.className?.toString() || '').slice(0, 40)) }));
    await page.screenshot({ path: path.join(OUT, `${channel}-dashboard-ar-mobile.png`), fullPage: true });
    rec('D18 mobile 390px: no horizontal overflow', ov.sw <= ov.cw + 1 ? 'PASS' : 'FAIL', JSON.stringify(ov));
    await ctx.close();

    // 10. Reviewer and customer
    for (const [i, id, expect] of [[4, 'D19 reviewer sees plain hub, no figures', 'reviewer'], [2, 'D20 customer sees forbidden state', 'customer']]) {
      const c = await newCtx(browser);
      const reqs = [];
      c.page.on('request', (r) => r.url().includes('/admin/analytics') && reqs.push(r.url()));
      await uiLogin(c.page, i);
      await c.page.waitForURL((u) => u.pathname === '/admin', { timeout: 90000 }).catch(() => {});
      await c.page.waitForTimeout(5000);
      const b = await c.page.locator('body').innerText();
      await c.page.screenshot({ path: path.join(OUT, `${channel}-${expect}.png`), fullPage: true });
      const tilesN = await c.page.locator('.hub-grid a.hub-tile').count();
      const ok = expect === 'reviewer' ? /مراجع التحقق/.test(b) && tilesN > 0 && !reqs.length && !(await c.page.getByTestId('an-kpi-gmv').count()) : /لموظفي المنصة فقط/.test(b) && !reqs.length;
      rec(id, ok ? 'PASS' : 'FAIL', `url=${c.page.url().replace(WEB, '')} tiles=${tilesN} analyticsCalls=${reqs.length} text="${b.replace(/\n/g, ' | ').slice(0, 160)}"`);
      await c.ctx.close();
    }
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, `${channel}-results.json`), JSON.stringify(R, null, 1));
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
