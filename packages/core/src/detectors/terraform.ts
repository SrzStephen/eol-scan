import type { Detector, Finding } from './types.js';
import { rangeAt } from './util/position.js';
import { lowerBound } from '../ranges.js';

const ATTR = /^(\s*)([A-Za-z_][\w-]*)\s*=\s*"([^"\n]*)"/;

interface Attr { value: string; start: number; end: number }

/** Counts brace depth change of a line, ignoring braces in strings and trailing comments. */
function depthDelta(line: string): number {
  let d = 0;
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '#' || (c === '/' && line[i + 1] === '/')) break;
    else if (c === '{') d++;
    else if (c === '}') d--;
  }
  return d;
}

export const terraformDetectors: Detector[] = [{
  id: 'terraform', globs: ['**/*.tf'], examples: ['main.tf', 'infra/network.tf'],
  detect(file) {
    const out: Finding[] = [];
    const push = (product: string, a: Attr, source: 'range' | 'iac', what: string, version: string | undefined): void => {
      const f: Finding = {
        detector: 'terraform', ecosystem: 'runtime', name: product, product, rawVersion: a.value, source,
        file: file.path, range: rangeAt(file.text, a.start, a.end), context: `${file.path} ${what} ${a.value}`,
      };
      if (version !== undefined) f.version = version;
      out.push(f);
    };
    let depth = 0;
    let block: { kind: string; type: string; attrs: Map<string, Attr> } | undefined;
    let offset = 0;
    for (const line of file.text.split('\n')) {
      const base = offset;
      offset += line.length + 1;
      if (depth === 0) {
        const m = /^\s*(?:(terraform)|resource\s+"([^"]+)"\s+"[^"]*")\s*\{/.exec(line);
        if (m) block = { kind: m[1] ? 'terraform' : 'resource', type: m[2] ?? '', attrs: new Map() };
      } else if (depth === 1 && block) {
        const m = ATTR.exec(line);
        if (m && !m[3]!.includes('${') && !m[3]!.includes('%{')) {
          const start = base + m[0].length - m[3]!.length - 1;
          block.attrs.set(m[2]!, { value: m[3]!, start, end: start + m[3]!.length });
        }
      }
      depth += depthDelta(line);
      if (depth <= 0) {
        depth = 0;
        if (block) { flush(block); block = undefined; }
      }
    }
    function flush(b: { kind: string; type: string; attrs: Map<string, Attr> }): void {
      const a = b.attrs;
      if (b.kind === 'terraform') {
        const rv = a.get('required_version');
        if (rv) push('terraform', rv, 'range', 'required_version', lowerBound(rv.value, 'ruby'));
      } else if (b.type === 'aws_lambda_function') {
        const rt = a.get('runtime');
        if (rt) push('aws-lambda', rt, 'iac', 'runtime', rt.value);
      } else if (b.type === 'aws_db_instance' || b.type === 'aws_rds_cluster') {
        const engine = a.get('engine')?.value;
        const ev = a.get('engine_version');
        const product = engine === 'postgres' ? 'amazon-rds-postgresql' : engine === 'mysql' ? 'amazon-rds-mysql' : undefined;
        if (product && ev && /^\d/.test(ev.value)) {
          // MySQL cycles are major.minor; PostgreSQL versions are kept as written.
          const version = product === 'amazon-rds-mysql' ? ev.value.split('.').slice(0, 2).join('.') : ev.value;
          push(product, ev, 'iac', `${b.type} engine_version`, version);
        }
      } else if (b.type === 'aws_eks_cluster') {
        const v = a.get('version');
        if (v && /^\d/.test(v.value)) push('amazon-eks', v, 'iac', 'version', v.value);
      }
    }
    out.sort((x, y) => x.range.start.line - y.range.start.line);
    return out;
  },
}];
