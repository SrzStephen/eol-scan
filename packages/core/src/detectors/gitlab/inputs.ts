import YAML from 'yaml';
import { text } from '../yaml-images.js';

const INPUT = /\$\[\[\s*inputs\.([\w-]+)\s*(?:\|[^\]]*)?\]\]/g;

/** Replaces `$[[ inputs.NAME ]]` (optionally with `| function` pipes) by the input's value; unknown inputs stay as written. */
export function interpolate(s: string, inputs: Map<string, string>): string {
  if (!inputs.size || !s.includes('$[[')) return s;
  return s.replace(INPUT, (m, name: string) => inputs.get(name) ?? m);
}

function scalars(node: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!YAML.isMap(node)) return out;
  for (const p of node.items) {
    const k = text(p.key);
    const v = text(p.value);
    if (k !== undefined && v !== undefined) out.set(k, v);
  }
  return out;
}

/**
 * Splits a file into its `spec:` header document (if any) and the content documents. A header is a first
 * document holding `spec:` followed by at least one more document after `---`.
 */
export function splitHeader(docs: YAML.Document.Parsed[]): { header?: YAML.YAMLMap; body: YAML.Document.Parsed[] } {
  const first = docs[0]?.contents;
  if (docs.length > 1 && YAML.isMap(first) && first.has('spec')) return { header: first, body: docs.slice(1) };
  return { body: docs };
}

/** `default:` values of a header's `spec: inputs:`. */
export function specDefaults(header: YAML.YAMLMap | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const spec = header?.get('spec', true);
  const inputs = YAML.isMap(spec) ? spec.get('inputs', true) : undefined;
  if (!YAML.isMap(inputs)) return out;
  for (const p of inputs.items) {
    const k = text(p.key);
    const d = YAML.isMap(p.value) ? text(p.value.get('default', true)) : undefined;
    if (k !== undefined && d !== undefined) out.set(k, d);
  }
  return out;
}

/** Input values passed on an `include:` item: `inputs:`, `with:`, or `with: inputs:`. */
export function includeInputs(item: YAML.YAMLMap): Map<string, string> {
  const withNode = item.get('with', true);
  const nested = YAML.isMap(withNode) ? withNode.get('inputs', true) : undefined;
  return new Map([...scalars(withNode), ...scalars(nested), ...scalars(item.get('inputs', true))]);
}
