import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { dropServerIgnoreAction } from '../../src/code-action-filter.js';
import { IgnoreUntilProvider, UpgradeProvider, buildUpgradeEdit, defaultUntil, isUpgradeableFile, ignoreInFile, ignoreUntil, validateUntil } from '../../src/quickfix.js';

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

describe('tree-node invocation', () => {
  const node = { kind: 'item', folderUri: 'file:///w', item: { product: 'nodejs', cycle: '16', anchorFile: '.nvmrc' } } as never;
  const answer = (...vals: (string | undefined)[]) => {
    const prompts: unknown[] = [];
    (vscode.window as { showInputBox: unknown }).showInputBox = async (o: unknown) => { prompts.push(o); return vals.shift(); };
    return prompts;
  };
  const capture = () => {
    const sent: unknown[] = [];
    return { sent, client: { sendRequest: async (m: string, p: unknown) => { sent.push([m, p]); } } };
  };

  it('eol.ignoreUntil with a Node sends the addIgnore payload with until and reason', async () => {
    const prompts = answer('2027-01-31', '  waiting on vendor ');
    const { sent, client } = capture();
    await ignoreUntil(() => client, node);
    expect(prompts).toHaveLength(2);
    expect(sent).toEqual([['workspace/executeCommand', { command: 'eol.server.addIgnore', arguments: [
      { folderUri: 'file:///w', product: 'nodejs', cycle: '16', until: '2027-01-31', reason: 'waiting on vendor' }] }]]);
  });
  it('eol.ignoreInFile with a Node sends the file payload', async () => {
    answer('because');
    const { sent, client } = capture();
    await ignoreInFile(() => client, node);
    expect(sent).toEqual([['workspace/executeCommand', { command: 'eol.server.addIgnore', arguments: [
      { folderUri: 'file:///w', product: 'nodejs', cycle: '16', file: '.nvmrc', reason: 'because' }] }]]);
  });
  it('an input without a product shows nothing and does not throw', async () => {
    const prompts = answer('2027-01-31', 'r');
    const { sent, client } = capture();
    for (const input of [undefined, { kind: 'folder', uri: 'file:///w', name: 'w' }, { kind: 'item', folderUri: 'file:///w', item: { anchorFile: 'a' } }, { folderUri: 'file:///w' }]) {
      await expect(ignoreUntil(() => client, input as never)).resolves.toBeUndefined();
      await expect(ignoreInFile(() => client, input as never)).resolves.toBeUndefined();
    }
    expect(prompts).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('isUpgradeableFile', () => {
  it.each(['.nvmrc', '.node-version', '.python-version', '.ruby-version', '.java-version', 'Dockerfile', 'Dockerfile.prod', 'app.Dockerfile', 'Containerfile', 'sub/dir/.nvmrc'])('true for %s', (f) => expect(isUpgradeableFile(f)).toBe(true));
  it.each(['package.json', 'go.mod', 'compose.yml'])('false for %s', (f) => expect(isUpgradeableFile(f)).toBe(false));
});

describe('buildUpgradeEdit', () => {
  const item = (cycle: string | undefined, latest: string | undefined) => ({ cycle, ...(latest ? { latest: { cycle: latest, eolFrom: null } } : {}) }) as never;
  it('replaces the exact cycle token', () => {
    expect(buildUpgradeEdit(item('16', '26'), '16')).toBe('26');
    expect(buildUpgradeEdit(item('3.8', '3.15'), '3.8-slim')).toBe('3.15-slim');
    expect(buildUpgradeEdit(item('16', '26'), 'node:16-alpine')).toBe('node:26-alpine');
  });
  it('refuses near-matches, digests, missing latest/cycle, and ambiguity', () => {
    expect(buildUpgradeEdit(item('3.8', '3.15'), '3.80')).toBeUndefined();
    expect(buildUpgradeEdit(item('3.8', '3.15'), '3.8.1')).toBeUndefined();
    expect(buildUpgradeEdit(item('3.8', '3.15'), '13.8')).toBeUndefined();
    expect(buildUpgradeEdit(item('3', '4'), 'python@sha256:abc')).toBeUndefined();
    expect(buildUpgradeEdit(item('16', '16'.replace('16', '')), '16')).toBeUndefined();
    expect(buildUpgradeEdit(item('16', undefined), '16')).toBeUndefined();
    expect(buildUpgradeEdit(item(undefined, '26'), '16')).toBeUndefined();
    expect(buildUpgradeEdit(item('16', '26'), '18')).toBeUndefined();
    expect(buildUpgradeEdit(item('16', '26'), '16 16')).toBeUndefined();
  });
});

describe('UpgradeProvider', () => {
  const mk = (file: string, rangeText = '16') => ({
    folders: [{ uri: 'file:///w', name: 'w', errors: [], items: [{
      id: 'x', product: 'nodejs', cycle: '16', latest: { cycle: '26', eolFrom: null }, anchorFile: file,
      anchorRange: { start: { line: 0, character: 5 }, end: { line: 0, character: 7 } }, _t: rangeText }] }],
  }) as never;
  const doc = (path: string, text: string) => ({
    uri: { toString: () => `file:///w/${path}` },
    getText: (r: { startCharacter: number; endCharacter: number }) => text.slice(r.startCharacter, r.endCharacter),
  });
  const run = (payload: unknown, d: unknown, diagnostics: unknown[]) =>
    new UpgradeProvider(() => payload as never).provideCodeActions(d as never, {} as never, { diagnostics } as never, {} as never) as { title: string; edit: { edits: { text: string; uri: unknown }[] } }[];

  it('offers an edit replacing only the cycle in the anchor range', () => {
    const d = doc('.nvmrc', 'node:16-alpine');
    const [a, ...rest] = run(mk('.nvmrc'), d, [diag('eol-scan')]);
    expect(rest).toEqual([]);
    expect(a!.title).toBe('Upgrade nodejs to 26');
    expect(a!.edit.edits).toHaveLength(1);
    expect(a!.edit.edits[0]!.text).toBe('26');
    expect(a!.edit.edits[0]!.uri).toBe(d.uri);
  });
  it('returns [] for other sources, unknown items, non-upgradeable files, other documents, and unmatched text', () => {
    const d = doc('.nvmrc', 'node:16-alpine');
    expect(run(mk('.nvmrc'), d, [diag('eslint')])).toEqual([]);
    expect(run(mk('.nvmrc'), d, [diag('eol-scan', { ...data, itemId: 'nope' })])).toEqual([]);
    expect(run(mk('package.json'), doc('package.json', 'node:16-alpine'), [diag('eol-scan')])).toEqual([]);
    expect(run(mk('.nvmrc'), doc('sub/.nvmrc', 'node:16-alpine'), [diag('eol-scan')])).toEqual([]);
    expect(run(mk('.nvmrc'), doc('.nvmrc', 'node:18-alpine'), [diag('eol-scan')])).toEqual([]);
    expect(run(undefined, d, [diag('eol-scan')])).toEqual([]);
  });
});
