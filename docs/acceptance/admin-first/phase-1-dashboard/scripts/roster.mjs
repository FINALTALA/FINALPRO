import fs from 'node:fs'; import {login} from './lib.mjs';
const r=JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json','utf8')).accounts;
export const as=async(i)=>{const x=await login(r[i].phone,r[i].password); return x.token;};
