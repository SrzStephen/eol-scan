// Snapshot generator for crates/eol-core/tests/yaml.rs (`ts_parity_snapshot`).
// Dumps every scalar exactly as the TS util (packages/core/src/detectors/util/yaml.ts) reports it:
// style, decoded source, typeof value, tag and the `scalarRange` (quotes excluded, UTF-16 columns).
// Each file is dumped as-is and as a CRLF copy (`<path>#crlf`). Run via regen.sh.
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { parseYamlDoc, scalarRange } from '../../../../../packages/core/src/detectors/util/yaml.js';

function dump(text: string): unknown {
  try {
    const scalars: unknown[] = [];
    for (const doc of parseYamlDoc(text)) {
      YAML.visit(doc, {
        Scalar(_k, node) {
          const r = scalarRange(text, node);
          scalars.push({
            style: node.type,
            source: node.source ?? null,
            type: node.value === null ? 'null' : typeof node.value,
            tag: node.tag ?? null,
            s: [r.start.line, r.start.character],
            e: [r.end.line, r.end.character],
          });
        },
      });
    }
    return { scalars };
  } catch {
    return { error: true };
  }
}

const out: Record<string, unknown> = {};
for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, 'utf8');
  out[file] = dump(text);
  out[`${file}#crlf`] = dump(text.replace(/\r?\n/g, '\r\n'));
}
process.stdout.write(JSON.stringify(out, null, 1) + '\n');
