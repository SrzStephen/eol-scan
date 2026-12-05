import { readFileSync } from 'node:fs';
import { allDetectors } from '@eol-scan/core';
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
      'eol.showProblems': 'Show EOL problems', 'eol.showSummary': 'Show EOL summary',
    });
  });
  it('declares welcome views for the clean and catalog-error states', () => {
    const w = pkg.contributes.viewsWelcome as { view: string; contents: string; when: string }[];
    expect(w.every((e) => e.view === 'eol.tree')).toBe(true);
    expect(w.find((e) => e.when === 'eol.clean')?.contents).toBe('✓ Nothing past end of life.');
    expect(w.find((e) => e.when === 'eol.catalogError')?.contents).toContain('[Retry](command:eol.refreshCache)');
  });
  it('declares colours', () => {
    const colours = Object.fromEntries(pkg.contributes.colors.map((c: { id: string; defaults: unknown }) => [c.id, c.defaults]));
    const same = (hex: string) => ({ dark: hex, light: hex, highContrast: hex });
    expect(colours).toEqual({ 'eol.redColor': same('#e51400'), 'eol.orangeColor': same('#f48c06'), 'eol.yellowColor': same('#e5c400'), 'eol.eossColor': { dark: '#a371f7', light: '#8250df', highContrast: '#a371f7' } });
  });
  it('declares configuration defaults', () => {
    const props = pkg.contributes.configuration.properties;
    const defaults = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, (v as { default: unknown }).default]));
    expect(defaults).toEqual({
      'eol.severity.red': 'error', 'eol.severity.yellow': 'warning', 'eol.severity.orange': 'information', 'eol.severity.eoss': 'warning',
      'eol.decorations.gutter': true, 'eol.decorations.overviewRuler': true, 'eol.decorations.inlineText': true,
      'eol.tree.groupBy': 'status', 'eol.serverPath': '', 'eol.offline': false, 'eol.trace.server': 'off',
    });
    expect(props['eol.tree.groupBy'].enum).toEqual(['status', 'file', 'product']);
    expect(props['eol.trace.server'].enum).toEqual(['off', 'messages', 'verbose']);
  });
  it('declares a workspaceContains activation event for every detector glob, plus the config and the view', () => {
    // VS Code globs have no extglob, so `y?(a)ml` is spelled as a brace group.
    const vsGlob = (g: string) => g.replace(/y\?\(a\)ml/g, '{yml,yaml}');
    const globs = [...new Set(allDetectors.flatMap((d) => d.globs).map(vsGlob))];
    expect(globs.every((g) => !g.includes('?('))).toBe(true);
    expect(pkg.activationEvents).toEqual([...[...globs, '**/.eolrc.toml'].map((g) => `workspaceContains:${g}`), 'onView:eol.tree']);
    for (const g of ['**/Gemfile', '**/requirements*.txt', '**/serverless.{yml,yaml}', '**/.github/workflows/*.{yml,yaml}', '**/rust-toolchain.toml', '**/package.json', '**/.nvmrc']) {
      expect(pkg.activationEvents).toContain(`workspaceContains:${g}`);
    }
  });
  it('describes the tiers as the spec defines them', () => {
    const desc = Object.fromEntries(pkg.contributes.colors.map((c: { id: string; description: string }) => [c.id, c.description]));
    expect(desc).toEqual({
      'eol.redColor': 'End-of-life (expired) items',
      'eol.orangeColor': 'Items whose active support has ended (security fixes only)',
      'eol.yellowColor': 'Items whose security support ends soon',
      'eol.eossColor': 'Items on paid extended support only (standard support has ended)',
    });
    const props = pkg.contributes.configuration.properties;
    expect(props['eol.severity.yellow'].description).toBe('Diagnostic severity for items approaching end of life.');
    expect(props['eol.severity.orange'].description).toBe('Diagnostic severity for items whose active support has ended (security fixes only).');
  });
  it('restricts eol.serverPath to machine scope', () => {
    expect(pkg.contributes.configuration.properties['eol.serverPath'].scope).toBe('machine');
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
