import { isAbsolute, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { glob } from 'tinyglobby';
import { DEFAULT_EXCLUDES, type Config } from '../config/defaults.js';
import type { Detector } from '../detectors/types.js';
import type { ScanError } from './scan.js';

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/** Globs a detector applies to; config.include extends the yaml-images detector. */
function globsFor(d: Detector, config: Config): string[] {
  return d.id === 'yaml-images' ? [...d.globs, ...config.include] : d.globs;
}

export function excludePatterns(config: Config): string[] {
  return [...new Set([...DEFAULT_EXCLUDES, ...config.exclude])];
}

export async function collectFiles(
  root: string, detectors: Detector[], config: Config, files?: string[], errors?: ScanError[],
): Promise<{ path: string; detectors: Detector[] }[]> {
  const matchers = detectors.map((d) => ({ d, m: picomatch(globsFor(d, config).map(norm), { dot: true }) }));
  const assign = (path: string): Detector[] => matchers.filter((x) => x.m(path)).map((x) => x.d);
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
  const out: { path: string; detectors: Detector[] }[] = [];
  for (const p of [...new Set(paths)].sort()) {
    const ds = assign(p);
    if (ds.length > 0) out.push({ path: p, detectors: ds });
  }
  return out;
}
