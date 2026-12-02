// Module B part 2 (API): canonical lifecycle/variants/split/merge, rename approval, vendor filter. ISOLATED clone.
import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin';
const fashion = '7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f';
const brand = sql('select id from brands order by name limit 1');
const cat = sql('select id from categories where "isRestricted"=false order by id limit 1');
const st = (id) => sql(`select status from canonical_products where id='${id}'`);

const name = 'P2 Acceptance Model ' + Date.now();
const cp = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: name });
rec('B-P2 create canonical product (DRAFT)', ok(cp.s < 300 && cp.b.status === 'DRAFT'), `${cp.s} ${cp.b.status ?? cp.code} keys=${Object.keys(cp.b).join(',')}`);
const pid = cp.b.id;
const dup = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: name });
rec('B-P3 duplicate name returns a warning (needs confirmation)', ok(dup.s === 409), `${dup.s} ${dup.code}`);
const dupOk = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: name, confirm_despite_duplicate_warning: true });
rec('B-P3b duplicate allowed after explicit confirmation', ok(dupOk.s < 300), `${dupOk.s} ${dupOk.code ?? ''}`);
const anon = await req('GET', '/canonical-products', null);
const leaks = anon.b.filter((p) => p.status !== 'PUBLISHED');
rec('B-P4 anonymous list hides DRAFT products', leaks.length ? 'FAIL' : 'PASS', `non-published visible to anonymous: ${leaks.length} (${[...new Set(leaks.map((p) => p.status))].join(',')})`, leaks.length ? 'MINOR' : '');
const anonOne = await req('GET', `/canonical-products/${pid}`, null);
rec('B-P4b anonymous read of a DRAFT product', anonOne.s === 404 ? 'PASS' : 'FAIL', `${anonOne.s} status=${anonOne.b?.status}`, anonOne.s === 404 ? '' : 'MINOR');
const bad1 = await req('POST', `/canonical-products/${pid}/status-transition`, A, { to_status: 'PUBLISHED' });
rec('B-P5 DRAFT -> PUBLISHED directly refused', ok(bad1.s === 409 || bad1.s === 400), `${bad1.s} ${bad1.code}`);
const badM = await req('POST', `/canonical-products/${pid}/status-transition`, A, { to_status: 'MERGED' });
rec('B-P5b transition to MERGED refused', ok(badM.s >= 400), `${badM.s} ${badM.code}`);
for (const to of ['PENDING_REVIEW', 'PUBLISHED', 'ARCHIVED', 'PUBLISHED']) {
  const t = await req('POST', `/canonical-products/${pid}/status-transition`, A, { to_status: to });
  rec(`B-P6 transition -> ${to}`, ok(t.s < 300 && st(pid) === to), `${t.s} ${t.code ?? ''}`);
}
const up = await req('PATCH', `/canonical-products/${pid}`, A, { tags: ['p2'], seo_title_en: 'P2 SEO', seo_title_ar: 'عنوان P2' });
rec('B-P7 edit canonical product', ok(up.s < 300 && sql(`select "seoTitleEn" from canonical_products where id='${pid}'`) === 'P2 SEO'), `${up.s} ${up.code ?? ''}`);
const badType = await req('PATCH', `/canonical-products/${pid}`, A, { product_type: 'NOT_A_TYPE' });
rec('B-P7b invalid product_type refused', ok(badType.s === 400), `${badType.s}`);
const rs = await req('POST', `/canonical-products/${pid}/restrict`, A, { reason: 'P2 acceptance restriction reason' });
const pubR = await req('GET', `/canonical-products/${pid}`, null);
const admR = await req('GET', `/canonical-products/${pid}`, A);
rec('B-P8 restrict; public read hides the reason', ok(rs.s < 300 && !JSON.stringify(pubR.b).includes('restriction reason')), `${rs.s} public=${pubR.s} is_restricted=${pubR.b?.is_restricted}`);
rec('B-P8b admin can read the restriction reason after reload', JSON.stringify(admR.b).includes('restriction reason') ? 'PASS' : 'FAIL', `admin GET keys=${Object.keys(admR.b).join(',')}`, JSON.stringify(admR.b).includes('restriction reason') ? '' : 'MINOR');
const rsShort = await req('POST', `/canonical-products/${pid}/restrict`, A, { reason: 'x' });
rec('B-P8c restrict twice / too-short reason refused', ok(rsShort.s >= 400), `${rsShort.s} ${rsShort.code}`);
const urs = await req('POST', `/canonical-products/${pid}/unrestrict`, A, {});
rec('B-P9 unrestrict', ok(urs.s < 300 && sql(`select "isRestricted" from canonical_products where id='${pid}'`) === 'f'), `${urs.s} ${urs.code ?? ''}`);
const v1 = await req('POST', `/canonical-products/${pid}/variants`, A, { structural_attributes: { size: 'M' } });
const v2 = await req('POST', `/canonical-products/${pid}/variants`, A, { structural_attributes: { size: 'L' } });
rec('B-P10 add variants', ok(v1.s < 300 && v2.s < 300), `${v1.s}/${v2.s} ${v1.code ?? ''}`);
const vdup = await req('POST', `/canonical-products/${pid}/variants`, A, { structural_attributes: { size: 'M' } });
rec('B-P11 duplicate variant refused', ok(vdup.s >= 400 && vdup.s < 500), `${vdup.s} ${vdup.code}`);
const vl = await req('GET', `/canonical-products/${pid}/variants`, A);
rec('B-P11b variants list', ok(vl.s === 200 && vl.b.length === 2), `n=${vl.b.length}`);
const sp = await req('POST', `/canonical-products/${pid}/split`, A, { variant_ids: [v2.b.id], brand_id: brand, category_id: cat, model_name: 'P2 Split ' + Date.now() });
const newId = sp.b?.id ?? sp.b?.new_canonical_product?.id ?? sp.b?.created?.id ?? sp.b?.canonical_product?.id;
rec('B-P12 split a variant into a new product', ok(sp.s < 300 && !!newId), `${sp.s} ${sp.code ?? ''} ${JSON.stringify(sp.b).slice(0, 160)}`);
if (newId) {
  rec('B-P12b split moved the variant', ok(sql(`select "canonicalProductId" from canonical_product_variants where id='${v2.b.id}'`) === newId), '');
  const mg = await req('POST', `/canonical-products/${newId}/merge`, A, { into_canonical_product_id: pid });
  rec('B-P13 merge back', ok(mg.s < 300 && st(newId) === 'MERGED'), `${mg.s} ${mg.code ?? ''} loser=${st(newId)} mergedInto=${sql(`select "mergedIntoId" from canonical_products where id='${newId}'`) === pid}`);
  const mg2 = await req('POST', `/canonical-products/${newId}/merge`, A, { into_canonical_product_id: pid });
  rec('B-P14 merging a MERGED product refused', ok(mg2.s >= 400 && mg2.s < 500), `${mg2.s} ${mg2.code}`);
}
const self = await req('POST', `/canonical-products/${pid}/merge`, A, { into_canonical_product_id: pid });
rec('B-P15 merge into itself refused', ok(self.s >= 400 && self.s < 500), `${self.s} ${self.code}`);
for (const who of ['customer', 'owner', 'reviewer']) {
  const t = await req('POST', `/canonical-products/${pid}/status-transition`, who, { to_status: 'ARCHIVED' });
  rec(`B-P16 status change as ${who} refused`, ok(t.s === 403), `${t.s}`);
}

