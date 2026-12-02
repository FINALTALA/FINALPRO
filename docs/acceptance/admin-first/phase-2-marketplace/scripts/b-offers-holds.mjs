// Module B (API): offer moderation, canonical products, name-change requests. ISOLATED clone.
import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin';
const fashion = '7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f';

// ---------- roles ----------
for (const [who, code] of [[null, 401], ['customer', 403], ['owner', 403], ['reviewer', 403]]) {
  const r = await req('GET', '/admin/offers', who);
  rec(`B-R1 /admin/offers as ${who ?? 'anonymous'}`, ok(r.s === code), `${r.s}`);
}
for (const [who, code] of [['customer', 403], ['owner', 403], ['reviewer', 403]]) {
  const r = await req('GET', '/canonical-products/name-change-requests', who);
  rec(`B-R2 name-change queue as ${who}`, ok(r.s === code), `${r.s}`);
  const c = await req('POST', '/canonical-products', who, { brand_id: '00000000-0000-4000-8000-000000000000', category_id: '00000000-0000-4000-8000-000000000000', model_name: 'x' });
  rec(`B-R3 create canonical product as ${who}`, ok(c.s === 403), `${c.s}`);
}

// ---------- offers list ----------
const total = Number(sql('select count(*) from vendor_offers'));
let seen = [], cur = null, pages = 0;
do { const r = await req('GET', `/admin/offers?limit=50${cur ? '&cursor=' + encodeURIComponent(cur) : ''}`, A); seen.push(...r.b.items); cur = r.b.next_cursor; pages++; } while (cur && pages < 10);
rec('B-L1 offers list paginates over every offer', ok(seen.length === total && new Set(seen.map((o) => o.id)).size === total), `api=${seen.length} db=${total} pages=${pages} keys=${Object.keys(seen[0] ?? {}).join(',')}`);
for (const st of ['DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED']) {
  const n = Number(sql(`select count(*) from vendor_offers where status='${st}'`));
  const r = await req('GET', `/admin/offers?status=${st}&limit=50`, A);
  rec(`B-L2 status=${st}`, ok(r.s === 200 && (r.b.items.length === Math.min(n, 50)) && r.b.items.every((o) => o.status === st)), `api=${r.b.items?.length} db=${n}`);
}
{
  const v = await req('GET', `/admin/offers?vendor_id=${fashion}&limit=50`, A);
  rec('B-L3 vendor filter', ok(v.s === 200 && v.b.items.every((o) => (o.vendor_id ?? o.vendor?.id) === fashion)), `n=${v.b.items?.length}`);
  const title = sql(`select "titleAr" from vendor_offers where "vendorId"='${fashion}' and status='ACTIVE' order by id limit 1`);
  const q = await req('GET', `/admin/offers?q=${encodeURIComponent(title)}`, A);
  rec('B-L4 search by Arabic title', ok(q.s === 200 && q.b.items.length >= 1), `q="${title}" hits=${q.b.items?.length}`);
  const en = sql(`select "titleEn" from vendor_offers where "titleEn" is not null and status='ACTIVE' limit 1`);
  const qe = await req('GET', `/admin/offers?q=${encodeURIComponent(en)}`, A);
  rec('B-L5 search by English title', qe.b.items?.length ? 'PASS' : 'FAIL', `q="${en}" hits=${qe.b.items?.length}`);
  const bh = await req('GET', '/admin/offers?hold=X', A), bs = await req('GET', '/admin/offers?status=X', A);
  rec('B-L6 bad hold/status filter -> 400', ok(bh.s === 400 && bs.s === 400), `${bh.code}/${bs.code}`);
  const held0 = await req('GET', '/admin/offers?hold=held', A);
  rec('B-L7 held filter (DEMO has no holds)', ok(held0.s === 200 && held0.b.items.length === 0), `n=${held0.b.items?.length} (DEMO data: 0 holds)`);
}

