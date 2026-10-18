import { describe, it, expect } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { matchIgnore } from '../src/config/ignore.js';
import { appendIgnore } from '../src/config/append.js';

const rules = parseConfig('[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\n[[ignore]]\nfile = "legacy/**"\n', 'x').config.ignore;

describe('ignore', () => {
  it('matches product+cycle before expiry', () => expect(matchIgnore({ product: 'python', cycle: '3.9', file: 'Dockerfile' }, rules, '2026-10-19')?.index).toBe(0));
  it('expired until no longer matches', () => expect(matchIgnore({ product: 'python', cycle: '3.9', file: 'Dockerfile' }, rules, '2027-02-01')).toBeUndefined());
  it('until is inclusive on the last day', () => expect(matchIgnore({ product: 'python', cycle: '3.9', file: 'Dockerfile' }, rules, '2027-01-31')?.index).toBe(0));
  it('all given selectors must match', () => expect(matchIgnore({ product: 'python', cycle: '3.8', file: 'Dockerfile' }, rules, '2026-10-19')).toBeUndefined());
  it('matchIgnore normalises separators', () => expect(matchIgnore({ file: 'legacy\\svc\\Dockerfile' }, rules, '2026-10-19')?.index).toBe(1));
  it('appendIgnore creates file with schema header', () => {
    expect(appendIgnore(undefined, { product: 'python', cycle: '3.9', until: '2027-01-31', reason: 'OPS-1' })).toBe(
      '#:schema https://unpkg.com/eol-scan/schema/eolrc.schema.json\n\n[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\nreason = "OPS-1"\n');
  });
  it('appendIgnore preserves existing text and comments', () => {
    const out = appendIgnore('# team config\ncache_ttl_hours = 24', { product: 'nodejs' });
    expect(out).toBe('# team config\ncache_ttl_hours = 24\n\n[[ignore]]\nproduct = "nodejs"\n');
    expect(() => parseConfig(out, 'x')).not.toThrow();
  });
});
