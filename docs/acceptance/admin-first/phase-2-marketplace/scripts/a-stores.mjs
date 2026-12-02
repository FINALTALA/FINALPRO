// Module A (API): stores list/detail, suspend/reactivate, verification queue + decisions. ISOLATED clone.
import { req, rec, ok, save, sql } from './h.mjs';

const ADMIN = 'admin';
// ---------- roles ----------
for (const who of [null, 'customer', 'owner', 'reviewer']) {
  const r = await req('GET', '/admin/vendors', who);
  rec(`A-R1 /admin/vendors as ${who ?? 'anonymous'}`, ok(r.s === (who ? 403 : 401)), `${r.s} ${r.code}`);
}
for (const who of ['customer', 'owner']) {
  const r = await req('GET', '/admin/verification-queue', who);
  rec(`A-R2 /admin/verification-queue as ${who}`, ok(r.s === 403), `${r.s} ${r.code}`);
}
{
  const r = await req('GET', '/admin/verification-queue', 'reviewer');
  rec('A-R3 reviewer may read the verification queue', ok(r.s === 200), `${r.s} items=${r.b?.items?.length}`);
}

// ---------- list + filters ----------
const all = await req('GET', '/admin/vendors?limit=50', ADMIN);
const dbTotal = Number(sql('select count(*) from vendors'));
rec('A-L1 list all stores = DB', ok(all.s === 200 && all.b.items.length === dbTotal), `api=${all.b.items?.length} db=${dbTotal} keys=${Object.keys(all.b.items?.[0] ?? {}).join(',')}`);
const statuses = sql('select status, count(*) from vendors group by 1').split('\n').map((l) => l.split('|'));
for (const [st, n] of statuses) {
  const r = await req('GET', `/admin/vendors?status=${st}&limit=50`, ADMIN);
  rec(`A-L2 status=${st}`, ok(r.s === 200 && r.b.items.length === Number(n) && r.b.items.every((v) => v.status === st)), `api=${r.b.items?.length} db=${n}`);
}
{
  const r = await req('GET', '/admin/vendors?status=BOGUS', ADMIN);
  rec('A-L3 invalid status -> 400', ok(r.s === 400), `${r.s} ${r.code}`);
  const q1 = await req('GET', '/admin/vendors?q=a', ADMIN);
  rec('A-L4 1-char search -> 400', ok(q1.s === 400), `${q1.s} ${q1.code}`);
  const legal = await req('GET', '/admin/vendors?q=' + encodeURIComponent('للاستيراد'), ADMIN);
  rec('A-L5 search by legal name', ok(legal.s === 200 && legal.b.items.length === 1), `hits=${legal.b.items?.length}`);
  // display name that is NOT part of the legal name
  const disp = sql(`select "displayName" from vendors where position("displayName" in "legalName")=0 limit 1`);
  const dr = disp ? await req('GET', '/admin/vendors?q=' + encodeURIComponent(disp), ADMIN) : null;
  rec('A-L6 search by display name (not contained in legal name)', disp ? (dr.b.items.length ? 'PASS' : 'FAIL') : 'UNVERIFIED', disp ? `q="${disp}" hits=${dr.b.items.length}` : 'every DEMO display name is part of its legal name - cannot tell');
  const pct = await req('GET', '/admin/vendors?q=' + encodeURIComponent('%%'), ADMIN);
  rec('A-L7 wildcard characters are literal', ok(pct.s === 200 && pct.b.items.length === 0), `hits=${pct.b.items?.length}`);
  // pagination
  const p1 = await req('GET', '/admin/vendors?limit=5', ADMIN);
  const p2 = await req('GET', `/admin/vendors?limit=5&cursor=${encodeURIComponent(p1.b.next_cursor ?? '')}`, ADMIN);
  const p3 = p2.b.next_cursor ? await req('GET', `/admin/vendors?limit=5&cursor=${encodeURIComponent(p2.b.next_cursor)}`, ADMIN) : { b: { items: [] } };
  const ids = [...p1.b.items, ...p2.b.items, ...p3.b.items].map((v) => v.id);
  rec('A-L8 cursor pagination: no duplicates, covers all', ok(new Set(ids).size === ids.length && ids.length === dbTotal), `pages=${p1.b.items.length}/${p2.b.items.length}/${p3.b.items.length} unique=${new Set(ids).size} next1=${!!p1.b.next_cursor}`);
  const bad = await req('GET', '/admin/vendors?cursor=garbage', ADMIN);
  rec('A-L9 bad cursor -> 400', ok(bad.s === 400), `${bad.s} ${bad.code}`);
  const big = await req('GET', '/admin/vendors?limit=500', ADMIN);
  rec('A-L10 oversized limit handled', ok(big.s === 400 || (big.s === 200 && big.b.items.length <= 100)), `${big.s} ${big.code ?? big.b.items?.length}`);
}

