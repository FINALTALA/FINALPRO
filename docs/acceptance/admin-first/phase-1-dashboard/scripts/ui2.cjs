// Focused re-checks: error+retry, gate on workspaces failure, EN toggle, mobile sidebar. Browser = argv[2].
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path');
const WEB = 'http://127.0.0.1:3213'; const channel = process.argv[2] || 'chrome';
const OUT = path.join(__dirname, 'shots-' + channel + '-2'); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const rec = (id, v, e) => console.log(`[${v}] ${id} :: ${e}`);
const kpi = (p) => p.getByTestId('an-kpi-gmv');
(async () => {
  const b = await chromium.launch({ channel });
  const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } }); const p = await ctx.newPage();
  const t0 = Date.now();
  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 120000 }); await p.waitForTimeout(1500);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 120000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
  await p.getByTestId('ws-enter-confirm').click(); await kpi(p).waitFor({ timeout: 120000 });
  rec('B01 login + enter workspace + dashboard', 'PASS', `${Date.now() - t0}ms in ${channel}`);

  // D14 error + retry
  let n = 0;
  await p.route('**/api/v1/admin/analytics/dashboard', (r) => (n++ === 0 ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"INTERNAL_ERROR","message":"x"}}' }) : r.continue()));
  await p.reload({ waitUntil: 'domcontentloaded' });
  const alert = p.locator('.wide-shell [role=alert]');
  await alert.waitFor({ timeout: 60000 }).catch(() => {});
  const at = await alert.innerText().catch(() => '');
  await p.screenshot({ path: path.join(OUT, 'error-state.png') });
  await alert.getByRole('button').click().catch(() => {});
  await kpi(p).waitFor({ timeout: 30000 }).catch(() => {});
  const ok = await kpi(p).isVisible().catch(() => false);
  rec('D14 dashboard 500 -> error + Retry recovers', at && ok && n === 2 ? 'PASS' : 'FAIL', `alert="${at.replace(/\n/g, ' ')}" retryCalls=${n} recovered=${ok}`);
  await p.unroute('**/api/v1/admin/analytics/dashboard');

  // D16 workspaces read failure for a real admin
  await p.route('**/api/v1/me/workspaces**', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"SERVICE_UNAVAILABLE"}}' }));
  await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForTimeout(8000);
  const g = (await p.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 200);
  await p.screenshot({ path: path.join(OUT, 'gate-503.png') });
  rec('D16 workspaces 503 for an admin', /لموظفي المنصة فقط/.test(g) ? 'FAIL' : 'PASS', g);
  await p.unroute('**/api/v1/me/workspaces**');
  await p.reload({ waitUntil: 'domcontentloaded' }); await kpi(p).waitFor({ timeout: 60000 });

  // D17 EN via the real toggle
  const toggle = p.getByRole('button', { name: /^EN$/ }).or(p.locator('button:has-text("EN")')).first();
  const hasToggle = await toggle.isVisible().catch(() => false);
  if (hasToggle) await toggle.click();
  await p.waitForTimeout(2500);
  const en = await p.locator('body').innerText(); const dir = await p.evaluate(() => document.documentElement.dir || getComputedStyle(document.body).direction);
  const arabic = [...new Set(en.match(/[\u0600-\u06FF][\u0600-\u06FF\s]{2,}/g) || [])].slice(0, 15);
  await p.screenshot({ path: path.join(OUT, 'dashboard-en.png'), fullPage: true });
  rec('D17 EN toggle: dashboard fully English, dir=ltr', !arabic.length && dir === 'ltr' ? 'PASS' : 'PARTIAL', `toggle=${hasToggle} dir=${dir} arabicLeft=${JSON.stringify(arabic)}`);
  // back to Arabic
  const ar = p.locator('button:has-text("AR"), button:has-text("ع")').first(); if (await ar.isVisible().catch(() => false)) await ar.click();

  // D18 mobile sidebar behaviour
  await p.setViewportSize({ width: 390, height: 844 }); await p.reload({ waitUntil: 'domcontentloaded' }); await kpi(p).waitFor({ timeout: 60000 }); await p.waitForTimeout(1200);
  const nav = await p.evaluate(() => { const n = document.querySelector('aside nav'); if (!n) return null; const cs = getComputedStyle(n); return { overflowX: cs.overflowX, scrollW: n.scrollWidth, clientW: n.clientWidth, pageSW: document.documentElement.scrollWidth }; });
  await p.screenshot({ path: path.join(OUT, 'mobile-top.png') });
  rec('D18b mobile: sections nav scrolls inside itself, page does not', nav && nav.pageSW <= 391 ? 'PASS' : 'FAIL', JSON.stringify(nav));
  await b.close();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
