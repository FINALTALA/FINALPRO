// UI sweep of every Marketplace admin page: AR + EN, desktop + phone, console/API errors, role access.
// Usage: node ui-sweep.cjs <chrome|msedge> <web base> <api port> <outdir>
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path');
const [channel = 'chrome', WEB = 'http://127.0.0.1:3223', APIPORT = '3222', outName = 'sweep'] = process.argv.slice(2);
const OUT = path.join(__dirname, 'out', outName + '-' + channel); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const IDS = JSON.parse(fs.readFileSync(path.join(__dirname, 'ids.json'), 'utf8'));
const PAGES = [
  ['vendors', '/admin/vendors'], ['vendor-detail', `/admin/vendors/${IDS.vendor}`],
  ['verification', '/admin/verification'], ['verification-detail', `/admin/verification/${IDS.verif}`],
  ['offers', '/admin/offers'], ['offer-detail', `/admin/offers/${IDS.offer}`],
  ['canonical', '/admin/canonical-products'], ['canonical-detail', `/admin/canonical-products/${IDS.canonical}`],
  ['name-change', '/admin/name-change-requests'],
  ['categories', '/admin/categories'], ['brands', '/admin/brands'],
  ['collections', '/admin/collections'], ['collection-detail', `/admin/collections/${IDS.collection}`],
  ['size-guides', '/admin/size-guides'], ['size-guide-detail', `/admin/size-guides/${IDS.guide}`],
  ['reviews', '/admin/reviews'], ['performance', '/admin/vendors/performance'],
];
const ARABIC = /[\u0600-\u06FF]/;
const R = []; const rec = (id, v, e, sev = '') => { R.push({ id, v, sev, e }); console.log(`[${v}]${sev ? '[' + sev + ']' : ''} ${id} :: ${e}`.slice(0, 400)); };

async function login(b, idx) {
  const ctx = await b.newContext({ viewport: { width: 1366, height: 900 } }); const p = await ctx.newPage();
  p._api = []; p._err = [];
  p.on('response', (r) => { if (r.url().includes(':' + APIPORT + '/') && r.status() >= 400) p._api.push(r.status() + ' ' + r.request().method() + ' ' + r.url().replace(/^.*api\/v1/, '')); });
  p.on('console', (m) => m.type() === 'error' && p._err.push(m.text().slice(0, 150)));
  p.on('pageerror', (e) => p._err.push('PAGEERROR ' + e.message.slice(0, 150)));
  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 180000 }).catch(() => {}); await p.waitForTimeout(1500);
  await p.fill('#phone', roster[idx].phone); await p.fill('#password', roster[idx].password); await p.click('button[type=submit]');
  const enter = p.getByTestId('ws-enter-confirm');
  await p.locator('[data-testid="ws-enter-confirm"], [data-testid="ws-enter-no-access"], .hub-grid').first().waitFor({ timeout: 180000 }).catch(() => {});
  await p.waitForLoadState('networkidle').catch(() => {}); await p.waitForTimeout(800);
  if (await enter.isVisible().catch(() => false)) { await enter.click(); await p.locator('.hub-grid').first().waitFor({ timeout: 180000 }).catch(() => {}); }
  return { ctx, p };
}
async function shownLang(p) { const t = (await p.locator('button.lang-switch').first().innerText().catch(() => '')).trim().toUpperCase(); return t === 'AR' ? 'en' : 'ar'; }
async function setLang(p, lang) { if ((await shownLang(p)) === lang) return; await p.locator('button.lang-switch').first().dispatchEvent('click'); await p.waitForTimeout(1500); }
async function settle(p) { await p.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {}); await p.locator('.skeleton').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => {}); await p.waitForTimeout(800); }

(async () => {
  const b = await chromium.launch({ channel });
  const { ctx, p } = await login(b, 3);
  await setLang(p, 'ar');
  for (const lang of ['ar', 'en']) {
    await setLang(p, lang);
    for (const [name, url] of PAGES) {
      p._api.length = 0; p._err.length = 0;
      const t0 = Date.now();
      await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 180000 }); await settle(p);
      const ms = Date.now() - t0;
      const h1 = (await p.locator('h1').first().innerText().catch(() => '')).trim();
      const main = await p.locator('main, .page-shell').first().innerText().catch(() => '');
      const forbidden = /لموظفي المنصة فقط|platform staff only|لمدير المنصة فقط|administrators only/.test(main);
      const dir = await p.evaluate(() => document.documentElement.dir);
      const shot = `${name}-${lang}-desktop.png`; await p.screenshot({ path: path.join(OUT, shot), fullPage: true });
      const okLoad = h1 && !forbidden && !p._api.length && !p._err.length;
      rec(`U-${name} ${lang} desktop loads`, okLoad ? 'PASS' : 'FAIL', `h1="${h1}" ${ms}ms api=${JSON.stringify(p._api)} console=${JSON.stringify(p._err.slice(0, 2))} shot=${shot}`);
      if (lang === 'en') {
        const lines = [...new Set(main.split('\n').map((s) => s.trim()).filter((s) => ARABIC.test(s)))];
        // Arabic user data (store names, product names) is expected; record every Arabic line for review.
        fs.writeFileSync(path.join(OUT, `${name}-en-arabic-lines.txt`), lines.join('\n'));
        rec(`U-${name} EN text`, dir === 'ltr' ? 'REVIEW' : 'FAIL', `dir=${dir} arabicLines=${lines.length} sample=${JSON.stringify(lines.slice(0, 6))}`);
      } else rec(`U-${name} AR dir`, dir === 'rtl' ? 'PASS' : 'FAIL', `dir=${dir}`);
    }
  }
  // phone width (both languages)
  await p.setViewportSize({ width: 390, height: 844 });
  for (const lang of ['ar', 'en']) {
    await setLang(p, lang);
    for (const [name, url] of PAGES) {
      await p.goto(WEB + url, { waitUntil: 'domcontentloaded' }); await settle(p);
      const m = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        wide: [...document.querySelectorAll('main *, .page-shell *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > innerWidth + 2 && !e.closest('nav, [class*="nav"], [style*="overflow"], table, [class*="scroll"]'); }).slice(0, 4).map((e) => e.tagName + '.' + String(e.className).slice(0, 30)) }));
      const shot = `${name}-${lang}-phone.png`; await p.screenshot({ path: path.join(OUT, shot), fullPage: true });
      rec(`U-${name} ${lang} phone 390px`, m.sw <= m.cw + 1 ? 'PASS' : 'FAIL', `${JSON.stringify(m)} shot=${shot}`);
    }
  }
  await p.setViewportSize({ width: 1366, height: 900 }); await setLang(p, 'ar');
  await ctx.close();
  // reviewer: only verification pages
  const rv = await login(b, 4);
  for (const [name, url] of PAGES) {
    rv.p._api.length = 0;
    await rv.p.goto(WEB + url, { waitUntil: 'domcontentloaded' }); await settle(rv.p);
    const main = await rv.p.locator('body').innerText().catch(() => '');
    const allowed = name.startsWith('verification');
    const denied = /فقط|only|لا تملك|not allowed|forbidden/i.test(main) || rv.p._api.some((x) => x.startsWith('403'));
    rec(`U-role reviewer ${name}`, allowed ? (!rv.p._api.length ? 'PASS' : 'FAIL') : (denied ? 'PASS' : 'FAIL'), `${allowed ? 'expected access' : 'expected refusal'} api=${JSON.stringify(rv.p._api.slice(0, 2))} text="${main.replace(/\n/g, ' | ').slice(0, 120)}"`);
  }
  await rv.ctx.close(); await b.close();
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
