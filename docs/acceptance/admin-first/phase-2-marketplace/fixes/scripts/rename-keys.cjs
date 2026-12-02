const fs = require('fs');
const re = /(["'`])(sd|cat|cp|cpd|nc|cg|br|col|sg|sgd|rv|vp)\./g;
let total = 0;
for (const f of process.argv.slice(2)) {
  const s = fs.readFileSync(f, 'utf8');
  let n = 0; const out = s.replace(re, (m, q, p) => { n++; return `${q}mpa.${p}.`; });
  fs.writeFileSync(f, out); total += n; console.log(String(n).padStart(4), f);
}
console.log('total keys renamed:', total);
