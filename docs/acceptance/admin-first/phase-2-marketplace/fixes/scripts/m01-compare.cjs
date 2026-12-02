// node m01-compare.cjs <after-dir>  - Arabic must equal the baseline exactly; English must be LTR with no UI Arabic.
const fs = require('fs'); const path = require('path');
const afterDir = process.argv[2];
const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'm01', 'baseline-chrome', 'capture.json'), 'utf8')).result;
const after = JSON.parse(fs.readFileSync(path.join(__dirname, 'm01', afterDir, 'capture.json'), 'utf8'));
const ARABIC = /[؀-ۿ]/;
const out = { arabicIdentical: [], arabicChanged: [], en: [], layout: [] };
// Volatile values (relative times etc.) would differ between runs; none expected on these pages.
for (const key of Object.keys(base)) {
  const a = after.result[key];
  if (!a) { out.arabicChanged.push({ key, problem: 'missing in after capture' }); continue; }
  if (a.text === base[key].text) out.arabicIdentical.push(key);
  else {
    const bl = base[key].text.split('\n'), al = a.text.split('\n');
    const removed = bl.filter((l) => !al.includes(l)).slice(0, 6), added = al.filter((l) => !bl.includes(l)).slice(0, 6);
    out.arabicChanged.push({ key, removed, added });
  }
}
for (const [key, v] of Object.entries(after.result)) {
  const [lang, vp] = key.split('|');
  if (v.sw > v.cw + 1) out.layout.push({ key, sw: v.sw, cw: v.cw });
  if (lang === 'ar' && v.dir !== 'rtl') out.layout.push({ key, dir: v.dir });
  if (lang !== 'en') continue;
  if (v.dir !== 'ltr') out.layout.push({ key, dir: v.dir });
  if (vp !== 'desktop') continue;
  const lines = [...new Set(v.text.split('\n').map((s) => s.trim()).filter((s) => ARABIC.test(s)))];
  out.en.push({ key, arabicLines: lines });
}
console.log(`Arabic views identical to baseline: ${out.arabicIdentical.length}/${Object.keys(base).length}`);
for (const c of out.arabicChanged) console.log('ARABIC CHANGED', JSON.stringify(c));
console.log('Layout problems:', JSON.stringify(out.layout));
for (const e of out.en) console.log(`EN ${e.key}: ${e.arabicLines.length} Arabic lines${e.arabicLines.length ? ' -> ' + JSON.stringify(e.arabicLines.slice(0, 12)) : ''}`);
fs.writeFileSync(path.join(__dirname, 'm01', afterDir, 'compare.json'), JSON.stringify(out, null, 1));
