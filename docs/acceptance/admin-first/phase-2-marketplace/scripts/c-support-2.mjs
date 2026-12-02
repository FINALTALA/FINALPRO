// Module C part 2 (API): reported reviews visibility, size guide lifecycle, public collection list. ISOLATED clone.
import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin'; const T = Date.now();
const visible = async (id) => { const cp = sql(`select "canonicalProductId" from reviews where id='${id}'`); return JSON.stringify((await req('GET', `/canonical-products/${cp}/reviews`, null)).b).includes(id); };
const rr = (await req('GET', '/admin/reviews/reported', A)).b;
const [r1, r2] = rr;
if (r1) {
  const v0 = await visible(r1.id);
  const up = await req('PATCH', `/admin/reviews/${r1.id}/decision`, A, { decision: 'uphold', reason: 'P2 acceptance: abusive' });
  rec('C-V3 uphold hides the review publicly', ok(up.s < 300 && v0 && !(await visible(r1.id)) && sql(`select "moderationStatus" from reviews where id='${r1.id}'`) === 'HIDDEN'), `${up.s} visible ${v0}->${await visible(r1.id)}`);
}
if (r2) {
  const v0 = await visible(r2.id);
  const ds = await req('PATCH', `/admin/reviews/${r2.id}/decision`, A, { decision: 'dismiss' });
  rec('C-V5 dismiss keeps the review public', ok(ds.s < 300 && v0 && (await visible(r2.id))), `${ds.s} visible ${v0}->${await visible(r2.id)}`);
}
const media = sql(`select m.id||'|'||m."reviewId" from review_media m limit 1`);
rec('C-V7 hide review media', media ? 'UNVERIFIED' : 'UNVERIFIED', media ? 'media exists - see UI test' : 'DEMO has no review media (0 rows)');
// size guides
const code = 'p2-guide-' + T;
const g1 = await req('POST', '/admin/size-guides', A, { code, name_ar: 'دليل P2', name_en: 'P2 Guide', kind: 'STANDARD', basis: 'BODY' });
rec('C-G2 create size guide', ok(g1.s < 300), `${g1.s} ${g1.code ?? ''} keys=${Object.keys(g1.b).join(',')}`);
const gid = g1.b.id;
const gd = await req('POST', '/admin/size-guides', A, { code, name_ar: 'x', name_en: 'x', kind: 'STANDARD' });
rec('C-G3 duplicate code refused', ok(gd.s === 409), `${gd.s} ${gd.code}`);
const det = await req('GET', `/admin/size-guides/${gid}`, A);
const draftV = (det.b.versions ?? []).find((v) => v.status === 'DRAFT') ?? det.b.versions?.[0];
rec('C-G4 guide detail with a draft version', ok(det.s === 200 && !!draftV), `keys=${Object.keys(det.b).join(',')} versions=${(det.b.versions ?? []).map((v) => v.status).join(',')}`);
const verId = draftV?.id ?? (await req('POST', `/admin/size-guides/${gid}/versions`, A, {})).b?.id;
const draft = { basis: 'BODY', measurements: [{ key: 'CHEST', is_range: true }, { key: 'WAIST', is_range: false }], rows: [{ size_code: 'S', values: { CHEST: { min: 84, max: 88 }, WAIST: { min: 70 } } }, { size_code: 'M', values: { CHEST: { min: 89, max: 94 }, WAIST: { min: 76 } } }] };
const sv = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, draft);
rec('C-G5 save draft table', ok(sv.s < 300), `${sv.s} ${sv.code ?? ''}`);
const badRange = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, { ...draft, rows: [{ size_code: 'S', values: { CHEST: { min: 90, max: 80 }, WAIST: { min: 70 } } }] });
rec('C-G6 min > max refused', ok(badRange.s === 400 || badRange.s === 422), `${badRange.s} ${badRange.code}`);
const dupRow = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, { ...draft, rows: [draft.rows[0], draft.rows[0]] });
rec('C-G6b duplicate size row refused', ok(dupRow.s === 400 || dupRow.s === 422), `${dupRow.s} ${dupRow.code}`);
await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, draft);
const pv = await req('POST', `/admin/size-guides/${gid}/versions/${verId}/publish`, A, {});
rec('C-G7 publish version', ok(pv.s < 300), `${pv.s} ${pv.code ?? ''}`);
const editPub = await req('PUT', `/admin/size-guides/${gid}/versions/${verId}`, A, draft);
rec('C-G7b a published version is immutable', ok(editPub.s >= 400 && editPub.s < 500), `${editPub.s} ${editPub.code}`);
const nv = await req('POST', `/admin/size-guides/${gid}/versions`, A, {});
rec('C-G7c new draft version from the published one', ok(nv.s < 300), `${nv.s} ${nv.code ?? ''}`);
const tax = sql(`select code from taxonomy_categories order by code limit 1`);
const covBefore = JSON.stringify((await req('GET', '/admin/size-guides/coverage', A)).b);
const ap = await req('PUT', `/admin/size-guides/${gid}/applicability`, A, { pairs: [{ category_code: tax, audience: 'WOMEN', is_default: true }] });
rec('C-G8 applicability (category x audience default)', ok(ap.s < 300), `${ap.s} ${ap.code ?? ''} category=${tax}`);
const covAfter = JSON.stringify((await req('GET', '/admin/size-guides/coverage', A)).b);
rec('C-G9 coverage reflects the default', ok(covAfter !== covBefore && covAfter.includes(gid)), '');
const badCat = await req('PUT', `/admin/size-guides/${gid}/applicability`, A, { pairs: [{ category_code: 'NOT_A_CATEGORY', audience: 'WOMEN', is_default: true }] });
rec('C-G8b unknown category code refused', ok(badCat.s >= 400 && badCat.s < 500), `${badCat.s} ${badCat.code}`);
const rn = await req('PUT', `/admin/size-guides/${gid}`, A, { name_ar: 'دليل P2 معدل', name_en: 'P2 Guide renamed' });
rec('C-G12 rename guide', ok(rn.s < 300), `${rn.s}`);
const rt = await req('POST', `/admin/size-guides/${gid}/retire`, A, {});
rec('C-G10 retire guide', ok(rt.s < 300), `${rt.s} ${rt.code ?? ''}`);
const editRetired = await req('PUT', `/admin/size-guides/${gid}`, A, { name_ar: 'بعد التقاعد', name_en: 'after retire' });
rec('C-G11 renaming a retired guide', editRetired.s >= 400 ? 'PASS' : 'PARTIAL', `${editRetired.s} ${editRetired.code ?? ''}`);
const covRet = JSON.stringify((await req('GET', '/admin/size-guides/coverage', A)).b);
rec('C-G13 retired guide no longer the default in coverage', ok(!covRet.includes(gid)), '');
// public collections list after a fresh publish
const slug = 'p2-pub-' + T;
const k = await req('POST', '/admin/collections', A, { slug, title_ar: 'عامة P2', title_en: 'P2 Public' });
await req('PUT', `/admin/collections/${k.b.id}/items`, A, { canonical_product_ids: sql(`select string_agg(id, ',') from (select id from canonical_products where status='PUBLISHED' order by id limit 2) x`).split(',') });
const p = await req('POST', `/admin/collections/${k.b.id}/publish`, A, {});
const pl = await req('GET', '/collections', null);
rec('C-C9 published collection in public list and by slug', ok(p.s < 300 && JSON.stringify(pl.b).includes(slug) && (await req('GET', `/collections/${slug}`, null)).s === 200), `publish=${p.s}`);
const k2 = await req('POST', '/admin/collections', A, { slug: slug + '-d', title_ar: 'مسودة', title_en: 'Draft only' });
const dp = sql(`select id from canonical_products where status='DRAFT' limit 1`);
await req('PUT', `/admin/collections/${k.b.id}/items`, A, { canonical_product_ids: [...sql(`select string_agg(id, ',') from (select id from canonical_products where status='PUBLISHED' order by id limit 2) x`).split(','), dp] });
const pubItems = (await req('GET', `/collections/${slug}`, null)).b;
rec('C-C8 a DRAFT product in a collection stays out of the public view', ok(!JSON.stringify(pubItems).includes(dp)), `public item count=${(pubItems.items ?? pubItems.products ?? []).length}`);
save('c-support-2');
