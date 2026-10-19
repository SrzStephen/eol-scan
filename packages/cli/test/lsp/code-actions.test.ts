import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticSeverity, type CodeAction, type Diagnostic } from 'vscode-languageserver/node';
import { appendIgnore, INVENTORY_CHANGED, SERVER_COMMANDS, type DiagnosticData, type loadCatalog } from '@eol-scan/core';
import { hasInlineIgnore } from '../../../core/src/engine/inline-ignore.js';
import { codeActionsFor, commentPrefixFor } from '../../src/lsp/code-actions.js';
import { executeAddIgnore, readConfigText } from '../../src/lsp/commands.js';
import { okCatalog, repo, startTestClient, uri, type TestClient } from './client.js';

const data: DiagnosticData = { itemId: 'x', folderUri: 'file:///r', product: 'python', cycle: '3.8', tier: 'red', file: 'Dockerfile', link: 'https://endoflife.date/python' };
const mkDiag = (line: number, d: Partial<DiagnosticData> = {}): Diagnostic => ({
  range: { start: { line, character: 0 }, end: { line, character: 2147483647 } },
  severity: DiagnosticSeverity.Error, source: 'eol-scan', code: 'EOL001', message: 'python 3.8 is EOL', data: { ...data, ...d },
});
const redDiag = mkDiag(0);

const clients: TestClient[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const start = async (opts?: Parameters<typeof startTestClient>[0]): Promise<TestClient> => {
  const c = await startTestClient(opts);
  clients.push(c);
  return c;
};
function tmpCopy(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'eol-lsp-'));
  dirs.push(dir);
  cpSync(repo(name), dir, { recursive: true });
  return dir;
}

describe('codeActionsFor', () => {
  it('offers three actions for an eol diagnostic in a Dockerfile', () => {
    const a = codeActionsFor([redDiag], 'file:///r/Dockerfile', 'FROM python:3.8\n');
    expect(a.map((x) => x.title)).toEqual(['Ignore python 3.8 in .eolrc.toml', 'Add eol-ignore comment', 'Open python on endoflife.date']);
    expect(a[0]!.command).toEqual({ title: 'Ignore python 3.8 in .eolrc.toml', command: 'eol.server.addIgnore', arguments: [{ folderUri: 'file:///r', product: 'python', cycle: '3.8' }] });
    expect(a[1]!.edit!.changes!['file:///r/Dockerfile']).toEqual([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '# eol-ignore\n' }]);
    expect(a[2]!.command).toEqual({ title: 'Open python on endoflife.date', command: 'eol.server.openUrl', arguments: ['https://endoflife.date/python'] });
  });

  it('preserves indentation of the target line for the comment', () => {
    const text = 'services:\n  app:\n    image: python:3.8\n';
    const a = codeActionsFor([mkDiag(2)], 'file:///r/compose.yml', text);
    const edit = a.find((x) => x.title === 'Add eol-ignore comment')!.edit!.changes!['file:///r/compose.yml']!;
    expect(edit).toEqual([{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: '    # eol-ignore\n' }]);
  });

  it('generated comments are recognised by the core inline-ignore parser', () => {
    const text = '<Project>\n  <TargetFramework>netcoreapp3.1</TargetFramework>\n</Project>\n';
    const edit = codeActionsFor([mkDiag(1)], 'file:///r/x.csproj', text).find((x) => x.title === 'Add eol-ignore comment')!.edit!.changes!['file:///r/x.csproj']![0]!;
    expect(edit.newText).toBe('  <!-- eol-ignore -->\n');
    const lines = text.split('\n');
    lines.splice(1, 0, edit.newText.replace(/\n$/, ''));
    expect(hasInlineIgnore(lines.join('\n'), 2)).toBe(true);
  });

  it('no comment action for package.json / lockfiles (.json)', () => expect(codeActionsFor([redDiag], 'file:///r/package.json', '{}').map((x) => x.title)).not.toContain('Add eol-ignore comment'));

  it('returns nothing for diagnostics that are not eol-scan items', () => {
    expect(codeActionsFor([{ ...redDiag, source: 'other' }, { ...redDiag, data: undefined }], 'file:///r/Dockerfile', 'x')).toEqual([]);
    expect(codeActionsFor([], 'file:///r/Dockerfile', 'x')).toEqual([]);
  });

  it('omits the open action without a link', () => {
    const titles = codeActionsFor([mkDiag(0, { link: undefined })], 'file:///r/Dockerfile', 'x').map((x: CodeAction) => x.title);
    expect(titles.some((t) => t.startsWith('Open'))).toBe(false);
  });

  it.each([['Dockerfile', '#'], ['a.yml', '#'], ['main.tf', '#'], ['.nvmrc', undefined], ['x.csproj', '<!--'], ['devcontainer.json', '//'], ['build.gradle.kts', '//'], ['.tool-versions', '#'], ['package.json', undefined], ['yarn.lock', undefined]])('commentPrefixFor(%s)', (p, open) => expect(commentPrefixFor(p as string)?.open).toBe(open));
});

