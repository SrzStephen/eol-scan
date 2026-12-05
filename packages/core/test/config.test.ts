import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { parseConfig, loadConfig, findConfigFile } from '../src/config/load.js';

function tmpDirWithGit(): string {
  const d = mkdtempSync(join(tmpdir(), 'eolrc-'));
  mkdirSync(join(d, '.git'));
  return d;
}

describe('config', () => {
  it('defaults when no file', () => expect(loadConfig(tmpDirWithGit()).config).toEqual(DEFAULT_CONFIG));
  it('DEFAULT_CONFIG values', () => {
    expect(DEFAULT_CONFIG.cacheTtlHours).toBe(48);
    expect(DEFAULT_CONFIG.tiers).toEqual({ red: { enabled: true, severity: 'error' }, yellow: { enabled: true, severity: 'warning', days: 30 }, orange: { enabled: true, severity: 'information' }, eoss: { enabled: true, severity: 'warning', days: 90 } });
    expect(DEFAULT_CONFIG.apiBaseUrl).toBe('https://endoflife.date/api/v1');
  });
  it('parses snake_case TOML and merges over defaults', () => {
    const { config } = parseConfig('cache_ttl_hours = 12\n[tiers.yellow]\ndays = 60\n', '/r/.eolrc.toml');
    expect(config.cacheTtlHours).toBe(12);
    expect(config.tiers.yellow).toEqual({ enabled: true, severity: 'warning', days: 60 });
  });
  it('converts TOML dates to ISO strings and records ignore lines', () => {
    const text = '\n[[ignore]]\nproduct = "python"\ncycle = "3.9"\nuntil = 2027-01-31\nreason = "OPS-123"\n\n[[ignore]]\nfile = "legacy/**"\n';
    const { config, warnings } = parseConfig(text, '/r/.eolrc.toml');
    expect(config.ignore[0]).toMatchObject({ product: 'python', cycle: '3.9', until: '2027-01-31', reason: 'OPS-123', index: 0, line: 1 });
    expect(config.ignore[1]).toMatchObject({ file: 'legacy/**', index: 1, line: 7 });
    expect(warnings).toEqual([{ line: 7, message: 'Ignore entry has no `until` or `reason`; add them so the suppression is reviewed.' }]);
  });
  it('warns on an ignore entry missing only `until` (permanent) or only `reason`', () => {
    const text = '[[ignore]]\nproduct = "python"\nreason = "pinned by vendor"\n\n[[ignore]]\nproduct = "nodejs"\nuntil = 2027-01-31\n\n[[ignore]]\nproduct = "go"\nuntil = 2027-01-31\nreason = "OPS-1"\n';
    const { warnings } = parseConfig(text, '/r/.eolrc.toml');
    expect(warnings.map((w) => w.line)).toEqual([0, 4]);
  });
  it('TOML syntax error carries position', () => {
    expect(() => parseConfig('cache_ttl_hours = \n', '/r/.eolrc.toml')).toThrow(expect.objectContaining({ name: 'ConfigError', line: 0 }));
  });
  it('schema error names the key', () => {
    expect(() => parseConfig('[tiers.red]\nseverity = "fatal"\n', '/r/.eolrc.toml')).toThrow(/tiers\.red\.severity/);
  });
  it('finds config walking up to git root', () => {
    const outer = mkdtempSync(join(tmpdir(), 'eolrc-outer-'));
    writeFileSync(join(outer, '.eolrc.toml'), '');
    const root = join(outer, 'root');
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    expect(findConfigFile(join(root, 'a', 'b'))).toBeUndefined();
    writeFileSync(join(root, '.eolrc.toml'), '');
    expect(findConfigFile(join(root, 'a', 'b'))).toBe(join(root, '.eolrc.toml'));
  });
  it('loadConfig reads an explicit path', () => {
    const d = tmpDirWithGit();
    const p = join(d, 'custom.toml');
    writeFileSync(p, 'cache_ttl_hours = 5\n');
    const r = loadConfig(d, { path: p });
    expect(r.config.cacheTtlHours).toBe(5);
    expect(r.path).toBe(p);
  });
});

describe('[ai]', () => {
  it('source_scan defaults to true', () => expect(DEFAULT_CONFIG.ai).toEqual({ sourceScan: true }));
  it('parses [ai] source_scan = false', () => {
    expect(parseConfig('[ai]\nsource_scan = false\n', '/r/.eolrc.toml').config.ai).toEqual({ sourceScan: false });
    expect(parseConfig('', '/r/.eolrc.toml').config.ai).toEqual({ sourceScan: true });
  });
  it('rejects unknown [ai] keys and non-boolean source_scan', () => {
    expect(() => parseConfig('[ai]\nmodels = 1\n', '/r/.eolrc.toml')).toThrow(/ai\.models/);
    expect(() => parseConfig('[ai]\nsource_scan = "no"\n', '/r/.eolrc.toml')).toThrow(/ai\.source_scan/);
  });
});

describe('tiers.eoss', () => {
  it('parses [tiers.eoss] over defaults', () => {
    const { config } = parseConfig('[tiers.eoss]\nseverity = "error"\ndays = 120\n', '/r/.eolrc.toml');
    expect(config.tiers.eoss).toEqual({ enabled: true, severity: 'error', days: 120 });
  });
  it('rejects unknown eoss keys', () => {
    expect(() => parseConfig('[tiers.eoss]\nweeks = 3\n', '/r/.eolrc.toml')).toThrow(/tiers\.eoss/);
  });
});

describe('respect_gitignore', () => {
  it('defaults to false', () => expect(DEFAULT_CONFIG.respectGitignore).toBe(false));
  it('parses true and rejects non-boolean', () => {
    expect(parseConfig('respect_gitignore = true\n', '/r/.eolrc.toml').config.respectGitignore).toBe(true);
    expect(parseConfig('', '/r/.eolrc.toml').config.respectGitignore).toBe(false);
    expect(() => parseConfig('respect_gitignore = "yes"\n', '/r/.eolrc.toml')).toThrow(/respect_gitignore/);
  });
});
