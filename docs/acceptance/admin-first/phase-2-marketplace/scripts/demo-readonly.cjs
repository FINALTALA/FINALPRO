// READ-ONLY parity check on VIA DEMO (web :3213, API :3212): Arabic desktop, page loads and list counts only.
// No clicks on actions, no language toggle, no form input. Only writes: the login/workspace audit rows the app records itself.
const { chromium } = require('C:/fpwt/FINALPRO-v1-local/node_modules/playwright-core');
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const WEB = 'http://127.0.0.1:3213';
const OUT = path.join(__dirname, 'out', 'demo-readonly'); fs.mkdirSync(OUT, { recursive: true });
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const dsql = (q) => execFileSync('docker', ['exec', 'via-acceptance-demo-postgres', 'psql', '-U', 'via_demo', '-d', 'via_acceptance_demo_2026', '-At', '-c', q], { encoding: 'utf8' }).trim();
const R = []; const rec = (id, v, e) => { R.push({ id, v, e }); console.log(`[${v}] ${id} :: ${e}`.slice(0, 300)); };
const PAGES = [
  ['vendors', '/admin/vendors', 'select count(*) from vendors'], ['vendor-detail', '/admin/vendors/7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f'],
  ['verification', '/admin/verification'], ['verification-detail', '/admin/verification/8c464364-0017-4743-a9b6-71ea22ffa06b?kind=BRANCH&item=a8c9eb6b-7003-49ab-a8dd-43927925a066'],
  ['offers', '/admin/offers'], ['offer-detail', '/admin/offers/02946f0e-75b1-494c-a474-838f3d267ff0'],
  ['canonical', '/admin/canonical-products'], ['canonical-detail', '/admin/canonical-products/037379ad-8cf4-43f1-a369-a314fd69ce85'],
  ['name-change', '/admin/name-change-requests'], ['categories', '/admin/categories'], ['brands', '/admin/brands'],
  ['collections', '/admin/collections'], ['size-guides', '/admin/size-guides'], ['reviews', '/admin/reviews'], ['performance', '/admin/vendors/performance'],
];
(async () => {
  const before = dsql(`select (select count(*) from vendors)||'/'||(select count(*) from vendor_offers)||'/'||(select count(*) from categories)||'/'||(select count(*) from brands)||'/'||(select count(*) from offer_platform_holds)||'/'||(select "languagePref" from users where phone='+970560000004')`);
  const b = await chromium.launch({ channel: process.argv[2] || 'chrome' });
  const p = await (await b.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  const api = []; const writes = [];
  p.on('response', (r) => { if (r.url().includes(':3212/') && r.status() >= 400) api.push(r.status() + ' ' + r.url().replace(/^.*api\/v1/, '')); });
  p.on('request', (r) => { if (r.url().includes(':3212/') && r.method() !== 'GET' && !/auth\/login|workspace-sessions/.test(r.url())) writes.push(r.method() + ' ' + r.url()); });
  await p.goto(`${WEB}/login?next=%2Fadmin`, { waitUntil: 'networkidle', timeout: 180000 }); await p.waitForTimeout(1200);
  await p.fill('#phone', roster[3].phone); await p.fill('#password', roster[3].password); await p.click('button[type=submit]');
  await p.getByTestId('ws-enter-confirm').waitFor({ timeout: 180000 }); await p.waitForLoadState('networkidle'); await p.waitForTimeout(800);
  await p.getByTestId('ws-enter-confirm').click(); await p.locator('.hub-grid').first().waitFor({ timeout: 180000 });
  for (const [name, url] of PAGES) {
    api.length = 0;
    await p.goto(WEB + url, { waitUntil: 'domcontentloaded', timeout: 180000 }); await p.waitForLoadState('networkidle').catch(() => {}); await p.waitForTimeout(1000);
    const h1 = (await p.locator('h1').first().innerText().catch(() => '')).trim();
    await p.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true });
    const expected404 = name === 'performance' && api.every((a) => a.startsWith('404 /admin/vendors/performance'));
    rec(`DEMO-${name}`, h1 && (!api.length || expected404) ? 'PASS' : 'FAIL', `h1="${h1}" api=${JSON.stringify(api)}`);
  }
  await b.close();
  const after = dsql(`select (select count(*) from vendors)||'/'||(select count(*) from vendor_offers)||'/'||(select count(*) from categories)||'/'||(select count(*) from brands)||'/'||(select count(*) from offer_platform_holds)||'/'||(select "languagePref" from users where phone='+970560000004')`);
  rec('DEMO-unchanged business data (vendors/offers/categories/brands/holds/admin language)', before === after && !writes.length ? 'PASS' : 'FAIL', `before=${before} after=${after} non-GET requests=${JSON.stringify(writes)}`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(R, null, 1));
})().catch((e) => { console.error('FATAL', e.message.split('\n')[0]); process.exit(1); });