// ---------- HIDE hold: connected flow ----------
const offerId = sql(`select o.id from vendor_offers o where o."vendorId"='${fashion}' and o.status='ACTIVE' and exists (select 1 from branch_stock s join offer_variants v on v.id=s."offerVariantId" where v."vendorOfferId"=o.id and s.quantity>0) order by o.id limit 1`);
const variantId = sql(`select v.id from offer_variants v join branch_stock s on s."offerVariantId"=v.id where v."vendorOfferId"='${offerId}' and s.quantity>0 limit 1`);
const slug = sql(`select slug from vendors where id='${fashion}'`);
const inDiscovery = async () => JSON.stringify((await req('GET', '/discovery/all?limit=60&page=1', null)).b).includes(offerId) || JSON.stringify((await req('GET', '/discovery/all?limit=60&page=2', null)).b).includes(offerId);
const inStore = async () => { let all = ''; for (let p = 1; p <= 3; p++) all += JSON.stringify((await req('GET', `/storefronts/${slug}/products?page=${p}`, null)).b); return all.includes(offerId); };
const d0 = await req('GET', `/admin/offers/${offerId}`, A);
rec('B-D1 offer detail', ok(d0.s === 200), `keys=${Object.keys(d0.b).join(',').slice(0, 300)}`);
const nf = await req('GET', '/admin/offers/00000000-0000-4000-8000-000000000000', A), bad = await req('GET', '/admin/offers/xyz', A);
rec('B-D2 unknown / malformed offer id', ok(nf.s === 404 && bad.s === 400), `${nf.s} ${nf.code} / ${bad.s} ${bad.code}`);
const discBefore = await inDiscovery(), storeBefore = await inStore();
const h0 = await req('POST', `/admin/offers/${offerId}/hold`, A, { action: 'HIDE', reason: 'ab' });
rec('B-H1 hold reason under 3 chars refused', ok(h0.s === 400), `${h0.s} ${h0.code}`);
const h1 = await req('POST', `/admin/offers/${offerId}/hold`, A, { action: 'HIDE', reason: 'P2 acceptance: misleading photo' });
rec('B-H2 HIDE hold placed', ok(h1.s < 300), `${h1.s} ${h1.code ?? ''}`);
const h2 = await req('POST', `/admin/offers/${offerId}/hold`, A, { action: 'HIDE', reason: 'P2 acceptance second' });
rec('B-H3 second hold -> 409', ok(h2.s === 409), `${h2.s} ${h2.code}`);
const discAfter = await inDiscovery(), storeAfter = await inStore();
rec('B-H4 held offer leaves discovery + storefront', ok(discBefore && storeBefore && !discAfter && !storeAfter), `discovery ${discBefore}->${discAfter} storefront ${storeBefore}->${storeAfter}`);
const cart = await req('POST', '/cart/items', 'customer', { vendor_id: fashion, offer_variant_id: variantId, quantity: 1 });
rec('B-H5 held offer cannot be added to a cart', ok(cart.s >= 400), `${cart.s} ${cart.code}`);
const ow = await req('GET', `/vendors/${fashion}/offers/${offerId}/platform-hold`, 'owner');
rec('B-H6 owner sees the hold and its reason', ok(ow.s === 200 && JSON.stringify(ow.b).includes('misleading photo')), `${ow.s} ${JSON.stringify(ow.b).slice(0, 200)}`);
const corrOnHide = await req('POST', `/vendors/${fashion}/offers/${offerId}/platform-hold/correction`, 'owner', { offer_revision: Number(sql(`select "contentRevision" from vendor_offers where id='${offerId}'`)) });
rec('B-H7 owner cannot submit a correction for a HIDE hold', ok(corrOnHide.s === 409 || corrOnHide.s === 400), `${corrOnHide.s} ${corrOnHide.code}`);
const listHeld = await req('GET', '/admin/offers?hold=HIDE', A);
rec('B-H8 admin filter hold=HIDE shows it', ok(listHeld.b.items.some((o) => o.id === offerId)), `n=${listHeld.b.items.length}`);
const rev = Number(sql(`select "contentRevision" from vendor_offers where id='${offerId}'`));
const rStale = await req('POST', `/admin/offers/${offerId}/hold/restore`, A, { note: 'restore', offer_revision: rev + 5 });
rec('B-H9 restore with a stale revision refused', ok(rStale.s === 409), `${rStale.s} ${rStale.code}`);
const r1 = await req('POST', `/admin/offers/${offerId}/hold/restore`, A, { note: 'P2 acceptance restore', offer_revision: rev });
rec('B-H10 restore HIDE hold', ok(r1.s < 300), `${r1.s} ${r1.code ?? ''}`);
rec('B-H11 offer back in discovery + storefront', ok((await inDiscovery()) && (await inStore())), '');
const r2 = await req('POST', `/admin/offers/${offerId}/hold/restore`, A, { note: 'again', offer_revision: rev });
rec('B-H12 restore without an open hold -> 409', ok(r2.s === 409), `${r2.s} ${r2.code}`);
rec('B-H13 audit trail for hold + restore', ok(Number(sql(`select count(*) from audit_logs where "entityId"='${offerId}' and action like 'offer.platform_hold%'`)) >= 2), sql(`select string_agg(action, ',') from audit_logs where "entityId"='${offerId}' and action like 'offer.%'`));

