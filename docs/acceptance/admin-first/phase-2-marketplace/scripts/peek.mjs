import { req, sql } from './h.mjs';
const id = sql(`select r.id from reviews r join review_reports p on p."reviewId"=r.id where p.status='PENDING' limit 1`);
const cp = sql(`select "canonicalProductId" from reviews where id='${id}'`);
const r = await req('GET', `/canonical-products/${cp}/reviews`, null);
console.log('status', r.s, 'keys', Object.keys(r.b), JSON.stringify(r.b).slice(0, 300));
console.log('moderation', sql(`select "moderationStatus", "targetType" from reviews where id='${id}'`));
console.log(sql(`select "moderationStatus", count(*) from reviews group by 1`));
