// Module C (API): categories, brands, collections, size guides, reported reviews, store performance. ISOLATED clone.
import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin'; const T = Date.now();

// ---------- roles (writes) ----------
for (const who of ['customer', 'owner', 'reviewer']) {
  const c = await req('POST', '/categories', who, { name_ar: 'x', name_en: 'x' });
  const b = await req('POST', '/brands', who, { name: 'x' });
  const k = await req('GET', '/admin/collections', who);
  const g = await req('GET', '/admin/size-guides', who);
  const r = await req('GET', '/admin/reviews/reported', who);
  rec(`C-R1 writes/admin reads as ${who} refused`, ok([c, b, k, g, r].every((x) => x.s === 403)), [c, b, k, g, r].map((x) => x.s).join('/'));
}

// ---------- categories ----------
const cats0 = await req('GET', '/categories', null);
rec('C-K1 category list = DB', ok(cats0.s === 200 && cats0.b.length === Number(sql('select count(*) from categories'))), `n=${cats0.b.length} keys=${Object.keys(cats0.b[0]).join(',')}`);
const cNew = await req('POST', '/categories', A, { name_ar: 'تصنيف اختبار P2 ' + T, name_en: 'P2 Test Category ' + T });
rec('C-K2 create category', ok(cNew.s < 300), `${cNew.s} ${cNew.code ?? ''}`);
const cDup = await req('POST', '/categories', A, { name_ar: 'تصنيف اختبار P2 ' + T, name_en: 'P2 Test Category ' + T });
rec('C-K3 duplicate name warns', ok(cDup.s === 409), `${cDup.s} ${cDup.code}`);
const cEmpty = await req('POST', '/categories', A, { name_ar: '   ', name_en: '' });
rec('C-K4 empty names refused', ok(cEmpty.s === 400), `${cEmpty.s} ${cEmpty.code}`);
const child = await req('POST', '/categories', A, { name_ar: 'فرعي P2 ' + T, name_en: 'P2 Child ' + T, parent_id: cNew.b.id });
rec('C-K5 create child category', ok(child.s < 300 && child.b.parent_id === cNew.b.id), `${child.s} parent=${child.b.parent_id}`);
const cyc = await req('PATCH', `/categories/${cNew.b.id}`, A, { parent_id: child.b.id });
rec('C-K6 cycle (parent under its own child) refused', ok(cyc.s >= 400 && cyc.s < 500), `${cyc.s} ${cyc.code}`, cyc.s < 300 ? 'MAJOR' : '');
const selfP = await req('PATCH', `/categories/${cNew.b.id}`, A, { parent_id: cNew.b.id });
rec('C-K7 category as its own parent refused', ok(selfP.s >= 400 && selfP.s < 500), `${selfP.s} ${selfP.code}`, selfP.s < 300 ? 'MAJOR' : '');
const ren = await req('PATCH', `/categories/${child.b.id}`, A, { name_en: 'P2 Child renamed ' + T });
rec('C-K8 rename category', ok(ren.s < 300 && sql(`select "nameEn" from categories where id='${child.b.id}'`).includes('renamed')), `${ren.s}`);
const rs = await req('POST', `/categories/${child.b.id}/restrict`, A, { reason: 'P2 acceptance category restriction' });
const pubCat = await req('GET', `/categories/${child.b.id}`, null);
rec('C-K9 restrict; reason hidden from public read', ok(rs.s < 300 && !JSON.stringify(pubCat.b).includes('acceptance category restriction')), `${rs.s} public keys=${Object.keys(pubCat.b).join(',')}`);
const admCat = await req('GET', `/categories/${child.b.id}`, A);
rec('C-K9b admin can read the restriction reason after reload', JSON.stringify(admCat.b).includes('acceptance category restriction') ? 'PASS' : 'FAIL', `admin keys=${Object.keys(admCat.b).join(',')}`, JSON.stringify(admCat.b).includes('acceptance category restriction') ? '' : 'MINOR');
const urs = await req('POST', `/categories/${child.b.id}/unrestrict`, A, {});
rec('C-K10 unrestrict', ok(urs.s < 300), `${urs.s}`);
const delParent = await req('DELETE', `/categories/${cNew.b.id}`, A);
rec('C-K11 delete a category that has children refused', ok(delParent.s >= 400 && delParent.s < 500), `${delParent.s} ${delParent.code}`);
const usedCat = sql('select "categoryId" from canonical_products group by 1 order by count(*) desc limit 1');
const delUsed = await req('DELETE', `/categories/${usedCat}`, A);
rec('C-K12 delete a category in use refused', ok(delUsed.s >= 400 && delUsed.s < 500), `${delUsed.s} ${delUsed.code}`);
const delChild = await req('DELETE', `/categories/${child.b.id}`, A);
const delP = await req('DELETE', `/categories/${cNew.b.id}`, A);
rec('C-K13 delete unused categories', ok(delChild.s < 300 && delP.s < 300 && sql(`select count(*) from categories where id in ('${child.b.id}','${cNew.b.id}')`) === '0'), `${delChild.s}/${delP.s}`);
rec('C-K14 audit for category changes', ok(Number(sql(`select count(*) from audit_logs where action like 'category.%' and "occurredAt" > now() - interval '10 minutes'`)) >= 6), sql(`select string_agg(distinct action, ',') from audit_logs where action like 'category.%' and "occurredAt" > now() - interval '10 minutes'`));

