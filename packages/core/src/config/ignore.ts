import picomatch from 'picomatch';
import type { IgnoreRule } from './defaults.js';

const matchers = new Map<string, (path: string) => boolean>();
function fileMatcher(pattern: string): (path: string) => boolean {
  let m = matchers.get(pattern);
  if (!m) {
    m = picomatch(pattern.replace(/\\/g, '/'), { dot: true });
    matchers.set(pattern, m);
  }
  return m;
}

export function matchIgnore(
  item: { product?: string; cycle?: string; file: string },
  rules: IgnoreRule[],
  today: string,
): IgnoreRule | undefined {
  const file = item.file.replace(/\\/g, '/');
  return rules.find((r) => {
    if (r.until && today > r.until) return false;
    if (r.product !== undefined && r.product !== item.product) return false;
    if (r.cycle !== undefined && r.cycle !== item.cycle) return false;
    if (r.file !== undefined && !fileMatcher(r.file)(file)) return false;
    return true;
  });
}
