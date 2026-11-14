// THROWAWAY SPIKE (Task 2): dump every scalar's range as the TS util reports it.
// Bundled with esbuild by run.sh; uses the real packages/core yaml + position utils.
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { parseYamlDoc, scalarRange } from '../../packages/core/src/detectors/util/yaml.js';

const out: Record<string, unknown> = {};
for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, 'utf8');
  try {
    const scalars: unknown[] = [];
    for (const doc of parseYamlDoc(text)) {
      YAML.visit(doc, {
        Scalar(_k, node) {
          const r = scalarRange(text, node);
          scalars.push({ style: node.type, value: node.value === null ? null : String(node.value), s: [r.start.line, r.start.character], e: [r.end.line, r.end.character], raw: node.range });
        },
      });
    }
    out[file] = { scalars };
  } catch (e) {
    out[file] = { error: String((e as Error).message ?? e).split('\n')[0] };
  }
}
process.stdout.write(JSON.stringify(out, null, 1));