// ---------- brands ----------
const br0 = await req('GET', '/brands', null);
rec('C-B1 brand list = DB', ok(br0.s === 200 && br0.b.length === Number(sql('select count(*) from brands'))), `n=${br0.b.length}`);
const bNew = await req('POST', '/brands', A, { name: 'P2 Brand ' + T });
rec('C-B2 create brand', ok(bNew.s < 300), `${bNew.s}`);
const bDup = await req('POST', '/brands', A, { name: 'p2 brand ' + T });
rec('C-B3 duplicate (case-insensitive) warns', ok(bDup.s === 409), `${bDup.s} ${bDup.code}`);
const bRen = await req('PATCH', `/brands/${bNew.b.id}`, A, { name: 'P2 Brand Renamed ' + T });
rec('C-B4 rename brand', ok(bRen.s < 300), `${bRen.s}`);
const usedBrand = sql('select "brandId" from canonical_products group by 1 order by count(*) desc limit 1');
const bRenClash = await req('PATCH', `/brands/${bNew.b.id}`, A, { name: sql(`select name from brands where id='${usedBrand}'`) });
rec('C-B5 rename onto an existing brand name', bRenClash.s >= 400 ? 'PASS' : 'FAIL', `${bRenClash.s} ${bRenClash.code ?? ''}`, bRenClash.s >= 400 ? '' : 'MINOR');
const bDelUsed = await req('DELETE', `/brands/${usedBrand}`, A);
rec('C-B6 delete a brand in use refused', ok(bDelUsed.s >= 400 && bDelUsed.s < 500), `${bDelUsed.s} ${bDelUsed.code}`);
const bDel = await req('DELETE', `/brands/${bNew.b.id}`, A);
rec('C-B7 delete unused brand', ok(bDel.s < 300), `${bDel.s}`);

