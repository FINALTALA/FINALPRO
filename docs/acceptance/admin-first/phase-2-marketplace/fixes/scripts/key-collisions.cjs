// Translation key collisions between the new M-01 modules and every other module (shared global dictionary).
const fs = require('fs'); const path = require('path');
const ROOT = 'C:/fpwt/FINALPRO-v1-local/apps/web/src';
const mine = ['lib/adminMarketplaceText.ts', 'lib/adminStoreDetailText.ts', 'lib/adminCatalogText.ts', 'lib/adminCollectionsText.ts', 'lib/adminSizeGuidesText.ts', 'lib/adminReviewsPerformanceText.ts'];
const keyRe = /^\s*"([^"]+)":\s/gm;
const keysOf = (f) => new Set([...fs.readFileSync(f, 'utf8').matchAll(keyRe)].map((m) => m[1]));
const myKeys = new Map();
for (const f of mine) for (const k of keysOf(path.join(ROOT, f))) myKeys.set(k, f);
const all = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(e.name)) {
      const rel = path.relative(ROOT, p).split(path.sep).join('/');
      if (!mine.includes(rel)) all.push([rel, p]);
    }
  }
})(ROOT);
const myPrefixes = [...new Set([...myKeys.keys()].map((k) => k.split('.')[0]))];
let clashCount = 0; const prefixUse = {};
for (const [rel, p] of all) {
  const s = fs.readFileSync(p, 'utf8');
  if (!s.includes('registerTranslations')) continue;
  const ks = keysOf(p);
  const clash = [...ks].filter((k) => myKeys.has(k));
  if (clash.length) { clashCount += clash.length; console.log('CLASH', rel, clash.length, clash.slice(0, 15).join(' ')); }
  for (const k of ks) { const pre = k.split('.')[0]; if (myPrefixes.includes(pre)) (prefixUse[pre] ??= new Set()).add(rel); }
}
console.log('my prefixes:', myPrefixes.join(' '));
for (const [pre, files] of Object.entries(prefixUse)) console.log(`prefix "${pre}" also used by: ${[...files].join(', ')}`);
console.log('total clashing keys:', clashCount);
