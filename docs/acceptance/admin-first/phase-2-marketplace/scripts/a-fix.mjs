import { req, rec, ok, save, sql, R } from './h.mjs';
const fashion = '7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f'; const slug = sql(`select slug from vendors where id='${fashion}'`);
const body = { reason_code: 'POLICY_VIOLATION', reason: 'P2 acceptance isolated suspension (valid length)' };
const pub0 = await req('GET', `/storefronts/${slug}`, null), home0 = await req('GET', `/storefronts/${slug}/home`, null), cat0 = await req('GET', `/storefronts/${slug}/products?limit=5`, null);
const s = await req('POST', `/admin/vendors/${fashion}/suspend`, 'admin', body);
const twice = await req('POST', `/admin/vendors/${fashion}/suspend`, 'admin', body);
rec('A-S6 suspend twice -> 409', ok(twice.s === 409), `${twice.s} ${twice.code}`);
const pub = await req('GET', `/storefronts/${slug}`, null), home = await req('GET', `/storefronts/${slug}/home`, null), cat = await req('GET', `/storefronts/${slug}/products?limit=5`, null);
const susp = sql(`select slug from vendors where id='efa9bea0-577d-4cab-acc6-941f188b913c'`); const seeded = await req('GET', `/storefronts/${susp}`, null);
console.log('STOREFRONT before', pub0.s, Object.keys(pub0.b), 'home', home0.s, 'products', cat0.s, (cat0.b.items ?? cat0.b.products ?? []).length);
console.log('STOREFRONT after ', pub.s, JSON.stringify(pub.b).slice(0, 400));
console.log('HOME after', home.s, JSON.stringify(home.b).slice(0, 200)); console.log('PRODUCTS after', cat.s, JSON.stringify(cat.b).slice(0, 200));
console.log('SEEDED SUSPENDED store', seeded.s, JSON.stringify(seeded.b).slice(0, 200));
const re = await req('POST', `/admin/vendors/${fashion}/reactivate`, 'admin', { reason: 'P2 acceptance restore after test' });
const re2 = await req('POST', `/admin/vendors/${fashion}/reactivate`, 'admin', { reason: 'P2 acceptance restore after test' });
rec('A-S14 reactivate non-suspended -> 409', ok(re.s < 300 && re2.s === 409), `${re.s} then ${re2.s} ${re2.code}`);
for (const [name, id] of [['UNDER_REVIEW', '8c464364-0017-4743-a9b6-71ea22ffa06b'], ['REJECTED', '7a947bfe-0aa7-4e9b-a0cc-33111917471a'], ['SUSPENDED', 'efa9bea0-577d-4cab-acc6-941f188b913c']]) {
  const r = await req('POST', `/admin/vendors/${id}/suspend`, 'admin', body);
  rec(`A-S16 suspend a ${name} store -> 409`, ok(r.s === 409), `${r.s} ${r.code}`);
}
const lng = await req('POST', `/admin/vendors/${fashion}/suspend`, 'admin', { reason_code: 'OTHER', reason: 'x'.repeat(1001) });
rec('A-S17 reason over 1000 chars refused', ok(lng.s === 400), `${lng.s}`);
save('a-fix');