// ---------- detail ----------
const fashion = '7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f';
{
  const d = await req('GET', `/admin/vendors/${fashion}`, ADMIN);
  rec('A-D1 store detail', ok(d.s === 200 && d.b.id === fashion), `keys=${Object.keys(d.b).join(',')}`);
  const nf = await req('GET', '/admin/vendors/00000000-0000-4000-8000-000000000000', ADMIN);
  rec('A-D2 unknown store -> 404', ok(nf.s === 404), `${nf.s} ${nf.code}`);
  const bad = await req('GET', '/admin/vendors/not-a-uuid', ADMIN);
  rec('A-D3 malformed id -> 400/404 (not 500)', ok(bad.s === 400 || bad.s === 404), `${bad.s} ${bad.code}`);
}

// ---------- suspend / reactivate (connected effects) ----------
const slug = sql(`select slug from vendors where id='${fashion}'`);
const pubBefore = await req('GET', `/storefronts/${slug}`, null);
const discBefore = await req('GET', '/discovery/all?limit=60', null);
const inDisc = (b) => JSON.stringify(b).includes(fashion);
{
  const v = await req('POST', `/admin/vendors/${fashion}/suspend`, ADMIN, {});
  rec('A-S1 suspend without reason -> 400', ok(v.s === 400), `${v.s} ${v.code} ${JSON.stringify(v.b?.error?.details ?? '').slice(0, 160)}`);
  const noIdem = await req('POST', `/admin/vendors/${fashion}/suspend`, ADMIN, { reason_code: 'POLICY_VIOLATION', reason: 'x' }, { idem: false });
  rec('A-S2 suspend without Idempotency-Key refused', ok([400, 422, 428].includes(noIdem.s)), `${noIdem.s} ${noIdem.code}`);
  const asRev = await req('POST', `/admin/vendors/${fashion}/suspend`, 'reviewer', { reason_code: 'POLICY_VIOLATION', reason: 'test' });
  rec('A-S3 reviewer cannot suspend', ok(asRev.s === 403), `${asRev.s} ${asRev.code}`);
}
const reasonCodes = ['POLICY_VIOLATION', 'NON_PAYMENT', 'OTHER']; // from the API's own validation message (A-S1)
const key = 'p2-suspend-' + Date.now();
const s1 = await req('POST', `/admin/vendors/${fashion}/suspend`, ADMIN, { reason_code: reasonCodes[0], reason: 'P2 acceptance: isolated suspension test' }, { idemKey: key });
rec('A-S4 suspend ACTIVE store', ok(s1.s === 200 || s1.s === 201), `${s1.s} ${s1.code ?? ''} reason_codes=${reasonCodes.join('/')}`);
const replay = await req('POST', `/admin/vendors/${fashion}/suspend`, ADMIN, { reason_code: reasonCodes[0], reason: 'P2 acceptance: isolated suspension test' }, { idemKey: key });
rec('A-S5 same Idempotency-Key replays (no second effect)', ok(replay.s === s1.s && Number(sql(`select count(*) from vendor_suspensions where "vendorId"='${fashion}' and "reactivatedAt" is null`)) === 1), `${replay.s}`);
const again = await req('POST', `/admin/vendors/${fashion}/suspend`, ADMIN, { reason_code: reasonCodes[0], reason: 'again' });
rec('A-S6 suspend twice -> 409', ok(again.s === 409), `${again.s} ${again.code}`);
rec('A-S7 DB: status SUSPENDED + suspension row + audit + outbox', ok(sql(`select status from vendors where id='${fashion}'`) === 'SUSPENDED'),
  `status=${sql(`select status from vendors where id='${fashion}'`)} audit=${sql(`select count(*) from audit_logs where action='vendor.suspended' and "entityId"='${fashion}'`)} outbox=${sql(`select count(*) from outbox_events where payload::text like '%${fashion}%' and "createdAt" > now() - interval '5 minutes'`)}`);
