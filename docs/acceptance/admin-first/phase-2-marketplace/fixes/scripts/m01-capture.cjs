// M-01: capture each of the 13 pages' visible text in AR (and EN), desktop + phone, Chrome/Edge.
// node m01-capture.cjs <channel> <label> [langs=ar,en] [phone=1]
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path');
const [channel = 'chrome', label = 'baseline', langsArg = 'ar,en', phoneArg = '1'] = process.argv.slice(2);
const WEB = 'http://127.0.0.1:3223';
const OUT = path.join(__dirname, 'm01', `${label}-${channel}`); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const PAGES = [
  ['vendor-detail', '/admin/vendors/7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f'],
  ['verification-detail', '/admin/verification/8c464364-0017-4743-a9b6-71ea22ffa06b?kind=BRANCH&item=a8c9eb6b-7003-49ab-a8dd-43927925a066'],
  ['canonical', '/admin/canonical-products'],
  ['canonical-detail', '/admin/canonical-products/037379ad-8cf4-43f1-a369-a314fd69ce85'],
  ['name-change', '/admin/name-change-requests'],
  ['categories', '/admin/categories'],
  ['brands', '/admin/brands'],
  ['collections', '/admin/collections'],
  ['collection-detail', '/admin/collections/307b2451-17ed-4159-8145-0394c234d8f5'],
  ['size-guides', '/admin/size-guides'],
  ['size-guide-detail', '/admin/size-guides/71060931-dbb9-4e51-a911-4c5f190de906'],
  ['reviews', '/admin/reviews'],
  ['performance', '/admin/vendors/performance'],
];
async function shownLang(p) { const t = (await p.locator('button.lang-switch').first().innerText().catch(() => '')).trim().toUpperCase(); return t === 'AR' ? 'en' : 'ar'; }
async function setLang(p, lang) { if ((await shownLang(p)) === lang) return; await p.locator('button.lang-switch').first().dispatchEvent('click'); await p.waitForTimeout(1500); }
async function settle(p) { await p.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {}); await p.locator('.skeleton').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => {}); await p.waitForTimeout(900); }
// Text of the page body only (not the shared admin frame/header), plus form control labels/placeholders/options.
const grab = () => {
  const root = document.querySelector('[class*="content"] .page-shell, main .page-shell, .page-shell') || document.body;
  const parts = [root.innerText];
  root.querySelectorAll('input[placeholder], textarea[placeholder]').forEach((e) => parts.push('placeholder:' + e.getAttribute('placeholder')));
  root.querySelectorAll('[aria-label]').forEach((e) => parts.push('aria:' + e.getAttribute('aria-label')));
  root.querySelectorAll('option').forEach((e) => parts.push('option:' + e.textContent));
  root.querySelectorAll('[title]').forEach((e) => parts.push('title:' + e.getAttribute('title')));
  return parts.join('\n');
};
(async () => {
  const b = await chromium.launch({ channel });
  const p = await (await b.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  const fails = []; p.on('response', (r) => { if (r.url().includes(':3222/') && r.status() >= 500) fails.push(r.status() + ' ' + r.url()); });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message.slice(0, 160)));
  await p.goto(WEB + '/login?next=%2Fadmin', { waitUntil: 'networkidle', timeout: 240000 }); await p.waitForTimeout(1500);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 240000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
  await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 240000 });
  const result = {};
  const viewports = phoneArg === '1' ? [['desktop', 1366, 900], ['phone', 390, 844]] : [['desktop', 1366, 900]];
  for (const lang of langsArg.split(',')) {
    await setLang(p, lang);
    for (const [vp, w, h] of viewports) {
      await p.setViewportSize({ width: w, height: h });
      for (const [name, url] of PAGES) {
        await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 240000 }); await settle(p);
        const text = await p.evaluate(grab);
        const m = await p.evaluate(() => ({ dir: document.documentElement.dir, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
        result[`${lang}|${vp}|${name}`] = { text, ...m };
        await p.screenshot({ path: path.join(OUT, `${name}-${lang}-${vp}.png`), fullPage: true });
      }
    }
  }
  await setLang(p, 'ar');
  fs.writeFileSync(path.join(OUT, 'capture.json'), JSON.stringify({ result, fails, errs }, null, 1));
  console.log(`captured ${Object.keys(result).length} views, 5xx=${fails.length}, pageErrors=${errs.length}`);
  await b.close();
})().catch((e) => { console.error('FATAL', e.message.split('\n')[0]); process.exit(1); });
