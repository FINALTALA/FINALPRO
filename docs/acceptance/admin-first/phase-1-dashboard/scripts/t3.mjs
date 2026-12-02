import fs from 'node:fs'; import {get} from './lib.mjs'; import {as} from './roster.mjs';
const admin=await as(3), admin2=await as(6), rev=await as(4), cust=await as(2), owner=await as(0);
console.log('tokens', !!admin,!!admin2,!!rev,!!cust,!!owner);
const D='/admin/analytics/dashboard', A='/admin/approval-center/summary';
for (const [n,t] of [['anon',null],['bad','x'.repeat(20)],['customer',cust],['owner',owner],['reviewer',rev],['admin',admin],['admin2',admin2]]) {
  const d=await get(D,t), a=await get(A,t);
  console.log(n.padEnd(9),'dashboard',d.status, d.status!==200?JSON.stringify(d.body?.error?.code):'', '| approvals',a.status, a.status!==200?JSON.stringify(a.body?.error?.code):'');
}
const d=(await get(D,admin)).body; fs.writeFileSync('dash.json',JSON.stringify(d,null,1));
const a=(await get(A,admin)).body; fs.writeFileSync('appr.json',JSON.stringify(a,null,1));
const ar=(await get(A,rev)).body; fs.writeFileSync('appr-rev.json',JSON.stringify(ar,null,1));