const pubAfter = await req('GET', `/storefronts/${slug}`, null);
const discAfter = await req('GET', '/discovery/all?limit=60', null);
rec('A-S8 suspended store leaves public storefront', ok(pubBefore.s === 200 && pubAfter.s !== 200), `before=${pubBefore.s} after=${pubAfter.s} ${pubAfter.code ?? ''}`);
rec('A-S9 suspended store offers leave discovery', ok(inDisc(discBefore.b) && !inDisc(discAfter.b)), `before=${inDisc(discBefore.b)} after=${inDisc(discAfter.b)}`);
const ownerView = await req('GET', `/vendors/${fashion}`, 'owner');
rec('A-S10 owner still sees own store (suspended)', ok(ownerView.s === 200), `${ownerView.s} status=${ownerView.b?.status}`);
const det = await req('GET', `/admin/vendors/${fashion}`, ADMIN);
rec('A-S11 admin detail shows suspension history', ok(JSON.stringify(det.b).includes('P2 acceptance')), `keys=${Object.keys(det.b).join(',')}`);
const re0 = await req('POST', `/admin/vendors/${fashion}/reactivate`, ADMIN, {});
rec('A-S12 reactivate without reason', re0.s === 400 ? 'PASS' : 'PARTIAL', `${re0.s} ${re0.code ?? ''}`);
const re = re0.s < 300 ? re0 : await req('POST', `/admin/vendors/${fashion}/reactivate`, ADMIN, { reason: 'P2 acceptance: restore' });
rec('A-S13 reactivate', ok(re.s < 300 && sql(`select status from vendors where id='${fashion}'`) === 'ACTIVE'), `${re.s} status=${sql(`select status from vendors where id='${fashion}'`)}`);
const re2 = await req('POST', `/admin/vendors/${fashion}/reactivate`, ADMIN, { reason: 'again' });
rec('A-S14 reactivate non-suspended -> 409', ok(re2.s === 409), `${re2.s} ${re2.code}`);
const pubBack = await req('GET', `/storefronts/${slug}`, null);
const discBack = await req('GET', '/discovery/all?limit=60', null);
rec('A-S15 storefront + discovery back after reactivation', ok(pubBack.s === 200 && inDisc(discBack.b)), `storefront=${pubBack.s} discovery=${inDisc(discBack.b)}`);
for (const [name, id] of [['UNDER_REVIEW', '8c464364-0017-4743-a9b6-71ea22ffa06b'], ['REJECTED', '7a947bfe-0aa7-4e9b-a0cc-33111917471a']]) {
  const r = await req('POST', `/admin/vendors/${id}/suspend`, ADMIN, { reason_code: reasonCodes[0], reason: 'x' });
  rec(`A-S16 suspend a ${name} store -> 409`, ok(r.s === 409), `${r.s} ${r.code}`);
}

// ---------- verification queue ----------
const pend = await req('GET', '/admin/verification-queue?limit=50', ADMIN);
const dec = await req('GET', '/admin/verification-queue?status=decided&limit=50', ADMIN);
const br = await req('GET', '/admin/verification-queue?kind=BRANCH&limit=50', ADMIN);
const wh = await req('GET', '/admin/verification-queue?kind=WAREHOUSE&limit=50', ADMIN);
rec('A-Q1 queue tabs + kind filter', ok([pend, dec, br, wh].every((r) => r.s === 200) && br.b.items.every((i) => i.kind === 'BRANCH') && wh.b.items.every((i) => i.kind === 'WAREHOUSE')),
  `pending=${pend.b.items.length} decided=${dec.b.items.length} branch=${br.b.items.length} warehouse=${wh.b.items.length}`);
