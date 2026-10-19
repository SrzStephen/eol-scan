import { describe, expect, it } from 'vitest';
import { dropServerIgnoreAction } from '../../src/code-action-filter.js';
import { IgnoreUntilProvider, defaultUntil, validateUntil } from '../../src/quickfix.js';

describe('validateUntil', () => {
  it.each([
    ['2027-01-31', undefined],
    ['2026-10-19', 'Date must be in the future.'],
    ['2026-10-18', 'Date must be in the future.'],
    ['2027-02-30', 'Use YYYY-MM-DD.'],
    ['next week', 'Use YYYY-MM-DD.'],
    ['2027-1-5', 'Use YYYY-MM-DD.'],
  ])('validateUntil(%s)', (v, err) => expect(validateUntil(v, '2026-10-19')).toBe(err));
});

describe('defaultUntil', () => {
  it('is today plus 90 days', () => expect(defaultUntil('2026-10-19')).toBe('2027-01-17'));
});

const data = { itemId: 'x', folderUri: 'file:///w', product: 'nodejs', cycle: '16', tier: 'red', file: '.nvmrc' };
const diag = (source: string, d: unknown = data) => ({ source, data: d, message: 'm' });

describe('IgnoreUntilProvider', () => {
  const provide = (diagnostics: unknown[]) =>
    new IgnoreUntilProvider().provideCodeActions({} as never, {} as never, { diagnostics } as never, {} as never) as { title: string; command: { command: string; arguments: unknown[] } }[];

  it('offers "Ignore <product> <cycle> until…" for eol-scan diagnostics', () => {
    const [a, ...rest] = provide([diag('eol-scan')]);
    expect(rest).toEqual([]);
    expect(a!.title).toBe('Ignore nodejs 16 until…');
    expect(a!.command.command).toBe('eol.ignoreUntil');
    expect(a!.command.arguments).toEqual([data]);
  });
  it('ignores other sources and diagnostics without a product', () => {
    expect(provide([diag('eslint'), diag('eol-scan', { ...data, product: undefined })])).toEqual([]);
  });
  it('replaces the server ignore action: server one dropped, until action provided', () => {
    const server = [{ title: 'Ignore nodejs 16 in .eolrc.toml' }, { title: 'Add eol-ignore comment' }];
    expect(dropServerIgnoreAction(server).map((a) => a.title)).toEqual(['Add eol-ignore comment']);
    expect(provide([diag('eol-scan')]).map((a) => a.title)).toEqual(['Ignore nodejs 16 until…']);
  });
});
