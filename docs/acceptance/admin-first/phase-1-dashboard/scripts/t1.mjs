import {login} from './lib.mjs';
for (const p of ['+970560000009','+970560000004','+970560000010','+970560001000']) { const r=await login(p); console.log(p, r.status, JSON.stringify(r.body)); }