// ---------- REQUEST_CHANGES: correction round trip ----------
const off2 = sql(`select id from vendor_offers where "vendorId"='${fashion}' and status='ACTIVE' and id<>'${offerId}' order by id limit 1`);
const q1 = await req('POST', `/admin/offers/${off2}/hold`, A, { action: 'REQUEST_CHANGES', reason: 'P2 acceptance: wrong size table' });
rec('B-C1 REQUEST_CHANGES hold', ok(q1.s < 300), `${q1.s} ${q1.code ?? ''}`);
const rev2 = Number(sql(`select "contentRevision" from vendor_offers where id='${off2}'`));
const early = await req('POST', `/admin/offers/${off2}/hold/restore`, A, { note: 'too early', offer_revision: rev2 });
rec('B-C2 restore before any correction refused', ok(early.s === 409), `${early.s} ${early.code}`);
const retNo = await req('POST', `/admin/offers/${off2}/hold/return-correction`, A, { note: 'nothing yet' });
rec('B-C3 return-correction with nothing submitted refused', ok(retNo.s === 409), `${retNo.s} ${retNo.code}`);
const c1 = await req('POST', `/vendors/${fashion}/offers/${off2}/platform-hold/correction`, 'owner', { offer_revision: rev2, note: 'fixed the size table' });
rec('B-C4 owner submits correction', ok(c1.s < 300), `${c1.s} ${c1.code ?? ''} ${JSON.stringify(c1.b).slice(0, 160)}`);
const sub = await req('GET', '/admin/offers?hold=correction_submitted', A);
rec('B-C5 admin filter correction_submitted shows it', ok(sub.b.items.some((o) => o.id === off2)), `n=${sub.b.items.length}`);
const back = await req('POST', `/admin/offers/${off2}/hold/return-correction`, A, { note: 'P2: still wrong' });
rec('B-C6 admin returns the correction', ok(back.s < 300), `${back.s} ${back.code ?? ''}`);
const c2 = await req('POST', `/vendors/${fashion}/offers/${off2}/platform-hold/correction`, 'owner', { offer_revision: rev2, note: 'second try' });
rec('B-C7 owner re-submits', c2.s < 300 ? 'PASS' : 'PARTIAL', `${c2.s} ${c2.code ?? ''}`);
const fin = await req('POST', `/admin/offers/${off2}/hold/restore`, A, { note: 'P2 accepted', offer_revision: Number(sql(`select "contentRevision" from vendor_offers where id='${off2}'`)) });
rec('B-C8 restore after correction', ok(fin.s < 300 && Number(sql(`select count(*) from offer_platform_holds where "vendorOfferId"='${off2}' and "releasedAt" is null`)) === 0), `${fin.s} ${fin.code ?? ''}`);

save('b-offers');
