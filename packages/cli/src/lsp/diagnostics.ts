import { DiagnosticSeverity, type Diagnostic } from 'vscode-languageserver/node';
import type { ConfigError, ConfigWarning, DiagnosticData, InventoryItem, ReportTier, Severity } from '@eol-scan/core';

const SEVERITY: Record<Severity, DiagnosticSeverity> = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  information: DiagnosticSeverity.Information,
  hint: DiagnosticSeverity.Hint,
};
const CODES = { red: 'EOL001', orange: 'EOL002', yellow: 'EOL003', eoss: 'EOL004', unknown: 'EOL000' } as const;

export const DIAGNOSTIC_SOURCE = 'eol-scan';

export function fileUri(folderUri: string, relPath: string): string {
  const base = folderUri.replace(/\/+$/, '');
  return `${base}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

export function toDiagnostics(
  items: InventoryItem[],
  folderUri: string,
  severities: Record<ReportTier, Severity>,
  unrecognised: 'off' | 'hint',
): Map<string, Diagnostic[]> {
  const out = new Map<string, Diagnostic[]>();
  for (const item of items) {
    if (item.ignoredBy) continue;
    let severity: DiagnosticSeverity;
    let code: string;
    if (item.tier === 'red' || item.tier === 'eoss' || item.tier === 'yellow' || item.tier === 'orange') {
      severity = SEVERITY[severities[item.tier]];
      code = CODES[item.tier];
    } else if (item.tier === 'unknown' && unrecognised === 'hint') {
      severity = DiagnosticSeverity.Hint;
      code = CODES.unknown;
    } else {
      continue;
    }
    const data: DiagnosticData = {
      itemId: item.id, folderUri, tier: item.tier, file: item.file,
      ...(item.product !== undefined ? { product: item.product } : {}),
      ...(item.cycle !== undefined ? { cycle: item.cycle } : {}),
      ...(item.link !== undefined ? { link: item.link } : {}),
    };
    const diagnostic: Diagnostic = {
      range: item.anchorRange, severity, code,
      ...(item.link !== undefined ? { codeDescription: { href: item.link } } : {}),
      source: DIAGNOSTIC_SOURCE, message: item.message, data,
    };
    const uri = fileUri(folderUri, item.anchorFile);
    const list = out.get(uri);
    if (list) list.push(diagnostic);
    else out.set(uri, [diagnostic]);
  }
  return out;
}

// LSP uinteger is capped at 2^31-1; larger values can make strict clients reject the message.
const LINE_END = 2147483647;
const lineRange = (line: number) => ({ start: { line, character: 0 }, end: { line, character: LINE_END } });

export function configDiagnostics(err: ConfigError | undefined, warnings: ConfigWarning[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (err) {
    const line = err.line ?? 0;
    out.push({
      range: err.column !== undefined ? { start: { line, character: err.column }, end: { line, character: LINE_END } } : lineRange(line),
      severity: DiagnosticSeverity.Error, source: DIAGNOSTIC_SOURCE, message: err.message,
    });
  }
  for (const w of warnings) {
    out.push({ range: lineRange(w.line), severity: DiagnosticSeverity.Information, source: DIAGNOSTIC_SOURCE, message: w.message });
  }
  return out;
}
