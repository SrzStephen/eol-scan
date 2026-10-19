import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { allDetectors } from '@eol-scan/core';

// The `yaml` package is not available in this repo, so parse the flat keys of the single
// hook entry by hand. Values are plain scalars or single-quoted strings.
function parseHook(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of text.split('\n')) {
    const m = /^(?:- |  )([a-z_]+):\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const raw = m[2]!;
    let v: unknown = raw;
    if (/^'.*'$/.test(raw)) v = raw.slice(1, -1).replace(/''/g, "'");
    else if (raw === 'true') v = true;
    else if (raw === 'false') v = false;
    out[m[1]!] = v;
  }
  return out;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const hook = parseHook(readFileSync(join(root, '.pre-commit-hooks.yaml'), 'utf8')) as any;

describe('pre-commit hook', () => {
  it('hook definition', () =>
    expect(hook).toMatchObject({ id: 'eol-scan', name: 'End-of-life scan', entry: 'eol-scan', language: 'node', require_serial: true }));
  it.each(allDetectors.flatMap((d) => d.examples.map((e) => [d.id, e] as const)))('%s example %s matches hook files regex', (_id, ex) =>
    expect(new RegExp(hook.files).test(ex)).toBe(true));
  it('does not match unrelated files', () => {
    for (const f of ['src/index.ts', 'README.md', 'image.png']) expect(new RegExp(hook.files).test(f)).toBe(false);
  });
});
