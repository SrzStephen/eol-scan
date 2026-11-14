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
  it.each(['.nvmrc', '.node-version', '.python-version', '.ruby-version', '.java-version', 'Dockerfile', 'Dockerfile.prod', 'app.Dockerfile', 'Containerfile', 'Containerfile.dev', 'sub/dir/Containerfile.prod', 'sub/dir/.nvmrc'])('true for %s', (f) => expect(isUpgradeableFile(f)).toBe(true));
  it.each(['package.json', 'go.mod', 'compose.yml', 'ContainerfileX', 'MyContainerfile'])('false for %s', (f) => expect(isUpgradeableFile(f)).toBe(false));
});

describe('buildUpgradeEdit', () => {
  const item = (file: string, cycle: string | undefined, latest: string | undefined, rawVersion: string) =>
    ({ anchorFile: file, cycle, rawVersion, ...(latest ? { latest: { cycle: latest, eolFrom: null } } : {}) }) as never;
  it('replaces the whole version token in version files', () => {
    expect(buildUpgradeEdit(item('.nvmrc', '16', '26', '16'), '16')).toBe('26');
    expect(buildUpgradeEdit(item('.nvmrc', '16', '26', 'v16.20.0'), 'v16.20.0')).toBe('v26');
    expect(buildUpgradeEdit(item('.node-version', '16', '26', '16.20.0'), '16.20.0')).toBe('26');
    expect(buildUpgradeEdit(item('.python-version', '3.8', '3.15', '3.8'), '3.8')).toBe('3.15');
  });
  it('replaces the leading tag version in image refs', () => {
    expect(buildUpgradeEdit(item('Dockerfile', '3.8', '3.15', '3.8-slim'), 'python:3.8-slim')).toBe('python:3.15-slim');
    expect(buildUpgradeEdit(item('Dockerfile', '16', '26', '16.20.0-alpine'), 'node:16.20.0-alpine')).toBe('node:26-alpine');
  });
  it('keeps bare-only files exact', () => {
    expect(buildUpgradeEdit(item('.python-version', '3.8', '3.15', '3.8.10'), '3.8.10')).toBeUndefined();
    expect(buildUpgradeEdit(item('.ruby-version', '3.1', '3.4', '3.1.2'), '3.1.2')).toBeUndefined();
  });
  it('refuses mismatches, near-matches, digests, derived findings and missing data', () => {
    expect(buildUpgradeEdit(item('.nvmrc', '3.8', '3.15', '3.80'), '3.80')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', '3.8', '3.15', '13.8'), '13.8')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', '16', '26', '16'), '18')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', '16', '26', '18'), '16')).toBeUndefined(); // rawVersion mismatch
    expect(buildUpgradeEdit(item('Dockerfile', '3', '4', '3'), 'python@sha256:abc')).toBeUndefined();
    expect(buildUpgradeEdit(item('Dockerfile', '17', '25', '3.9-eclipse-temurin-17'), 'maven:3.9-eclipse-temurin-17')).toBeUndefined();
    expect(buildUpgradeEdit(item('Dockerfile', '16', '26', '16-alpine'), 'node:16-alpine AS 16')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', '16', undefined, '16'), '16')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', undefined, '26', '16'), '16')).toBeUndefined();
    expect(buildUpgradeEdit(item('.nvmrc', '16', '', '16'), '16')).toBeUndefined();
  });
});

