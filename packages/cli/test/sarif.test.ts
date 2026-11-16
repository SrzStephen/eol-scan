import { describe, expect, it } from 'vitest';
import { DEFAULT_SEVERITIES } from '@eol-scan/core';
import { formatSarif } from '../src/format/sarif.js';
import { cli, out, sampleResult } from './helpers.js';

const s = formatSarif(sampleResult, { toolVersion: '0.1.0', severities: DEFAULT_SEVERITIES }) as any;

describe('formatSarif', () => {
  it('is SARIF 2.1.0', () => {
    expect(s.version).toBe('2.1.0');
    expect(s.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(s.runs[0].tool.driver.version).toBe('0.1.0');
  });
  it('declares four rules', () => expect(s.runs[0].tool.driver.rules.map((r: any) => r.id)).toEqual(['EOL001', 'EOL002', 'EOL003', 'EOL004']));
  it('reports eoss as EOL004 after red and before yellow', () => {
    const r = { ...sampleResult, items: [...sampleResult.items, { ...sampleResult.items[2]!, id: 'x', tier: 'eoss' as const, message: 'eoss' }] };
    const out = formatSarif(r, { toolVersion: '0.1.0', severities: DEFAULT_SEVERITIES }) as any;
    expect(out.runs[0].results.map((x: any) => [x.ruleId, x.level])).toEqual([['EOL001', 'error'], ['EOL004', 'warning'], ['EOL003', 'warning'], ['EOL002', 'note']]);
  });
  it('maps severity to level', () => expect(s.runs[0].results.map((r: any) => [r.ruleId, r.level])).toEqual([['EOL001', 'error'], ['EOL003', 'warning'], ['EOL002', 'note']]));
  it('honours configured severities (hint maps to note)', () => {
    const c = formatSarif(sampleResult, { toolVersion: '0.1.0', severities: { red: 'warning', yellow: 'hint', orange: 'error', eoss: 'information' } }) as any;
    expect(c.runs[0].results.map((r: any) => [r.ruleId, r.level])).toEqual([['EOL001', 'warning'], ['EOL003', 'note'], ['EOL002', 'error']]);
  });
  it('uses 1-based regions on the anchor', () => expect(s.runs[0].results[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: '.nvmrc' }, region: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 3 } }));
  it('carries the item message', () => expect(s.runs[0].results[0].message.text).toBe('nodejs 16 reached end of life on 2023-09-11 (.nvmrc).'));
  it('excludes ignored and unknown items', () => {
    const uris = s.runs[0].results.map((r: any) => r.locations[0].physicalLocation.artifactLocation.uri);
    expect(uris).not.toContain('legacy/.nvmrc');
    expect(uris).not.toContain('tools.txt');
    expect(uris).toHaveLength(3);
  });
  // Skipped: the official SARIF 2.1.0 schema is not vendored in the repo or node_modules and cannot be fetched offline.
  it.skip('validates against the SARIF schema', () => {});
});

describe('--format sarif', () => {
  it('writes SARIF to stdout', async () => {
    await cli(['--format', 'sarif']);
    expect(JSON.parse(out()).version).toBe('2.1.0');
  });
});
