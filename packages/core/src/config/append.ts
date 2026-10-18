import { SCHEMA_URL, type IgnoreRule } from './defaults.js';

export function appendIgnore(existing: string | undefined, rule: Omit<IgnoreRule, 'index' | 'line'>): string {
  const lines = ['[[ignore]]'];
  for (const k of ['product', 'cycle', 'file'] as const) if (rule[k] !== undefined) lines.push(`${k} = ${JSON.stringify(rule[k])}`);
  if (rule.until !== undefined) lines.push(`until = ${rule.until}`);
  if (rule.reason !== undefined) lines.push(`reason = ${JSON.stringify(rule.reason)}`);
  const block = lines.join('\n') + '\n';
  if (existing === undefined || existing === '') return `#:schema ${SCHEMA_URL}\n\n${block}`;
  return existing.replace(/\s*$/, '') + '\n\n' + block;
}