describe('UpgradeProvider', () => {
  const mk = (file: string, rawVersion: string, cols: [number, number], endLine = 0, cycle = '16') => ({
    folders: [{ uri: 'file:///w', name: 'w', errors: [], items: [{
      id: 'x', product: 'nodejs', cycle, rawVersion, latest: { cycle: '26', eolFrom: null }, anchorFile: file,
      anchorRange: { start: { line: 0, character: cols[0] }, end: { line: endLine, character: cols[1] } } }] }],
  }) as never;
  const doc = (path: string, text: string, isDirty = false) => ({
    isDirty,
    uri: { toString: () => `file:///w/${path}` },
    getText: (r: { startLine: number; startCharacter: number; endLine: number; endCharacter: number }) => {
      const lines = text.split('\n');
      const at = (l: number, c: number) => lines.slice(0, l).reduce((n, x) => n + x.length + 1, 0) + c;
      return text.slice(at(r.startLine, r.startCharacter), at(r.endLine, r.endCharacter));
    },
  });
  const run = (payload: unknown, d: unknown, diagnostics: unknown[] = [diag('eol-scan')]) =>
    new UpgradeProvider(() => payload as never).provideCodeActions(d as never, {} as never, { diagnostics } as never, {} as never) as
      { title: string; edit: { edits: { text: string; uri: unknown; range: unknown }[] } }[];

  it('replaces the token in a .nvmrc', () => {
    const d = doc('.nvmrc', '16\n');
    const [a, ...rest] = run(mk('.nvmrc', '16', [0, 2]), d);
    expect(rest).toEqual([]);
    expect(a!.title).toBe('Upgrade nodejs to 26');
    expect(a!.edit.edits).toEqual([{ uri: d.uri, range: new vscode.Range(0, 0, 0, 2), text: '26' }]);
  });
  it('v16.20.0 in .nvmrc becomes v26', () => {
    const [a] = run(mk('.nvmrc', 'v16.20.0', [0, 8]), doc('.nvmrc', 'v16.20.0\n'));
    expect(a!.edit.edits[0]!.text).toBe('v26');
  });
  it('replaces only the image ref in a Dockerfile, leaving a CRLF line ending and the rest of the line alone', () => {
    const d = doc('Dockerfile', 'FROM node:16-alpine AS build\r\nRUN x\r\n');
    const [a] = run(mk('Dockerfile', '16-alpine', [5, 19]), d);
    expect(a!.edit.edits).toEqual([{ uri: d.uri, range: new vscode.Range(0, 5, 0, 19), text: 'node:26-alpine' }]);
  });
  it('node:16.20.0-alpine becomes node:26-alpine', () => {
    const [a] = run(mk('Dockerfile', '16.20.0-alpine', [5, 24]), doc('Dockerfile', 'FROM node:16.20.0-alpine\n'));
    expect(a!.edit.edits[0]!.text).toBe('node:26-alpine');
  });
  it('offers nothing for a multi-line range, an unsaved document or a rawVersion mismatch', () => {
    expect(run(mk('Dockerfile', '16-alpine', [5, 3], 1), doc('Dockerfile', 'FROM node:16-alpine\nRUN x\n'))).toEqual([]);
    expect(run(mk('.nvmrc', '16', [0, 2]), doc('.nvmrc', '16\n', true))).toEqual([]);
    expect(run(mk('.nvmrc', '18', [0, 2]), doc('.nvmrc', '16\n'))).toEqual([]);
  });
  it('offers nothing for .python-version 3.8.10 or a derived Dockerfile finding', () => {
    expect(run(mk('.python-version', '3.8.10', [0, 6], 0, '3.8'), doc('.python-version', '3.8.10\n'))).toEqual([]);
    expect(run(mk('Dockerfile', '3.9-eclipse-temurin-17', [5, 33], 0, '17'), doc('Dockerfile', 'FROM maven:3.9-eclipse-temurin-17\n'))).toEqual([]);
  });
  it('returns [] for other sources, unknown items, non-upgradeable files, other documents and no payload', () => {
    const d = doc('.nvmrc', '16\n');
    expect(run(mk('.nvmrc', '16', [0, 2]), d, [diag('eslint')])).toEqual([]);
    expect(run(mk('.nvmrc', '16', [0, 2]), d, [diag('eol-scan', { ...data, itemId: 'nope' })])).toEqual([]);
    expect(run(mk('package.json', '16', [0, 2]), doc('package.json', '16\n'))).toEqual([]);
    expect(run(mk('.nvmrc', '16', [0, 2]), doc('sub/.nvmrc', '16\n'))).toEqual([]);
    expect(run(undefined, d)).toEqual([]);
  });
});