describe('executeAddIgnore', () => {
  const memFs = (files: Record<string, string>) => {
    const writes: Record<string, string> = {};
    return { writes, fs: { read: (p: string) => files[p], write: (p: string, s: string) => { writes[p] = s; } } };
  };

  it('appends to an existing config', () => {
    const existing = '[[ignore]]\nproduct = "node"\n';
    const { fs, writes } = memFs({ '/nonexistent-eol-root/.eolrc.toml': existing });
    const path = executeAddIgnore({ folderUri: 'file:///nonexistent-eol-root', product: 'python', cycle: '3.8' }, fs);
    expect(path).toBe('/nonexistent-eol-root/.eolrc.toml');
    expect(writes).toEqual({ [path]: appendIgnore(existing, { product: 'python', cycle: '3.8' }) });
  });

  it('creates a config at the folder root when none exists', () => {
    const { fs, writes } = memFs({});
    const path = executeAddIgnore({ folderUri: 'file:///nonexistent-eol-root', product: 'python', cycle: '3.8' }, fs);
    expect(path).toBe('/nonexistent-eol-root/.eolrc.toml');
    expect(writes).toEqual({ [path]: appendIgnore(undefined, { product: 'python', cycle: '3.8' }) });
  });

  it('a read error other than ENOENT fails the command and writes nothing', () => {
    let wrote = false;
    const fs = {
      read: (): string | undefined => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
      write: () => { wrote = true; },
    };
    expect(() => executeAddIgnore({ folderUri: 'file:///nonexistent-eol-root', product: 'python', cycle: '3.8' }, fs)).toThrow(/EACCES/);
    expect(wrote).toBe(false);
  });

  it('readConfigText returns undefined only for a missing file and rethrows other errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eol-read-'));
    expect(readConfigText(join(dir, 'missing.toml'))).toBeUndefined();
    writeFileSync(join(dir, 'c.toml'), 'x = 1\n');
    expect(readConfigText(join(dir, 'c.toml'))).toBe('x = 1\n');
    expect(() => readConfigText(dir)).toThrow(expect.objectContaining({ code: 'EISDIR' }));
  });
});

describe('eol-lsp code action and command handlers', () => {
  it('textDocument/codeAction returns actions for an eol diagnostic and [] otherwise', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir) });
    const diag = (await c.nextDiagnostics(nvmrc))[0]!;
    const range = diag.range;
    const actions = await c.sendRequest<CodeAction[]>('textDocument/codeAction', { textDocument: { uri: nvmrc }, range, context: { diagnostics: [diag] } });
    expect(actions.map((a) => a.title)[0]).toMatch(/^Ignore /);
    const none = await c.sendRequest<CodeAction[]>('textDocument/codeAction', { textDocument: { uri: nvmrc }, range, context: { diagnostics: [] } });
    expect(none).toEqual([]);
  });

  it('eol.server.addIgnore writes the config and rescans the folder', async () => {
    const dir = tmpCopy('basic');
    const nvmrc = uri(dir, '.nvmrc');
    const c = await start({ rootUri: uri(dir) });
    const diag = (await c.nextDiagnostics(nvmrc))[0]!;
    expect(diag.code).toBe('EOL001');
    const d = diag.data as DiagnosticData;
    await c.nextNotification(INVENTORY_CHANGED);
    const res = await c.sendRequest<string>('workspace/executeCommand', { command: SERVER_COMMANDS.addIgnore, arguments: [{ folderUri: uri(dir), product: d.product, cycle: d.cycle }] });
    expect(res).toBe(join(dir, '.eolrc.toml'));
    expect(readFileSync(join(dir, '.eolrc.toml'), 'utf8')).toContain(`product = "${d.product}"`);
    expect(await c.nextDiagnostics(nvmrc)).toEqual([]);
  });

  it('eol.server.openUrl calls window/showDocument with external: true', async () => {
    const c = await start({});
    await c.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.openUrl, arguments: ['https://endoflife.date/python'] });
    expect(await c.nextShowDocument()).toEqual({ uri: 'https://endoflife.date/python', external: true });
  });

  it('eol.server.refresh forces catalog refresh then rescans', async () => {
    const dir = tmpCopy('basic');
    const calls: { refresh?: boolean }[] = [];
    const stub: typeof loadCatalog = async (o) => { calls.push({ ...(o.refresh !== undefined ? { refresh: o.refresh } : {}) }); return okCatalog(o); };
    const c = await start({ rootUri: uri(dir), loadCatalog: stub });
    await c.nextDiagnostics(uri(dir, '.nvmrc'));
    await c.nextNotification(INVENTORY_CHANGED);
    expect(calls).toEqual([{}]);
    await c.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.refresh });
    expect(calls[1]).toEqual({ refresh: true });
    expect((await c.nextDiagnostics(uri(dir, '.nvmrc'))).length).toBeGreaterThan(0);
    await c.nextNotification(INVENTORY_CHANGED);
  });

  it('eol.server.rescan rescans without forcing a refresh', async () => {
    const dir = tmpCopy('basic');
    const c = await start({ rootUri: uri(dir) });
    await c.nextDiagnostics(uri(dir, '.nvmrc'));
    await c.nextNotification(INVENTORY_CHANGED);
    writeFileSync(join(dir, '.nvmrc'), '24\n');
    await c.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.rescan });
    expect((await c.nextDiagnostics(uri(dir, '.nvmrc')))).toEqual([]);
  });

  it('an unknown command returns an error response', async () => {
    const c = await start({});
    await expect(c.sendRequest('workspace/executeCommand', { command: 'eol.server.nope' })).rejects.toThrow(/Unknown command: eol\.server\.nope/);
  });

  it('a rejected sendDiagnostics is not an unhandled rejection and the next publish goes out', async () => {
    const dir = tmpCopy('basic');
    const unhandled: unknown[] = [];
    // Only this test's simulated failure matters; other tests' teardown can race jsonrpc's own "Connection is disposed" logging.
    const on = (e: unknown): void => { if (e instanceof Error && e.message.includes('simulated rejected publish')) unhandled.push(e); };
    process.on('unhandledRejection', on);
    try {
      const c = await start({ rootUri: uri(dir), rejectSendOnce: true });
      await c.nextNotification(INVENTORY_CHANGED);
      await c.sendRequest('workspace/executeCommand', { command: SERVER_COMMANDS.rescan });
      expect((await c.nextDiagnostics(uri(dir, '.python-version'))).length).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
    }
  });
});
