import fs from 'node:fs';
export const API='http://127.0.0.1:3212/api/v1';
const pw=JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/acceptance-accounts.private.json','utf8')).password;
export async function login(phone,password=pw){const r=await fetch(API+'/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({phone,password})});const j=await r.json().catch(()=>null);return {status:r.status,token:j?.session_token,body:j?.session_token?'<token>':j};}
export async function get(path,token,raw=false){const h=token?{authorization:'Bearer '+token}:{};const r=await fetch(API+path,{headers:h});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t};return {status:r.status,ct:r.headers.get('content-type'),body:j};}
