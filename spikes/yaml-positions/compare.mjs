// THROWAWAY SPIKE (Task 2): diff TS vs Rust scalar ranges. Usage: node compare.mjs ts.json rust.json
import { readFileSync } from 'node:fs';

const [ts, rs] = process.argv.slice(2).map(p => JSON.parse(readFileSync(p, 'utf8')));
const eq = (a, b) => a[0] === b[0] && a[1] === b[1];
const t = { files: 0, scalars: 0, start: 0, end: 0, both: 0, rawMarkStart: 0, implicitEmpty: 0, implicitEmptyOk: 0 };
const bad = [];
for (const file of Object.keys(ts)) {
  t.files++;
  const a = ts[file], b = rs[file];
  const name = file.replace(/^.*\/(spikes|fixtures)\//, '$1/');
  if (a.error || b.error) {
    if (a.error && b.error) console.log(`both reject  ${name}\n  ts:   ${a.error}\n  rust: ${b.error}`);
    else bad.push(`${name}: only one side errored: ts=${a.error} rust=${b.error}`);
    continue;
  }
  if (a.scalars.length !== b.scalars.length) bad.push(`${name}: scalar count ts=${a.scalars.length} rust=${b.scalars.length}`);
  const n = Math.min(a.scalars.length, b.scalars.length);
  for (let i = 0; i < n; i++) {
    const x = a.scalars[i], y = b.scalars[i];
    t.scalars++;
    if (x.style !== y.style) bad.push(`${name}#${i}: style ts=${x.style} rust=${y.style}`);
    const quoted = x.style.startsWith('QUOTE');
    // raw marker as yaml-rust2 gives it (char column; quoted markers sit on the quote)
    if (eq([y.mark[0], y.mark[1] + (quoted ? 1 : 0)], x.s)) t.rawMarkStart++;
    else if (process.env.SHOW_RAW) console.log(`raw-mark differs ${name}#${i} ${x.style} ${JSON.stringify(x.value)} ts.s=${JSON.stringify(x.s)} mark=${JSON.stringify(y.mark)}`);
    const empty = x.value === null && eq(x.s, x.e);
    if (empty) t.implicitEmpty++;
    const sOk = eq(x.s, y.s), eOk = eq(x.e, y.e);
    if (sOk) t.start++;
    if (eOk) t.end++;
    if (sOk && eOk) { t.both++; if (empty) t.implicitEmptyOk++; continue; }
    // Implicit empty (null) scalars: yaml-rust2 marks the next token; detectors never use them.
    if (empty) { console.log(`expected (implicit empty) ${name}#${i} ts=${JSON.stringify(x.s)} rust=${JSON.stringify(y.s)}`); continue; }
    bad.push(`${name}#${i}:${x.style} ${JSON.stringify(x.value)} ts=${JSON.stringify([x.s, x.e])} rust=${JSON.stringify([y.s, y.e])} mark=${JSON.stringify(y.mark)}`);
  }
}
console.log(JSON.stringify(t));
for (const m of bad) console.log('MISMATCH ' + m);
process.exitCode = bad.length ? 1 : 0;
