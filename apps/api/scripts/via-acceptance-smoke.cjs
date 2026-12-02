
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const root = 'C:/fpwt/via-acceptance-demo';
const base = 'http://127.0.0.1:3212/api/v1';
function key(name) {
  return 'via-demo-' + createHash('sha256').update(name).digest('hex').slice(0, 24);
}
async function main() {
  assert.equal(process.env.VIA_DEMO_MARKER, 'via-acceptance-v1');
  const db = new URL(process.env.DATABASE_URL);
  assert.equal(db.host, '127.0.0.1:55442');
  assert.equal(db.pathname, '/via_acceptance_demo_2026');
  assert.equal(process.env.REDIS_URL, 'redis://127.0.0.1:56389/1');
  assert.equal(process.env.API_PORT, '3212');
  const roster = JSON.parse(await fs.readFile(root + '/docs/demo-scenarios.json', 'utf8'));
  const checks = [];
  async function request(route, options = {}) {
    const headers = { ...options.headers };
    if (options.token) headers.Authorization = 'Bearer ' + options.token;
    if (options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    if (options.idempotency) headers['Idempotency-Key'] = key(options.idempotency);
    const response = await fetch(base + route, { method: options.method, body: options.body, headers, signal: AbortSignal.timeout(25000), redirect: 'error' });
    if (!response.ok) throw new Error(route + ' HTTP ' + response.status);
    return response;
  }
  async function login(entry) {
    const response = await request('/auth/login', { method: 'POST', body: { phone: entry.phone, password: entry.password } });
    return (await response.json()).session_token;
  }
  async function check(name, route, token) {
    const response = await request(route, { token });
    checks.push({ name, http: response.status });
    return response;
  }
  await check('Health', '/health');
  const admin = await login(roster.accounts[3]);
  const customer = await login(roster.accounts[2]);
  assert(admin && customer, 'Fixture accounts could not sign in');
  checks.push({ name: 'Platform administrator and customer sign-in', http: 200 });
  try {
    if (process.argv.includes('--content')) {
      const list = await (await request('/admin/media?q=VIA%20DEMO%20Homepage', { token: admin })).json();
      let asset = (list.items ?? list).find(item => item.name === 'VIA DEMO Homepage');
      if (!asset) {
        const png = await sharp({ create: { width: 1100, height: 700, channels: 3, background: '#6a4050' } }).png().toBuffer();
        const form = new FormData();
        form.append('file', new Blob([png], { type: 'image/png' }), 'via-demo-home.png');
        asset = await (await request('/admin/media?category=HOMEPAGE&name=VIA%20DEMO%20Homepage', { method: 'POST', token: admin, body: form })).json();
      }
      assert(asset.id, 'Missing uploaded asset ID');
      const registry = await (await request('/admin/content/registry', { token: admin })).json();
      const demoText = { ar: '\u0639\u0631\u0636 \u062a\u062c\u0631\u064a\u0628\u064a', en: 'VIA acceptance demo' };
      for (const page of registry.pages) {
        const current = await (await request('/admin/content/' + page, { token: admin })).json();
        if (!(current.imported === false || current.draft == null && current.document == null && !current.published_revision_id)) continue;
        const available = registry.sections.filter(s => s.page === page);
        const section = page === 'HOMEPAGE' ? available.find(s => s.key === 'home.hero') :
          available.find(s => !s.items && s.fields.some(f => f.type === 'text') && s.fields.every(f => f.type !== 'ref' && (f.type !== 'media' || !f.required))) ?? available[0];
        const fields = Object.fromEntries(section.fields.flatMap(field => {
          if (field.type === 'text') return [[field.name, demoText]];
          if (field.type === 'link') return [[field.name, { href: '/discovery' }]];
          if (page === 'HOMEPAGE' && field.type === 'media' && field.media.includes('IMAGE')) return [[field.name, { source: 'library', assetId: asset.id, alt: demoText }]];
          return [];
        }));
        const doc = { schemaVersion: 1, sections: [{ id: section.key.replaceAll('.', '-'), key: section.key, enabled: true, fields, items: [] }] };
        await request('/admin/content/' + page + '/import', { method: 'POST', token: admin, body: { document: doc }, idempotency: 'content-v1-' + page });
      }
    }
    await check('Discovery catalogue', '/discovery/all');
    await check('Store discovery', '/discovery/stores');
    await check('Cart read', '/cart', customer);
    await check('Order history', '/customers/me/orders', customer);
    await check('Returns history', '/customers/me/returns', customer);
    await check('Admin stores', '/admin/vendors', admin);
    await check('Verification queue', '/admin/verification-queue', admin);
    await check('Dashboard analytics', '/admin/analytics/dashboard', admin);
    const report = await check('Analytics report', '/admin/analytics/report', admin);
    await fs.writeFile(root + '/docs/analytics-report.json', await report.text(), 'utf8');
    const csv = await check('Refund CSV', '/admin/analytics/export?section=refunds&format=csv', admin);
    assert.match(csv.headers.get('content-type'), /csv/i);
    const xlsx = await check('Store XLSX', '/admin/analytics/export?section=stores&format=xlsx', admin);
    assert.equal(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString(), 'PK');
    await check('Content Studio registry', '/admin/content/registry', admin);
    await check('Media Library list', '/admin/media', admin);
    const web = await fetch('http://127.0.0.1:3213/login', { signal: AbortSignal.timeout(70000) });
    assert.equal(web.status, 200);
    checks.push({ name: 'DEMO web login page', http: web.status });
    await fs.writeFile(root + '/docs/smoke-results.json', JSON.stringify(checks, null, 2));
    console.log(JSON.stringify(checks));
  } finally {
    for (const token of [admin, customer]) {
      await request('/auth/logout', { method: 'POST', token }).catch(() => {});
    }
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

