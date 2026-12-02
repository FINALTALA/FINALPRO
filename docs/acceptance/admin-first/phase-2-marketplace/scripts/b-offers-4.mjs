import { req, rec, ok, save, sql } from './h.mjs';
const A = 'admin'; const brand = sql('select id from brands order by name limit 1'); const cat = sql('select id from categories where "isRestricted"=false order by id limit 1');
const st = (id) => sql(`select status from canonical_products where id='${id}'`);
const mk = async (n, sizes) => { const p = await req('POST', '/canonical-products', A, { brand_id: brand, category_id: cat, model_name: n + ' ' + Date.now(), confirm_despite_duplicate_warning: true }); for (const s of sizes) await req('POST', `/canonical-products/${p.b.id}/variants`, A, { structural_attributes: { size: s } }); return p.b.id; };
const win = await mk('P2 Winner', ['S', 'M']); const lose = await mk('P2 Loser', ['M']);
const mg = await req('POST', `/canonical-products/${lose}/merge`, A, { into_canonical_product_id: win });
rec('B-P13 merge with matching variants', ok(mg.s < 300 && st(lose) === 'MERGED' && sql(`select "mergedIntoId" from canonical_products where id='${lose}'`) === win), `${mg.s} ${mg.code ?? ''} loser=${st(lose)}`);
const mg2 = await req('POST', `/canonical-products/${lose}/merge`, A, { into_canonical_product_id: win });
rec('B-P14 merging an already MERGED product refused', ok(mg2.s >= 400 && mg2.s < 500), `${mg2.s} ${mg2.code}`);
const into = await req('POST', `/canonical-products/${win}/merge`, A, { into_canonical_product_id: lose });
rec('B-P14c merging into a MERGED product refused', ok(into.s >= 400 && into.s < 500), `${into.s} ${into.code}`);
const repub = await req('POST', `/canonical-products/${lose}/status-transition`, A, { to_status: 'PUBLISHED' });
rec('B-P14b MERGED is terminal', ok(repub.s === 422), `${repub.s}`);
// duplicate structural variants on the winner, then merge a loser with that size
const dupWin = await mk('P2 DupWinner', ['L', 'L']); const lose2 = await mk('P2 Loser2', ['L']);
const n = sql(`select count(*) from canonical_product_variants where "canonicalProductId"='${dupWin}'`);
const mg3 = await req('POST', `/canonical-products/${lose2}/merge`, A, { into_canonical_product_id: dupWin });
rec('B-P11 duplicate variants (same attributes) are accepted', n === '2' ? 'FAIL' : 'PASS', `winner variants with size L = ${n}; later merge -> ${mg3.s} ${mg3.code ?? ''}`, n === '2' ? 'MINOR' : '');
save('b-offers-4');
