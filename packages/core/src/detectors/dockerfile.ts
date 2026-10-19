import type { Detector, Finding } from './types.js';
import { imageFindings } from './image-ref.js';
import { rangeAt } from './util/position.js';

interface Logical { text: string; offsets: number[] }

/** Joins backslash continuations and drops comment lines, remembering each character's original offset. */
function logicalLines(text: string): Logical[] {
  const out: Logical[] = [];
  let cur: Logical = { text: '', offsets: [] };
  let pos = 0;
  for (const raw of text.split('\n')) {
    const start = pos;
    pos += raw.length + 1;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (/^\s*#/.test(line)) continue;
    const cont = /\\\s*$/.test(line);
    const body = cont ? line.replace(/\\\s*$/, '') : line;
    for (let i = 0; i < body.length; i++) { cur.text += body[i]; cur.offsets.push(start + i); }
    if (cont) { cur.text += ' '; cur.offsets.push(start + body.length); continue; }
    if (cur.text.trim()) out.push(cur);
    cur = { text: '', offsets: [] };
  }
  if (cur.text.trim()) out.push(cur);
  return out;
}

const unquote = (s: string): string => s.replace(/^(["'])(.*)\1$/, '$2');

function substitute(ref: string, args: Map<string, string>): string {
  return ref.replace(/\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g, (m, braced: string | undefined, dflt: string | undefined, bare: string | undefined) => {
    const v = args.get(braced ?? bare ?? '');
    return v ?? dflt ?? m;
  });
}

const dockerfile: Detector = {
  id: 'dockerfile',
  globs: ['**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/Containerfile', '**/Containerfile.*'],
  examples: ['Dockerfile', 'Dockerfile.prod', 'api.Dockerfile', 'Containerfile', 'Containerfile.dev'],
  detect(file) {
    const args = new Map<string, string>();
    const stages = new Set<string>();
    const out: Finding[] = [];
    const base = file.path.slice(file.path.lastIndexOf('/') + 1);
    for (const l of logicalLines(file.text)) {
      const arg = /^\s*ARG\s+(\w+)(?:=(.*))?$/i.exec(l.text);
      if (arg) {
        if (arg[2] !== undefined) args.set(arg[1]!, unquote(arg[2].trim()));
        continue;
      }
      if (!/^\s*FROM\s/i.test(l.text)) continue;
      const toks = [...l.text.matchAll(/\S+/g)].map((m) => ({ t: m[0], s: m.index }));
      const rest = toks.slice(1).filter((x) => !x.t.startsWith('--'));
      const ref = rest[0];
      if (!ref) continue;
      const isStage = stages.has(ref.t.toLowerCase());
      if (rest[1]?.t.toLowerCase() === 'as' && rest[2]) stages.add(rest[2].t.toLowerCase());
      if (isStage) continue;
      const resolved = substitute(ref.t, args);
      const range = rangeAt(file.text, l.offsets[ref.s]!, l.offsets[ref.s + ref.t.length - 1]! + 1);
      const prefix = `${base} FROM`;
      const found = imageFindings(resolved, { file: file.path, range }, prefix, 'dockerfile');
      if (found.length) { out.push(...found); continue; }
      if (resolved === 'scratch' || !resolved.includes('$')) continue;
      // Unresolved variable: keep the image name when it is literal, with no version.
      const image = resolved.split(/[:@]/)[0]!;
      if (image && !image.includes('$')) {
        out.push({ detector: 'dockerfile', ecosystem: 'docker', name: image, rawVersion: resolved.slice(image.length + 1), source: 'image', file: file.path, range, context: `${prefix} ${resolved}` });
      }
    }
    return out;
  },
};

export const dockerfileDetectors: Detector[] = [dockerfile];
