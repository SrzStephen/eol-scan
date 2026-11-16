import { describe, expect, it } from 'vitest';
import { DiagnosticSeverity } from 'vscode-languageserver/node';
import { ConfigError, DEFAULT_SEVERITIES } from '@eol-scan/core';
import { configDiagnostics, toDiagnostics } from '../../src/lsp/diagnostics.js';
import { sampleResult } from '../helpers.js';

// sampleResult order: red .nvmrc, orange .python-version, yellow docker-compose.yml, ignored legacy/.nvmrc, unknown tools.txt
const [redItem, orangeItem, yellowItem, ignoredItem, unknownItem] = sampleResult.items as [
  (typeof sampleResult.items)[number], (typeof sampleResult.items)[number], (typeof sampleResult.items)[number],
  (typeof sampleResult.items)[number], (typeof sampleResult.items)[number],
];
const all = [redItem, yellowItem, orangeItem, ignoredItem, unknownItem];
const link = 'https://endoflife.date/nodejs';
const red = { ...redItem, link };

describe('toDiagnostics', () => {
  it('maps tiers to severity, code, href, data', () => {
    const map = toDiagnostics([red, yellowItem, orangeItem, ignoredItem, unknownItem], 'file:///r', DEFAULT_SEVERITIES, 'off');
    const d = map.get('file:///r/.nvmrc')!;
    expect(d[0]).toEqual({
      range: red.anchorRange, severity: DiagnosticSeverity.Error, code: 'EOL001', codeDescription: { href: link }, source: 'eol-scan', message: red.message,
      data: { itemId: red.id, folderUri: 'file:///r', product: 'nodejs', cycle: '16', tier: 'red', link, file: '.nvmrc' },
    });
    expect(map.get('file:///r/docker-compose.yml')![0]).toMatchObject({ severity: DiagnosticSeverity.Warning, code: 'EOL003' });
    expect(map.get('file:///r/.python-version')![0]).toMatchObject({ severity: DiagnosticSeverity.Information, code: 'EOL002' });
    expect(map.has('file:///r/legacy/.nvmrc')).toBe(false);
    expect(map.has('file:///r/tools.txt')).toBe(false);
  });

  it('unknown items become Hint EOL000 when unrecognised = hint', () => {
    const map = toDiagnostics(all, 'file:///r', DEFAULT_SEVERITIES, 'hint');
    const d = map.get('file:///r/tools.txt')!;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: DiagnosticSeverity.Hint, code: 'EOL000', message: unknownItem.message, source: 'eol-scan' });
    expect(d[0]!.data).toMatchObject({ tier: 'unknown', file: 'tools.txt' });
  });

  it('severity overrides apply', () => {
    const map = toDiagnostics(all, 'file:///r', { red: 'hint', yellow: 'error', orange: 'warning', eoss: 'information' }, 'off');
    expect(map.get('file:///r/.nvmrc')![0]!.severity).toBe(DiagnosticSeverity.Hint);
    expect(map.get('file:///r/docker-compose.yml')![0]!.severity).toBe(DiagnosticSeverity.Error);
    expect(map.get('file:///r/.python-version')![0]!.severity).toBe(DiagnosticSeverity.Warning);
    // codes follow the tier, not the severity
    expect(map.get('file:///r/.nvmrc')![0]!.code).toBe('EOL001');
  });

  it('places a finding on its anchor file and percent-encodes path segments', () => {
    const item = { ...redItem, file: 'package-lock.json', anchorFile: 'my app/package.json' };
    const map = toDiagnostics([item], 'file:///r/', DEFAULT_SEVERITIES, 'off');
    expect([...map.keys()]).toEqual(['file:///r/my%20app/package.json']);
    expect(map.get('file:///r/my%20app/package.json')![0]!.data).toMatchObject({ file: 'package-lock.json' });
  });
});

describe('configDiagnostics', () => {
  it('config warnings and errors become diagnostics on .eolrc.toml lines', () => {
    const err = new ConfigError('cache_ttl_hours: must be integer', '/r/.eolrc.toml', 3, 4);
    const d = configDiagnostics(err, [{ line: 7, message: 'Ignore entry has no `until` or `reason`.' }]);
    expect(d).toHaveLength(2);
    expect(d[0]).toMatchObject({ severity: DiagnosticSeverity.Error, source: 'eol-scan', message: 'cache_ttl_hours: must be integer', range: { start: { line: 3 } } });
    expect(d[1]).toMatchObject({ severity: DiagnosticSeverity.Information, source: 'eol-scan', range: { start: { line: 7, character: 0 } } });
  });

  it('puts an error without a line on line 0 and returns nothing when clean', () => {
    expect(configDiagnostics(new ConfigError('bad', '/r/.eolrc.toml'), [])[0]!.range.start.line).toBe(0);
    expect(configDiagnostics(undefined, [])).toEqual([]);
  });

  it('end-of-line characters are valid LSP uintegers (<= 2^31-1)', () => {
    const d = configDiagnostics(new ConfigError('bad', '/r/.eolrc.toml', 1, 2), [{ line: 4, message: 'w' }]);
    for (const x of d) {
      expect(Number.isInteger(x.range.end.character)).toBe(true);
      expect(x.range.end.character).toBeLessThanOrEqual(2147483647);
    }
    const lineOnly = configDiagnostics(new ConfigError('bad', '/r/.eolrc.toml', 1), []);
    expect(lineOnly[0]!.range.end.character).toBeLessThanOrEqual(2147483647);
  });

  it('maps eoss to EOL004 with its configured severity', () => {
    const eoss = { ...yellowItem, id: 'eoss', tier: 'eoss' as const, anchorFile: 'main.tf', file: 'main.tf' };
    const map = toDiagnostics([eoss], 'file:///r', DEFAULT_SEVERITIES, 'off');
    expect(map.get('file:///r/main.tf')![0]).toMatchObject({ severity: DiagnosticSeverity.Warning, code: 'EOL004' });
  });
});
