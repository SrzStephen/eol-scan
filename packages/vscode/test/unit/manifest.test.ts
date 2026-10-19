import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

describe('package.json contributions', () => {
  it('declares the view container and view', () => {
    expect(pkg.contributes.viewsContainers.activitybar).toEqual([{ id: 'eol', title: 'End of Life', icon: 'media/eol.svg' }]);
    expect(pkg.contributes.views.eol).toEqual([{ id: 'eol.tree', name: 'End of Life' }]);
  });
  it('declares the commands', () => {
    const cmds = Object.fromEntries(pkg.contributes.commands.map((c: { command: string; title: string }) => [c.command, c.title]));
    expect(cmds).toEqual({
      'eol.rescan': 'Rescan', 'eol.refreshCache': 'Refresh endoflife.date data', 'eol.groupBy': 'Group by…',
      'eol.openConfig': 'Open .eolrc.toml', 'eol.ignoreUntil': 'Ignore until…', 'eol.ignoreInFile': 'Ignore in this file',
      'eol.copyUpgrade': 'Copy upgrade suggestion', 'eol.openOnSite': 'Open on endoflife.date',
    });
  });
  it('declares colours', () => {
    const colours = Object.fromEntries(pkg.contributes.colors.map((c: { id: string; defaults: unknown }) => [c.id, c.defaults]));
    const same = (hex: string) => ({ dark: hex, light: hex, highContrast: hex });
    expect(colours).toEqual({ 'eol.redColor': same('#e51400'), 'eol.orangeColor': same('#f48c06'), 'eol.yellowColor': same('#e5c400') });
  });
  it('declares configuration defaults', () => {
    const props = pkg.contributes.configuration.properties;
    const defaults = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, (v as { default: unknown }).default]));
    expect(defaults).toEqual({
      'eol.severity.red': 'error', 'eol.severity.yellow': 'warning', 'eol.severity.orange': 'information',
      'eol.decorations.gutter': true, 'eol.decorations.overviewRuler': true, 'eol.decorations.inlineText': true,
      'eol.tree.groupBy': 'status', 'eol.serverPath': '', 'eol.offline': false, 'eol.trace.server': 'off',
    });
    expect(props['eol.tree.groupBy'].enum).toEqual(['status', 'file', 'product']);
    expect(props['eol.trace.server'].enum).toEqual(['off', 'messages', 'verbose']);
  });
  it('declares activation events', () => {
    expect(pkg.activationEvents).toEqual([
      ...['**/.nvmrc', '**/Dockerfile', '**/.gitlab-ci.yml', '**/package.json', '**/pyproject.toml', '**/go.mod', '**/*.csproj', '**/pom.xml', '**/.github/workflows/*.yml', '**/*.tf', '**/.eolrc.toml'].map((g) => `workspaceContains:${g}`),
      'onView:eol.tree',
    ]);
  });
});

describe('extension identity', () => {
  it('keeps a distinct workspace name, and stages the manifest as eol-scan', async () => {
    const { stagedManifest } = await import('../../scripts/stage-manifest.mjs');
    expect(pkg.name).toBe('eol-scan-vscode');
    expect(pkg.publisher).toBe('eol-scan');
    const staged = stagedManifest(pkg);
    expect(staged.name).toBe('eol-scan');
    expect(`${staged.publisher}.${staged.name}`).toBe('eol-scan.eol-scan');
  });
  it('changes only the name', async () => {
    const { stagedManifest } = await import('../../scripts/stage-manifest.mjs');
    const { name: _a, ...src } = pkg;
    const { name: _b, ...staged } = stagedManifest(pkg);
    expect(staged).toEqual(src);
    for (const k of ['engines', 'contributes', 'main', 'activationEvents', 'version']) expect(staged[k]).toEqual(pkg[k]);
  });
});