// ---------- collections ----------
const k0 = await req('GET', '/admin/collections', A);
rec('C-C1 admin collections (DEMO has none)', ok(k0.s === 200), `n=${(k0.b.items ?? k0.b).length}`);
const slug = 'p2-acceptance-' + T;
const kBad = await req('POST', '/admin/collections', A, { slug: 'Bad Slug!', title_ar: 'x', title_en: 'x' });
rec('C-C2 invalid slug refused', ok(kBad.s === 400), `${kBad.s}`);
const k1 = await req('POST', '/admin/collections', A, { slug, title_ar: 'مجموعة P2', title_en: 'P2 Collection', audience: 'WOMEN', show_on_home: true });
rec('C-C3 create collection (draft)', ok(k1.s < 300), `${k1.s} ${k1.code ?? ''} status=${k1.b.status}`);
const kid = k1.b.id;
const kDup = await req('POST', '/admin/collections', A, { slug, title_ar: 'x', title_en: 'x' });
rec('C-C4 duplicate slug refused', ok(kDup.s === 409), `${kDup.s} ${kDup.code}`);
const pubBefore = await req('GET', `/collections/${slug}`, null);
rec('C-C5 draft collection not public', ok(pubBefore.s === 404), `${pubBefore.s}`);
const emptyPub = await req('POST', `/admin/collections/${kid}/publish`, A, {});
rec('C-C6 publishing an empty collection', emptyPub.s >= 400 ? 'PASS' : 'PARTIAL', `${emptyPub.s} ${emptyPub.code ?? ''}`);
const prods = sql(`select string_agg(id, ',') from (select id from canonical_products where status='PUBLISHED' order by id limit 3) x`).split(',');
const draftProd = sql(`select id from canonical_products where status='DRAFT' limit 1`);
const items = await req('PUT', `/admin/collections/${kid}/items`, A, { canonical_product_ids: prods });
rec('C-C7 set items', ok(items.s < 300), `${items.s} ${items.code ?? ''}`);
const itemsBad = draftProd ? await req('PUT', `/admin/collections/${kid}/items`, A, { canonical_product_ids: [...prods, draftProd] }) : null;
rec('C-C8 a non-published product in a collection', itemsBad ? (itemsBad.s >= 400 ? 'PASS' : 'PARTIAL') : 'UNVERIFIED', itemsBad ? `${itemsBad.s} ${itemsBad.code ?? ''}` : 'no draft product');
if (itemsBad && itemsBad.s < 300) await req('PUT', `/admin/collections/${kid}/items`, A, { canonical_product_ids: prods });
const pb = await req('POST', `/admin/collections/${kid}/publish`, A, {});
const pubAfter = await req('GET', `/collections/${slug}`, null);
const pubList = await req('GET', '/collections', null);
rec('C-C9 publish -> public by slug + in public list', ok(pb.s < 300 && pubAfter.s === 200 && JSON.stringify(pubList.b).includes(slug)), `publish=${pb.s} public=${pubAfter.s} items=${(pubAfter.b.items ?? pubAfter.b.products ?? []).length}`);
const k2 = await req('POST', '/admin/collections', A, { slug: slug + '-b', title_ar: 'مجموعة P2 ب', title_en: 'P2 Collection B' });
const ord = await req('PUT', '/admin/collections/order', A, { collection_ids: [k2.b.id, kid] });
rec('C-C10 reorder collections', ok(ord.s < 300), `${ord.s} ${ord.code ?? ''}`);
const ed = await req('PATCH', `/admin/collections/${kid}`, A, { title_en: 'P2 Collection edited', description_en: 'x'.repeat(281) });
rec('C-C11 description over 280 chars refused', ok(ed.s === 400), `${ed.s}`);
const win = await req('PATCH', `/admin/collections/${kid}`, A, { publish_from: '2030-01-01T00:00:00Z', publish_until: '2029-01-01T00:00:00Z' });
rec('C-C12 publish window end before start refused', win.s >= 400 ? 'PASS' : 'FAIL', `${win.s} ${win.code ?? ''}`, win.s >= 400 ? '' : 'MINOR');
const ar = await req('POST', `/admin/collections/${kid}/archive`, A, {});
const pubArch = await req('GET', `/collections/${slug}`, null);
rec('C-C13 archive -> no longer public', ok(ar.s < 300 && pubArch.s === 404), `archive=${ar.s} public=${pubArch.s}`);
const ro = await req('POST', `/admin/collections/${kid}/reopen`, A, {});
rec('C-C14 reopen', ok(ro.s < 300), `${ro.s} status=${ro.b.status}`);
const del = await req('DELETE', `/admin/collections/${k2.b.id}`, A);
rec('C-C15 delete a collection', ok(del.s < 300 && sql(`select count(*) from platform_collections where id='${k2.b.id}'`) === '0'), `${del.s}`);

