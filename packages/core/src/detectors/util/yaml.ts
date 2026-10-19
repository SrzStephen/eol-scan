import YAML from 'yaml';
import type { Range } from '../../types.js';
import { rangeAt } from './position.js';

/** Parses a (possibly multi-document) YAML text. Throws on the first syntax error. */
export function parseYamlDoc(text: string): YAML.Document.Parsed[] {
  const docs = YAML.parseAllDocuments(text, { keepSourceTokens: true });
  const list = Array.isArray(docs) ? docs : [docs];
  for (const d of list) if (d.errors[0]) throw d.errors[0];
  return list;
}

/** Range of a scalar's value; quotes are excluded. */
export function scalarRange(text: string, node: YAML.Scalar): Range {
  const r = node.range;
  if (!r) throw new Error('YAML scalar has no source range');
  const quoted = node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE';
  return quoted ? rangeAt(text, r[0] + 1, r[1] - 1) : rangeAt(text, r[0], r[1]);
}

/** Visits every mapping value and sequence item with its key path. */
export function walkPairs(doc: YAML.Document.Parsed, visit: (keyPath: (string | number)[], value: YAML.Node) => void): void {
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (YAML.isMap(node)) {
      for (const p of node.items) {
        const key = YAML.isScalar(p.key) ? String(p.key.value) : String(p.key);
        const v = p.value;
        if (YAML.isNode(v)) { visit([...path, key], v); walk(v, [...path, key]); }
      }
    } else if (YAML.isSeq(node)) {
      node.items.forEach((v, i) => {
        if (YAML.isNode(v)) { visit([...path, i], v); walk(v, [...path, i]); }
      });
    }
  };
  walk(doc.contents, []);
}
