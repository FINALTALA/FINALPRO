// node apply.cjs <file> <pairs.json>  - exact replacements on LF-normalized text, written back with the file's original line ending.
const fs = require('fs');
const [file, pairsFile] = process.argv.slice(2);
const raw = fs.readFileSync(file, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
const pairs = pairsFile.endsWith('.cjs') ? require(require('path').resolve(pairsFile)) : JSON.parse(fs.readFileSync(pairsFile, 'utf8'));
for (const [a, b] of pairs) {
  if (!s.includes(a)) { console.error('MISSING in ' + file + ': ' + a.slice(0, 90)); process.exit(1); }
  s = s.split(a).join(b);
}
fs.writeFileSync(file, crlf ? s.replace(/\n/g, '\r\n') : s);
const left = s.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l) && /[\u0600-\u06FF]/.test(l));
console.log(`${file.split('/').slice(-3).join('/')}: ${pairs.length} replacements, remaining Arabic lines: ${left.length}`);
left.forEach((l) => console.log('   | ' + l.trim().slice(0, 140)));
