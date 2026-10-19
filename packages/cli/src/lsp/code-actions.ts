import { CodeActionKind, type CodeAction, type Diagnostic } from 'vscode-languageserver/node';
import { SERVER_COMMANDS, type AddIgnoreArgs, type DiagnosticData } from '@eol-scan/core';
import { DIAGNOSTIC_SOURCE } from './diagnostics.js';

const HASH = { open: '#', close: '' };
const SLASH = { open: '//', close: '' };
const XML = { open: '<!--', close: '-->' };

const BY_EXT: Record<string, { open: string; close: string }> = {
  yml: HASH, yaml: HASH, tf: HASH, tfvars: HASH, toml: HASH, sh: HASH, properties: HASH, cfg: HASH, txt: HASH,
  kts: SLASH, gradle: SLASH, jsonc: SLASH, mod: SLASH,
  csproj: XML, fsproj: XML, vbproj: XML, props: XML, targets: XML, xml: XML, html: XML,
};
const BY_NAME: Record<string, { open: string; close: string }> = {
  '.tool-versions': HASH, 'devcontainer.json': SLASH, '.devcontainer.json': SLASH, Pipfile: HASH, Gemfile: HASH,
};

/** The comment delimiters for a file, or undefined when its format has no comments (e.g. .nvmrc, package.json). */
export function commentPrefixFor(path: string): { open: string; close: string } | undefined {
  const base = path.split('/').pop() ?? path;
  if (BY_NAME[base]) return BY_NAME[base];
  if (/^(Dockerfile|Containerfile)(\..*)?$/.test(base) || /\.dockerfile$/i.test(base)) return HASH;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return BY_EXT[base.slice(dot + 1).toLowerCase()];
}

export function codeActionsFor(diagnostics: Diagnostic[], docUri: string, fileText: string): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const d of diagnostics) {
    if (d.source !== DIAGNOSTIC_SOURCE) continue;
    const data = d.data as DiagnosticData | undefined;
    if (!data?.itemId) continue;

    if (data.product !== undefined) {
      const label = data.cycle !== undefined ? `${data.product} ${data.cycle}` : data.product;
      const title = `Ignore ${label} in .eolrc.toml`;
      const args: AddIgnoreArgs = { folderUri: data.folderUri, product: data.product, ...(data.cycle !== undefined ? { cycle: data.cycle } : {}) };
      actions.push({ title, kind: CodeActionKind.QuickFix, diagnostics: [d], command: { title, command: SERVER_COMMANDS.addIgnore, arguments: [args] } });
    }

    const prefix = commentPrefixFor(decodeURIComponent(docUri.split('/').pop() ?? docUri));
    if (prefix) {
      const line = d.range.start.line;
      const indent = /^[ \t]*/.exec(fileText.split(/\r?\n/)[line] ?? '')![0];
      const comment = `${prefix.open} eol-ignore${prefix.close ? ` ${prefix.close}` : ''}`;
      actions.push({
        title: 'Add eol-ignore comment', kind: CodeActionKind.QuickFix, diagnostics: [d],
        edit: { changes: { [docUri]: [{ range: { start: { line, character: 0 }, end: { line, character: 0 } }, newText: `${indent}${comment}\n` }] } },
      });
    }

    if (data.link !== undefined) {
      const title = `Open ${data.product ?? 'product'} on endoflife.date`;
      actions.push({ title, kind: CodeActionKind.QuickFix, diagnostics: [d], command: { title, command: SERVER_COMMANDS.openUrl, arguments: [data.link] } });
    }
  }
  return actions;
}
