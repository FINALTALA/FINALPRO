import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin'; const brand = sql('select id from brands order by name limit 1'); const cat = sql('select id from categories where "isRestricted"=false order by id limit 1');
const st = (id) => sql(`select status from canonical_products where id='${id}'`);
// proper lifecycle with a variant
const cp = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: 'P2 Lifecycle ' + Date.now() });
const noVar = await req('POST', `/canonical-products/${cp.b.id}/status-transition`, A, { to_status: 'PENDING_REVIEW' });
rec('B-P6a submit for review without variants refused (rule)', ok(noVar.s === 422), `${noVar.s} ${JSON.stringify(noVar.b.error?.details ?? noVar.b.error?.message).slice(0, 120)}`);
await req('POST', `/canonical-products/${cp.b.id}/variants`, A, { structural_attributes: { size: 'S' } });
for (const to of ['PENDING_REVIEW', 'DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'ARCHIVED', 'PUBLISHED']) {
  const t = await req('POST', `/canonical-products/${cp.b.id}/status-transition`, A, { to_status: to });
  rec(`B-P6 lifecycle -> ${to}`, ok(t.s < 300 && st(cp.b.id) === to), `${t.s} ${t.code ?? ''}`);
}
// loophole evidence on a fresh product
const lp = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: 'P2 Bypass ' + Date.now() });
const a1 = await req('POST', `/canonical-products/${lp.b.id}/status-transition`, A, { to_status: 'ARCHIVED' });
const a2 = await req('POST', `/canonical-products/${lp.b.id}/status-transition`, A, { to_status: 'PUBLISHED' });
const nVar = sql(`select count(*) from canonical_product_variants where "canonicalProductId"='${lp.b.id}'`);
rec('B-P17 DRAFT -> ARCHIVED -> PUBLISHED skips review and the variant gate', a2.s < 300 ? 'FAIL' : 'PASS', `archive=${a1.s} publish=${a2.s} final=${st(lp.b.id)} variants=${nVar}`, a2.s < 300 ? 'MINOR' : '');
// restricted category blocks publish
const rcat = sql(`select id from categories where "isRestricted"=false order by id desc limit 1`);
const rp = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: rcat, model_name: 'P2 RestrictedCat ' + Date.now() });
await req('POST', `/canonical-products/${rp.b.id}/variants`, A, { structural_attributes: { size: 'S' } });
await req('POST', `/canonical-products/${rp.b.id}/status-transition`, A, { to_status: 'PENDING_REVIEW' });
const rc = await req('POST', `/categories/${rcat}/restrict`, A, { reason: 'P2 acceptance restriction of a category' });
const pub = await req('POST', `/canonical-products/${rp.b.id}/status-transition`, A, { to_status: 'PUBLISHED' });
rec('B-P18 publish under a restricted category refused', ok(rc.s < 300 && pub.s === 422), `restrict=${rc.s} publish=${pub.s}`);
await req('POST', `/categories/${rcat}/unrestrict`, A, {});
// split + merge
const v1 = await req('POST', `/canonical-products/${cp.b.id}/variants`, A, { structural_attributes: { size: 'XL' } });
const sp = await req('POST', `/canonical-products/${cp.b.id}/split`, A, { variant_ids: [v1.b.id], brand_id: brand, category_id: cat, model_name: 'P2 Split ' + Date.now() });
const newId = sp.b.new_product_id;
rec('B-P12 split moves the variant to a new product', ok(sp.s < 300 && sql(`select "canonicalProductId" from canonical_product_variants where id='${v1.b.id}'`) === newId), `${sp.s} new=${st(newId)}`);
const mg = await req('POST', `/canonical-products/${newId}/merge`, A, { into_canonical_product_id: cp.b.id });
rec('B-P13 merge: loser MERGED, variants moved to winner', ok(mg.s < 300 && st(newId) === 'MERGED' && sql(`select "canonicalProductId" from canonical_product_variants where id='${v1.b.id}'`) === cp.b.id), `${mg.s} ${mg.code ?? ''} loser=${st(newId)}`);
const mg2 = await req('POST', `/canonical-products/${newId}/merge`, A, { into_canonical_product_id: cp.b.id });
rec('B-P14 merging a MERGED product refused', ok(mg2.s >= 400 && mg2.s < 500), `${mg2.s} ${mg2.code}`);
const mgTerm = await req('POST', `/canonical-products/${newId}/status-transition`, A, { to_status: 'PUBLISHED' });
rec('B-P14b a MERGED product cannot be republished', ok(mgTerm.s === 422), `${mgTerm.s}`);
save('b-offers-3');