// ---------- size guides ----------
const g0 = await req('GET', '/admin/size-guides', A);
const cov = await req('GET', '/admin/size-guides/coverage', A);
rec('C-G1 size guides list + coverage (DEMO has none)', ok(g0.s === 200 && cov.s === 200), `guides=${(g0.b.items ?? g0.b).length} coverage keys=${Object.keys(cov.b).join(',').slice(0, 120)}`);
const code = 'P2-' + T;
const g1 = await req('POST', '/admin/size-guides', A, { code, name_ar: 'دليل P2', name_en: 'P2 Guide', kind: 'STANDARD', basis: 'BODY' });
rec('C-G2 create size guide', ok(g1.s < 300), `${g1.s} ${g1.code ?? ''} ${JSON.stringify(g1.b).slice(0, 120)}`);
const gid = g1.b.id;
const gd = await req('POST', '/admin/size-guides', A, { code, name_ar: 'x', name_en: 'x', kind: 'STANDARD' });
rec('C-G3 duplicate code refused', ok(gd.s === 409), `${gd.s} ${gd.code}`);
const det = await req('GET', `/admin/size-guides/${gid}`, A);
const ver = det.b.versions?.[0]?.id ?? det.b.draft?.id ?? det.b.draft_version_id;
rec('C-G4 guide detail', ok(det.s === 200), `keys=${Object.keys(det.b).join(',')} draft=${ver}`);
const draft = { basis: 'BODY', measurements: [{ key: 'CHEST', is_range: true }, { key: 'WAIST', is_range: false }], rows: [{ size_code: 'S', values: { CHEST: { min: 84, max: 88 }, WAIST: { min: 70 } } }, { size_code: 'M', values: { CHEST: { min: 89, max: 94 }, WAIST: { min: 76 } } }] };
const verId = ver ?? (await req('POST', `/admin/size-guides/${gid}/versions`, A, {})).b?.id;
const sv = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, draft);
rec('C-G5 save draft table', ok(sv.s < 300), `${sv.s} ${sv.code ?? ''} ${JSON.stringify(sv.b).slice(0, 140)}`);
const badRange = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, { ...draft, rows: [{ size_code: 'S', values: { CHEST: { min: 90, max: 80 }, WAIST: { min: 70 } } }] });
rec('C-G6 min > max refused', ok(badRange.s === 400 || badRange.s === 422), `${badRange.s} ${badRange.code}`);
const pv = await req('POST', `/admin/size-guides/${gid}/versions/${verId}/publish`, A, {});
rec('C-G7 publish version', ok(pv.s < 300), `${pv.s} ${pv.code ?? ''}`);
const tax = sql(`select code from taxonomy_categories order by code limit 1`);
const ap = await req('PUT', `/admin/size-guides/${gid}/applicability`, A, { pairs: [{ category_code: tax, audience: 'WOMEN', is_default: true }] });
rec('C-G8 applicability (category x audience default)', ok(ap.s < 300), `${ap.s} ${ap.code ?? ''} category=${tax}`);
const cov2 = await req('GET', '/admin/size-guides/coverage', A);
rec('C-G9 coverage reflects the default', ok(JSON.stringify(cov2.b) !== JSON.stringify(cov.b)), 'coverage changed after applicability');
const rt = await req('POST', `/admin/size-guides/${gid}/retire`, A, {});
rec('C-G10 retire guide', ok(rt.s < 300), `${rt.s} ${rt.code ?? ''}`);
const editRetired = await req('PUT', `/admin/size-guides/${gid}`, A, { name_ar: 'x', name_en: 'y' });
rec('C-G11 editing a retired guide', editRetired.s >= 400 ? 'PASS' : 'PARTIAL', `${editRetired.s} ${editRetired.code ?? ''}`);

