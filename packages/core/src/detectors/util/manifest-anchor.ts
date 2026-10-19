import type { Range } from '../../types.js';
import type { DetectContext } from '../types.js';
import { jsonEntries, type Entry } from './json-deps.js';
import { rangeAt } from './position.js';

export type ManifestKind = 'json-deps' | 'toml-deps' | 'gemfile' | 'requirements';

/** Dependency entries of a sibling package.json; undefined when absent or unparseable. */
export function jsonManifestDeps(ctx: DetectContext, manifestPath: string): Entry[] | undefined {
  const text = ctx.readFile(manifestPath);
  if (text === undefined) return undefined;
  try { return jsonEntries(text, ['dependencies', 'devDependencies']); } catch { return undefined; }
}

/** Range of the version string of `depName` in the manifest, or undefined when it is not declared there. */
export function anchorInManifest(ctx: DetectContext, manifestPath: string, depName: string, kind: ManifestKind): Range | undefined {
  // toml-deps, gemfile and requirements are implemented by Task 18.
  if (kind !== 'json-deps') return undefined;
  const text = ctx.readFile(manifestPath);
  if (text === undefined) return undefined;
  const e = jsonManifestDeps(ctx, manifestPath)?.find((x) => x.name === depName);
  return e ? rangeAt(text, e.start, e.end) : undefined;
}
