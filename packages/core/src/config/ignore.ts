import picomatch from 'picomatch';
import type { IgnoreRule } from './defaults.js';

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
    if (r.file !== undefined && !picomatch(r.file.replace(/\\/g, '/'), { dot: true })(file)) return false;
    return true;
  });
}