// ---------- reported reviews ----------
const rr = await req('GET', '/admin/reviews/reported', A);
const pending = Number(sql(`select count(distinct "reviewId") from review_reports where status='PENDING'`));
rec('C-V1 reported reviews = DB pending', ok(rr.s === 200 && (rr.b.items ?? rr.b).length === pending), `api=${(rr.b.items ?? rr.b).length} db=${pending} keys=${Object.keys((rr.b.items ?? rr.b)[0] ?? {}).join(',')}`);
const list = rr.b.items ?? rr.b; const r1 = list[0], r2 = list[1];
const rid = (x) => x.review_id ?? x.id ?? x.review?.id;
const canonOf = (id) => sql(`select "canonicalProductId" from reviews where id='${id}'`);
const visible = async (id) => JSON.stringify((await req('GET', `/canonical-products/${canonOf(id)}/reviews?limit=50`, null)).b).includes(id);
const v0 = await visible(rid(r1));
const bad = await req('PATCH', `/admin/reviews/${rid(r1)}/decision`, A, { decision: 'delete' });
rec('C-V2 invalid decision refused', ok(bad.s === 400), `${bad.s}`);
const up = await req('PATCH', `/admin/reviews/${rid(r1)}/decision`, A, { decision: 'uphold', reason: 'P2 acceptance: abusive' });
const v1 = await visible(rid(r1));
rec('C-V3 uphold hides the review publicly', ok(up.s < 300 && v0 && !v1), `${up.s} ${up.code ?? ''} visible ${v0}->${v1}`);
const up2 = await req('PATCH', `/admin/reviews/${rid(r1)}/decision`, A, { decision: 'dismiss' });
rec('C-V4 deciding again refused', ok(up2.s === 409 || up2.s === 404), `${up2.s} ${up2.code}`);
if (r2) {
  const vv0 = await visible(rid(r2));
  const ds = await req('PATCH', `/admin/reviews/${rid(r2)}/decision`, A, { decision: 'dismiss' });
  rec('C-V5 dismiss keeps the review public', ok(ds.s < 300 && vv0 && (await visible(rid(r2)))), `${ds.s}`);
}
const rr2 = await req('GET', '/admin/reviews/reported', A);
rec('C-V6 decided reviews leave the queue', ok((rr2.b.items ?? rr2.b).length === pending - (r2 ? 2 : 1)), `${pending} -> ${(rr2.b.items ?? rr2.b).length}`);

// ---------- store performance (flag) ----------
const pf0 = await req('GET', '/admin/vendors/performance', A);
rec('C-F1 performance with flag off -> explicit 404', ok(pf0.s === 404), `${pf0.s} ${pf0.code}`);
const on = await req('PUT', '/admin/feature-flags/vendor_performance_dashboard_enabled', A, { enabled: true });
const pf1 = await req('GET', '/admin/vendors/performance?limit=50', A);
rec('C-F2 enable flag (isolated) -> data', ok(on.s < 300 && pf1.s === 200), `flag=${on.s} perf=${pf1.s} rows=${(pf1.b.items ?? pf1.b).length} keys=${Object.keys((pf1.b.items ?? pf1.b)[0] ?? {}).join(',')}`);
const pfRev = await req('GET', '/admin/vendors/performance', 'reviewer');
rec('C-F3 reviewer refused', ok(pfRev.s === 403), `${pfRev.s}`);
const off = await req('PUT', '/admin/feature-flags/vendor_performance_dashboard_enabled', A, { enabled: false });
const pf2 = await req('GET', '/admin/vendors/performance', A);
rec('C-F4 disable again -> 404', ok(off.s < 300 && pf2.s === 404), `${off.s}/${pf2.s}`);
save('c-support');
