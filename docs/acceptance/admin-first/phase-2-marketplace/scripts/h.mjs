// Phase 2 API harness - ISOLATED clone only (API :3222 -> via_marketplace_test_20261127).
import fs from 'node:fs'; import { randomUUID } from 'node:crypto';
export const API = process.env.P2_API || 'http://127.0.0.1:3222/api/v1';
if (!/:3222\//.test(API)) throw new Error('Refusing: harness writes only to the isolated API :3222');
const roster = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/demo-scenarios.json', 'utf8')).accounts;
const extra = JSON.parse(fs.readFileSync('C:/fpwt/via-acceptance-demo/docs/acceptance-accounts.private.json', 'utf8'));
export const ACC = { owner: 0, employee: 1, customer: 2, admin: 3, reviewer: 4, admin2: 6 };
const TOK=new URL('./.tokens.json', import.meta.url); const tokens = fs.existsSync(TOK) ? JSON.parse(fs.readFileSync(TOK,'utf8')) : {};
export async function tok(who) {
  if (tokens[who]) { const c = await fetch(API + '/me/workspaces', { headers: { authorization: 'Bearer ' + tokens[who] } }); if (c.status === 200) return tokens[who]; }
  let phone, password;
  if (typeof who === 'string' && who.startsWith('+')) { phone = who; password = extra.password; }
  else { const a = roster[ACC[who]]; phone = a.phone; password = a.password; }
  let r; for (let i = 0; i < 8; i++) { r = await fetch(API + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone, password }) }); if (r.status !== 429) break; await new Promise((z) => setTimeout(z, 15000)); }
  const j = await r.json(); if (!j.session_token) throw new Error('login failed ' + who + ' ' + JSON.stringify(j));
  tokens[who] = j.session_token; fs.writeFileSync(TOK, JSON.stringify(tokens)); return tokens[who];
}
export async function req(method, path, who, body, opts = {}) {
  const h = { 'content-type': 'application/json' };
  if (who) h.authorization = 'Bearer ' + (who.length > 40 ? who : await tok(who));
  if (method !== 'GET' && opts.idem !== false) h['Idempotency-Key'] = opts.idemKey || 'p2-' + randomUUID();
  const r = await fetch(API + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, b: j, code: j?.error?.code };
}
export const R = [];
export function rec(id, verdict, evidence, sev = '') { R.push({ id, verdict, sev, evidence }); console.log(`[${verdict}]${sev ? '[' + sev + ']' : ''} ${id} :: ${typeof evidence === 'string' ? evidence : JSON.stringify(evidence)}`.slice(0, 600)); }
export const ok = (c) => (c ? 'PASS' : 'FAIL');
export function save(name) { fs.writeFileSync(new URL('./out/' + name + '.json', import.meta.url), JSON.stringify(R, null, 1)); }
import { execFileSync } from 'node:child_process';
export function sql(q) { return execFileSync('docker', ['exec', 'via-analytics-test-postgres', 'psql', '-U', 'via_test', '-d', 'via_marketplace_test_20261127', '-At', '-F', '|', '-c', q], { encoding: 'utf8' }).trim(); }
