import { statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { glob } from 'tinyglobby';
import { DEFAULT_EXCLUDES, type Config } from '../config/defaults.js';
import type { Detector } from '../detectors/types.js';
import { loadGitignore } from './gitignore.js';
import type { ScanError } from './scan.js';

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/** Globs a detector applies to; config.include extends the yaml-images detector. */
function globsFor(d: Detector, config: Config): string[] {
  return d.id === 'yaml-images' ? [...d.globs, ...config.include] : d.globs;
}

/** Source scanners (spec section 9.2) skip build output, minified files and files over 1 MB. */
export const SOURCE_MAX_BYTES = 1024 * 1024;
const isSourceExcluded = picomatch(['**/build/**', '**/*.min.*'], { dot: true });

export function excludePatterns(config: Config): string[] {
  return [...new Set([...DEFAULT_EXCLUDES, ...config.exclude])];
}

export async function collectFiles(
  root: string, detectors: Detector[], config: Config, files?: string[], errors?: ScanError[],
): Promise<{ path: string; detectors: Detector[] }[]> {
  detectors = detectors.filter((d) => d.scope !== 'ai-source' || config.ai.sourceScan);
  const matchers = detectors.map((d) => ({ d, m: picomatch(globsFor(d, config).map(norm), { dot: true }) }));
  const sourceOk = (path: string): boolean => {
    if (isSourceExcluded(path)) return false;
    try { return statSync(join(root, path)).size <= SOURCE_MAX_BYTES; } catch { return true; } // unreadable: reported by scan
  };
  const assign = (path: string): Detector[] => {
    let ok: boolean | undefined;
    return matchers.filter((x) => x.m(path) && (x.d.scope === undefined || (ok ??= sourceOk(path)))).map((x) => x.d);
  };
  const exclude = excludePatterns(config);

  let paths: string[];
  if (files) {
    const isExcluded = picomatch(exclude.map(norm), { dot: true });
    const rel: string[] = [];
    for (const f of files) {
      const r = norm(relative(root, resolve(root, f)));
      if (r === '..' || r.startsWith('../') || isAbsolute(r)) errors?.push({ file: f, message: 'Path is outside the scan root' });
      else rel.push(r);
    }
    paths = [...new Set(rel)].filter((p) => !isExcluded(p));
  } else {
    const patterns = [...new Set(detectors.flatMap((d) => globsFor(d, config)))];
    paths = patterns.length === 0 ? [] : await glob(patterns, { cwd: root, dot: true, ignore: exclude, onlyFiles: true });
    paths = paths.map(norm);
  }
  if (config.respectGitignore) {
    const ignored = await loadGitignore(root, exclude);
    paths = paths.filter((p) => !ignored(p));
  }
  const out: { path: string; detectors: Detector[] }[] = [];
  for (const p of [...new Set(paths)].sort()) {
    const ds = assign(p);
    if (ds.length > 0) out.push({ path: p, detectors: ds });
  }
  return out;
}