// rename approval + vendor filter
const target = sql(`select o."canonicalProductId" from vendor_offers o where o."vendorId"='${fashion}' and o."canonicalProductId" is not null limit 1`);
const nm = () => sql(`select "canonicalNameAr"||' / '||coalesce("canonicalNameEn",'') from canonical_products where id='${target}'`);
const before = nm();
const nr2 = await req('POST', `/vendors/${fashion}/canonical-products/${target}/name-change-requests`, 'owner', { requested_name_ar: 'اسم مقترح ثانٍ P2', requested_name_en: 'P2 second name' });
const id2 = (await req('GET', '/canonical-products/name-change-requests', A)).b[0]?.id;
const dApp = await req('POST', `/canonical-products/name-change-requests/${id2}/decision`, A, { decision: 'approve', note: 'P2 approve' });
rec('B-N6 approve applies the requested names', ok(nr2.s < 300 && dApp.s < 300 && nm() === 'اسم مقترح ثانٍ P2 / P2 second name'), `${dApp.s} before="${before}" after="${nm()}"`);
const v = await req('GET', `/admin/offers?vendor_id=${fashion}&limit=50`, A);
rec('B-L3 vendor filter', ok(v.s === 200 && v.b.items.length === 50 && v.b.items.every((o) => o.store?.id === fashion)), `n=${v.b.items?.length} store keys=${Object.keys(v.b.items?.[0]?.store ?? {}).join(',')}`);
save('b-offers-2');
