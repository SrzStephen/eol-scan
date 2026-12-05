import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import picomatch from 'picomatch';
import { glob } from 'tinyglobby';

interface Rule { negate: boolean; dirOnly: boolean; match: (p: string) => boolean }

/** Parses one `.gitignore` into rules; patterns are matched against paths relative to the file's directory. */
function parseRules(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (line === '' || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    line = line.replace(/^\\(?=[#!])/, '');
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.replace(/\/+$/, '');
    if (line === '') continue;
    const anchored = line.includes('/');
    line = line.replace(/^\//, '');
    rules.push({ negate, dirOnly, match: picomatch(anchored ? line : `**/${line}`, { dot: true }) });
  }
  return rules;
}

/**
 * Matcher for the `.gitignore` files under `root` (root and nested), so `respect_gitignore` needs no extra dependency.
 * Supports comments, negation, anchoring, directory-only patterns and `**`; a path under an ignored directory is
 * ignored. `.git/info/exclude` and the global excludes file are not read.
 */
export async function loadGitignore(root: string, exclude: string[]): Promise<(path: string) => boolean> {
  const files = await glob(['**/.gitignore'], { cwd: root, dot: true, ignore: exclude, onlyFiles: true });
  const byDir = new Map<string, Rule[]>();
  for (const f of files.map((x) => x.replace(/\\/g, '/'))) {
    try {
      const rules = parseRules(readFileSync(join(root, f), 'utf8'));
      if (rules.length > 0) byDir.set(f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', rules);
    } catch { /* unreadable .gitignore: ignore it */ }
  }
  if (byDir.size === 0) return () => false;

  const isIgnored = (segs: string[], isDir: boolean): boolean => {
    let ignored = false;
    for (let d = 0; d < segs.length; d++) {
      const rules = byDir.get(segs.slice(0, d).join('/'));
      if (!rules) continue;
      const rel = segs.slice(d).join('/');
      for (const r of rules) if ((!r.dirOnly || isDir) && r.match(rel)) ignored = !r.negate;
    }
    return ignored;
  };
  return (path) => {
    const segs = path.split('/');
    for (let n = 1; n <= segs.length; n++) if (isIgnored(segs.slice(0, n), n < segs.length)) return true;
    return false;
  };
}