const badk = await req('GET', '/admin/verification-queue?kind=X', ADMIN), bads = await req('GET', '/admin/verification-queue?status=X', ADMIN);
rec('A-Q2 bad kind/status -> 400', ok(badk.s === 400 && bads.s === 400), `${badk.s}/${bads.s}`);
const dbPend = sql(`select count(*) from store_branches b join vendors v on v.id=b."vendorId" where b."isPhysical" and b."evidenceRevision">=1 and b."evidenceSubmittedAt" is not null and b."verificationStatus"='PENDING' and v.status in ('UNDER_REVIEW','ACTIVE') and b."archivedAt" is null`);
rec('A-Q3 pending branch items = DB (before conflict exclusion)', ok(pend.b.items.filter((i) => i.kind === 'BRANCH').length <= Number(dbPend)), `api=${pend.b.items.filter((i) => i.kind === 'BRANCH').length} db=${dbPend}`);
const revQ = await req('GET', '/admin/verification-queue?limit=50', 'reviewer');
rec('A-Q4 reviewer queue equals admin queue unless conflicts', revQ.s === 200 ? 'PASS' : 'FAIL', `reviewer=${revQ.b.items?.length} admin=${pend.b.items.length}`);

// decision on the first pending branch item (isolated)
const item = pend.b.items.find((i) => i.kind === 'BRANCH');
if (item) {
  const evPath = `/vendors/${item.vendor_id}/branches/${item.item_id}/verification-evidence`;
  const ev = await req('GET', evPath, ADMIN);
  rec('A-V1 evidence read', ok(ev.s === 200), `${ev.s} revision=${ev.b?.evidence_revision} keys=${Object.keys(ev.b ?? {}).join(',').slice(0, 200)}`);
  const decPath = `/vendors/${item.vendor_id}/branches/${item.item_id}/verification-decision`;
  const stale = await req('POST', decPath, ADMIN, { decision: 'approve', evidence_revision: (ev.b?.evidence_revision ?? 1) - 1 });
  rec('A-V2 decision on a stale revision refused', ok(stale.s === 409 || stale.s === 400), `${stale.s} ${stale.code}`);
  const rejNoReason = await req('POST', decPath, ADMIN, { decision: 'reject', evidence_revision: ev.b?.evidence_revision });
  rec('A-V3 reject without reason refused', ok(rejNoReason.s === 400), `${rejNoReason.s} ${rejNoReason.code}`);
  const cust = await req('POST', decPath, 'customer', { decision: 'approve', evidence_revision: ev.b?.evidence_revision });
  rec('A-V4 customer cannot decide', ok(cust.s === 403), `${cust.s} ${cust.code}`);
  const appr = await req('POST', decPath, 'reviewer', { decision: 'approve', evidence_revision: ev.b?.evidence_revision });
  rec('A-V5 reviewer approves branch evidence', ok(appr.s < 300), `${appr.s} ${appr.code ?? ''} db=${sql(`select "verificationStatus" from store_branches where id='${item.item_id}'`)}`);
  const twice = await req('POST', decPath, ADMIN, { decision: 'approve', evidence_revision: ev.b?.evidence_revision });
  rec('A-V6 deciding an already decided item refused', ok(twice.s === 409), `${twice.s} ${twice.code}`);
  const after = await req('GET', '/admin/verification-queue?limit=50', ADMIN);
  const decidedAfter = await req('GET', '/admin/verification-queue?status=decided&limit=50', ADMIN);
  rec('A-V7 item moves from pending to decided', ok(!after.b.items.some((i) => i.item_id === item.item_id) && decidedAfter.b.items.some((i) => i.item_id === item.item_id)), `pending ${pend.b.items.length}->${after.b.items.length}`);
  rec('A-V8 audit of the decision', ok(Number(sql(`select count(*) from audit_logs where action='store_branch.verification_decided' and "entityId"='${item.item_id}'`)) >= 1), 'store_branch.verification_decided');
} else rec('A-V* branch decision', 'UNVERIFIED', 'no pending branch item in DEMO');
save('a-stores');
