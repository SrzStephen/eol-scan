import { describe, expect, it } from 'vitest';
import { displaySettingsFrom, displaySettingsListener } from '../../src/settings.js';

type Inspect = { defaultValue?: unknown; globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown };
const cfg = (values: Record<string, Inspect>) => ({
  inspect: (key: string) => values[key] ?? { defaultValue: undefined },
  get: <T>(key: string, d: T): T => {
    const v = values[key];
    return (v?.workspaceFolderValue ?? v?.workspaceValue ?? v?.globalValue ?? v?.defaultValue ?? d) as T;
  },
});

describe('displaySettingsFrom', () => {
  it('sends only severities the user set, so .eolrc.toml tiers apply otherwise', () => {
    const s = displaySettingsFrom(cfg({ 'severity.red': { defaultValue: 'error', globalValue: 'warning' }, 'severity.yellow': { defaultValue: 'warning' } }));
    expect(s.severity).toEqual({ red: 'warning' });
  });
  it('workspace values win over global and include eoss', () => {
    const s = displaySettingsFrom(cfg({ 'severity.eoss': { defaultValue: 'warning', globalValue: 'hint', workspaceValue: 'error' } }));
    expect(s.severity).toEqual({ eoss: 'error' });
  });
  it('passes offline', () => expect(displaySettingsFrom(cfg({ offline: { defaultValue: false, globalValue: true } })).offline).toBe(true));
});

describe('displaySettingsListener', () => {
  it('sends the full user-set display settings only when eol.* changes', () => {
    const sent: unknown[] = [];
    const listener = displaySettingsListener(() => ({ severity: { red: 'warning' }, offline: false }), (p) => sent.push(p));
    listener({ affectsConfiguration: (s: string) => s === 'editor' });
    expect(sent).toEqual([]);
    listener({ affectsConfiguration: (s: string) => s === 'eol' });
    expect(sent).toEqual([{ settings: { eol: { severity: { red: 'warning' }, offline: false } } }]);
  });
});
