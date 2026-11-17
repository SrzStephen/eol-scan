import type { InventoryItem, ReportTier, ScanResult, Severity } from '@eol-scan/core';

type SarifTier = ReportTier;

const RULES: Array<{ id: string; tier: SarifTier; name: string; description: string }> = [
  { id: 'EOL001', tier: 'red', name: 'EndOfLife', description: 'The version has reached end of life.' },
  { id: 'EOL002', tier: 'orange', name: 'ActiveSupportEnded', description: 'Active support for the version has ended; only security fixes remain.' },
  { id: 'EOL003', tier: 'yellow', name: 'EndOfLifeSoon', description: 'The version is approaching end of life.' },
  { id: 'EOL004', tier: 'eoss', name: 'ExtendedSupportOnly', description: 'Standard support has ended or ends soon; only paid extended support remains.' },
];

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = {
  error: 'error', warning: 'warning', information: 'note', hint: 'note',
};

export function formatSarif(result: ScanResult, opts: { toolVersion: string; severities: Record<SarifTier, Severity>; itemSeverities?: (item: InventoryItem) => Record<SarifTier, Severity> }): object {
  const results = RULES.flatMap((rule) => result.items
    .filter((i) => i.tier === rule.tier && !i.ignoredBy)
    .map((i) => ({
      ruleId: rule.id,
      level: LEVEL[(opts.itemSeverities?.(i) ?? opts.severities)[rule.tier]],
      message: { text: i.message },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: i.anchorFile },
          region: {
            startLine: i.anchorRange.start.line + 1,
            startColumn: i.anchorRange.start.character + 1,
            endLine: i.anchorRange.end.line + 1,
            endColumn: i.anchorRange.end.character + 1,
          },
        },
      }],
    })));
  // Results are ordered red, eoss, yellow, orange (urgency order).
  const order = ['EOL001', 'EOL004', 'EOL003', 'EOL002'];
  results.sort((a, b) => order.indexOf(a.ruleId) - order.indexOf(b.ruleId));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'eol-scan',
          version: opts.toolVersion,
          informationUri: 'https://endoflife.date',
          rules: RULES.map((r) => ({
            id: r.id,
            name: r.name,
            shortDescription: { text: r.description },
            defaultConfiguration: { level: LEVEL[opts.severities[r.tier]] },
          })),
        },
      },
      results,
    }],
  };
}
