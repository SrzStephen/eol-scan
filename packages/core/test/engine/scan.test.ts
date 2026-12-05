import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, type Catalog } from '../../src/catalog.js';
import { matchIgnore } from '../../src/config/ignore.js';
import { DEFAULT_CONFIG, parseConfig } from '../../src/config/load.js';
import { allDetectors, type Detector, type Finding } from '../../src/detectors/index.js';
import { collectFiles } from '../../src/engine/collect.js';
import { scan } from '../../src/engine/scan.js';
import type { RawCatalogFile } from '../../src/types.js';
import { scanFiles } from '../detectors/scan-helper.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = (n: string) => resolve(here, '../fixtures/repos', n);
const T = '2026-10-19';
const pos = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 1 } });

let cat: Catalog;
beforeAll(() => {
  cat = buildCatalog(JSON.parse(readFileSync(resolve(here, '../fixtures/catalog.json'), 'utf8')) as RawCatalogFile);
});

type Row = Partial<Finding> & { file: string };
function fakeDetectors(rows: Row[]): { root: string; detectors: Detector[] } {
  const root = mkdtempSync(join(tmpdir(), 'eol-fake-'));
  for (const r of rows) {
    mkdirSync(dirname(join(root, r.file)), { recursive: true });
    writeFileSync(join(root, r.file), 'x\n');
  }
  const d: Detector = {
    id: 'fake', globs: rows.map(r => r.file), examples: rows.map(r => r.file),
    detect: (f) => rows.filter(r => r.file === f.path).map(r => ({
      detector: 'fake', ecosystem: 'runtime', name: r.product ?? 'n', rawVersion: r.version ?? '', range: pos(0), context: 'ctx',
      source: 'versionfile', ...r,
    }) as Finding),
  };
  return { root, detectors: [d] };
}
const run = (rows: Row[]) => {
  const f = fakeDetectors(rows);
  return scan({ root: f.root, detectors: f.detectors, config: DEFAULT_CONFIG, catalog: cat, today: T });
};

describe('scan', () => {
  it('end-to-end on a fixture repo', async () => {
    const r = await scan({ root: repo('basic'), config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items.map(i => [i.file, i.product, i.cycle, i.tier])).toEqual([
      ['.nvmrc', 'nodejs', '16', 'red'], ['.python-version', 'python', '3.13', 'orange']]);
    expect(r.items[0]!.link).toBe('https://endoflife.date/nodejs');
    expect(r.items[0]!.latestPatch).toBe('16.20.2');
    expect(r.items[0]!.id).toBe('.nvmrc:0:nodejs:16');
  });
  it('precedence: version file beats range in the same directory', async () => {
    const r = await run([
      { file: 'package.json', product: 'nodejs', version: '14.0.0', source: 'range' },
      { file: '.nvmrc', product: 'nodejs', version: '22', source: 'versionfile' }]);
    expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
  });
  it('precedence: lock beats versionfile; image findings always kept', async () => {
    const r = await run([
      { file: 'a.lock', product: 'nodejs', version: '20.1.0', source: 'lock' },
      { file: '.nvmrc', product: 'nodejs', version: '22', source: 'versionfile' },
      { file: 'Dockerfile', product: 'nodejs', version: '18', source: 'image' }]);
    expect(r.items.map(i => i.file)).toEqual(['Dockerfile', 'a.lock']);
  });
  it('precedence is per directory', async () => {
    const r = await run([
      { file: '.nvmrc', product: 'nodejs', version: '22', source: 'versionfile' },
      { file: 'packages/api/package.json', product: 'nodejs', version: '16.0.0', source: 'range' }]);
    expect(r.items.map(i => [i.file, i.tier])).toEqual([['.nvmrc', 'orange'], ['packages/api/package.json', 'red']]);
  });
  it('optional findings for untracked products are dropped; non-optional become unknown', async () => {
    const r = await run([
      { file: 'package-lock.json', ecosystem: 'npm', name: 'left-pad', version: '1.3.0', source: 'lock', optional: true },
      { file: 'Dockerfile', ecosystem: 'docker', name: 'myco/app', version: '1.0', source: 'image' }]);
    expect(r.items.map(i => [i.name, i.tier])).toEqual([['myco/app', 'unknown']]);
    expect(r.items[0]!.message).toBe('myco/app is not tracked by endoflife.date (ctx).');
  });
  it('known product with unmatched version is unknown with the could-not-match message', async () => {
    const r = await run([{ file: '.nvmrc', product: 'nodejs', version: '999' }]);
    expect(r.items[0]!.tier).toBe('unknown');
    expect(r.items[0]!.message).toBe('Could not match nodejs 999 to an endoflife.date release (ctx).');
  });
  it('detector failure is isolated', async () => {
    const boom: Detector = { id: 'boom', globs: ['**/bad.yml'], examples: ['bad.yml'], detect: () => { throw new Error('bad yaml at 3:1'); } };
    const r = await scan({ root: repo('mixed'), config: DEFAULT_CONFIG, catalog: cat, today: T, detectors: [...allDetectors, boom] });
    expect(r.errors).toEqual([{ file: 'bad.yml', message: 'bad yaml at 3:1' }]);
    expect(r.items.length).toBeGreaterThan(0);
  });
  it('config ignore marks item, keeps it in inventory', async () => {
    const config = parseConfig('[[ignore]]\nproduct = "nodejs"\ncycle = "16"\nreason = "x"\nuntil = 2027-01-01\n', 'x').config;
    const r = await scan({ root: repo('basic'), config, catalog: cat, today: T });
    expect(r.items[0]!.ignoredBy).toEqual({ kind: 'config', index: 0, line: 0, hasReason: true });
    expect(r.items[1]!.ignoredBy).toBeUndefined();
  });
  it('inline ignore marks item', async () => {
    const f = fakeDetectors([{ file: '.nvmrc', product: 'nodejs', version: '16' }]);
    writeFileSync(join(f.root, '.nvmrc'), '16 # eol-ignore\n');
    const r = await scan({ root: f.root, detectors: f.detectors, config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items[0]!.ignoredBy).toEqual({ kind: 'inline' });
  });
  it('does not retain collected file text after its detectors ran (only ctx.readFile reads are cached)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-cache-'));
    writeFileSync(join(root, 'a.src'), 'old\n');
    writeFileSync(join(root, 'b.src'), 'x\n');
    writeFileSync(join(root, 'inc.txt'), 'inc\n');
    const seen: (string | undefined)[] = [];
    const d: Detector = {
      id: 'probe', globs: ['*.src'], examples: ['a.src'],
      detect: (f, ctx) => {
        ctx?.readFile?.('inc.txt');
        if (f.path === 'a.src') writeFileSync(join(root, 'a.src'), 'new\n');
        else seen.push(ctx?.readFile?.('a.src'));
        return [];
      },
    };
    const r = await scan({ root, detectors: [d], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(seen).toEqual(['new\n']); // a.src's collected text was released, so the later read hits disk
    expect(r.watch).toEqual(['inc.txt']);
  });
  it.skipIf(process.platform === 'win32')('ctx.readFile / listDir do not follow symlinks out of the root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'eol-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'SECRET\n');
    const root = mkdtempSync(join(tmpdir(), 'eol-root-'));
    writeFileSync(join(root, 'a.src'), 'x\n');
    writeFileSync(join(root, 'ok.txt'), 'ok\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    symlinkSync(outside, join(root, 'linkdir'));
    const got: unknown[] = [];
    const d: Detector = {
      id: 'probe', globs: ['*.src'], examples: ['a.src'],
      detect: (_f, ctx) => {
        got.push(ctx?.readFile?.('link.txt'), ctx?.readFile?.('linkdir/secret.txt'), ctx?.listDir?.('linkdir'), ctx?.readFile?.('ok.txt'));
        return [];
      },
    };
    await scan({ root, detectors: [d], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(got).toEqual([undefined, undefined, [], 'ok\n']);
  });
  it('inline ignore still works for findings anchored in an earlier-processed file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-cache-'));
    writeFileSync(join(root, 'a.src'), '16 # eol-ignore\n');
    writeFileSync(join(root, 'b.src'), 'x\n');
    const d: Detector = {
      id: 'probe', globs: ['*.src'], examples: ['a.src'],
      detect: (f) => f.path !== 'b.src' ? [] : [{
        detector: 'probe', ecosystem: 'runtime', name: 'nodejs', product: 'nodejs', version: '16', rawVersion: '16', range: pos(0), context: 'c',
        source: 'versionfile', file: 'b.src', anchor: { file: 'a.src', range: pos(0) },
      } as Finding],
    };
    const r = await scan({ root, detectors: [d], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items[0]!.ignoredBy).toEqual({ kind: 'inline' });
  });
  it('files option restricts scan and skips files no detector handles', async () => {
    const r = await scan({ root: repo('basic'), files: ['.nvmrc', 'README.md'], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
  });
  it('files option: absolute path inside root is found', async () => {
    const r = await scan({ root: repo('basic'), files: [join(repo('basic'), '.nvmrc')], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
    expect(r.errors).toEqual([]);
  });
  it('files option: .. path resolving inside root is found', async () => {
    const r = await scan({ root: repo('basic'), files: ['node_modules/../.nvmrc'], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
  });
  it('files option: path outside root yields a ScanError and no finding', async () => {
    const outside = join(repo('mixed'), '.nvmrc');
    const r = await scan({ root: repo('basic'), files: [outside, '../mixed/.nvmrc'], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.items).toEqual([]);
    expect(r.errors.map(e => e.file)).toEqual([outside, '../mixed/.nvmrc']);
  });
  it('exclude globs from config apply', async () => {
    const config = parseConfig('exclude = ["skip/**"]\n', 'x').config;
    const r = await scan({ root: repo('excl'), config, catalog: cat, today: T });
    expect(r.items.map(i => i.file)).toEqual(['.nvmrc']);
    const all = await scan({ root: repo('excl'), config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(all.items.map(i => i.file)).toEqual(['.nvmrc', 'skip/.nvmrc']);
  });
  it('default excludes apply to explicit files too', async () => {
    const c = await collectFiles(repo('basic'), allDetectors, DEFAULT_CONFIG, ['node_modules/x/.nvmrc', '.nvmrc']);
    expect(c.map(x => x.path)).toEqual(['.nvmrc']);
  });
  it('default excludes cover terraform, target, build, venv, tox and bower directories', async () => {
    const paths = ['.terraform/modules/x/.nvmrc', 'a/target/.nvmrc', 'build/.nvmrc', 'venv/.nvmrc', '.tox/py/.nvmrc', 'bower_components/b/.nvmrc', 'ok/.nvmrc'];
    const root = mkdtempSync(join(tmpdir(), 'eol-excl-'));
    for (const p of paths) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), '14\n'); }
    const c = await collectFiles(root, allDetectors, DEFAULT_CONFIG);
    expect(c.map(x => x.path)).toEqual(['ok/.nvmrc']);
    const e = await collectFiles(root, allDetectors, DEFAULT_CONFIG, paths);
    expect(e.map(x => x.path)).toEqual(['ok/.nvmrc']);
  });
  describe('respect_gitignore', () => {
    const mk = (): string => {
      const root = mkdtempSync(join(tmpdir(), 'eol-gi-'));
      for (const p of ['.nvmrc', 'gen/.nvmrc', 'sub/.nvmrc', 'sub/local/.nvmrc', 'keep/.nvmrc', 'x.tfstate']) {
        mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), '14\n');
      }
      writeFileSync(join(root, '.gitignore'), '# c\n/gen/\n*.tfstate\n');
      writeFileSync(join(root, 'sub/.gitignore'), 'local/\n');
      return root;
    };
    it('default does not apply .gitignore', async () => {
      const c = await collectFiles(mk(), allDetectors, DEFAULT_CONFIG);
      expect(c.map(x => x.path)).toEqual(['.nvmrc', 'gen/.nvmrc', 'keep/.nvmrc', 'sub/.nvmrc', 'sub/local/.nvmrc', 'x.tfstate']);
    });
    it('true skips ignored files, nested .gitignore included', async () => {
      const config = { ...DEFAULT_CONFIG, respectGitignore: true };
      const c = await collectFiles(mk(), allDetectors, config);
      expect(c.map(x => x.path)).toEqual(['.nvmrc', 'keep/.nvmrc', 'sub/.nvmrc']);
      const e = await collectFiles(mk(), allDetectors, config, ['gen/.nvmrc', 'sub/.nvmrc']);
      expect(e.map(x => x.path)).toEqual(['sub/.nvmrc']);
    });
  });
  it('reports every file detectors read beyond the collected ones, even when it yields no finding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-gl-'));
    writeFileSync(join(root, '.gitlab-ci.yml'), 'include:\n  - local: pipelines/quiet.gitlab\n');
    mkdirSync(join(root, 'pipelines'));
    writeFileSync(join(root, 'pipelines/quiet.gitlab'), 'job:\n  script: [echo]\n');
    const r = await scan({ root, config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.watch).toEqual(expect.arrayContaining(['pipelines/quiet.gitlab']));
    expect(r.watch).not.toContain('.gitlab-ci.yml');
  });
  it('items sorted by anchorFile then line', async () => {
    const r = await run([
      { file: 'b/x', product: 'nodejs', version: '16', source: 'image', range: pos(5) },
      { file: 'a/y', product: 'nodejs', version: '18', source: 'image', range: pos(9) },
      { file: 'a/y', product: 'python', version: '3.13', source: 'image', range: pos(2) }]);
    expect(r.items.map(i => [i.file, i.range.start.line])).toEqual([['a/y', 2], ['a/y', 9], ['b/x', 5]]);
  });
  it('identical (file, range, product, version) findings are collapsed so ids are unique', async () => {
    const r = await run([
      { file: 'Dockerfile', product: 'nodejs', version: '16', source: 'image' },
      { file: 'Dockerfile', product: 'nodejs', version: '16', source: 'image', context: 'other' },
      { file: 'Dockerfile', product: 'nodejs', version: '18', source: 'image' }]);
    expect(r.items.map(i => i.id)).toEqual(['Dockerfile:0:nodejs:16', 'Dockerfile:0:nodejs:18']);
  });
  it('distinct findings on one line with the same product and version get unique ids', async () => {
    const at = (c: number) => ({ start: { line: 0, character: c }, end: { line: 0, character: c + 4 } });
    const r = await run([
      { file: 'Dockerfile', product: 'nodejs', version: '16', source: 'image', range: at(2) },
      { file: 'Dockerfile', product: 'nodejs', version: '16', source: 'image', range: at(10) },
      { file: 'Dockerfile', product: 'nodejs', version: '18', source: 'image', range: at(20) }]);
    expect(r.items.map(i => i.id)).toEqual(['Dockerfile:0:nodejs:16:2', 'Dockerfile:0:nodejs:16:10', 'Dockerfile:0:nodejs:18']);
  });
  it('gitlab flow-style includes on one line keep both hints with unique ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-gl-'));
    writeFileSync(join(root, '.gitlab-ci.yml'), 'include: [{project: a, file: x.yml}, {project: a, file: y.yml}]\nj:\n  services: [postgres:13, postgres:13]\n');
    const r = await scan({ root, config: DEFAULT_CONFIG, catalog: cat, today: T });
    const ids = r.items.map(i => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(r.items.filter(i => i.name === 'gitlab include')).toHaveLength(2);
    expect(r.items.filter(i => i.name === 'postgres')).toHaveLength(2);
  });
  it('readFile refuses paths outside the root', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'eol-outer-'));
    const root = join(outer, 'root');
    mkdirSync(root);
    writeFileSync(join(outer, 'secret.txt'), 'x\n');
    writeFileSync(join(root, 'probe.txt'), 'x\n');
    const seen: (string | undefined)[] = [];
    const d: Detector = { id: 'probe', globs: ['probe.txt'], examples: ['probe.txt'], detect: (_f, ctx) => {
      seen.push(ctx.readFile('../secret.txt'), ctx.readFile(join(outer, 'secret.txt')), ctx.readFile('probe.txt'));
      return [];
    } };
    await scan({ root, detectors: [d], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(seen).toEqual([undefined, undefined, 'x\n']);
  });
  it('gitlab includes outside the root become scan warnings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-gl-'));
    writeFileSync(join(root, '.gitlab-ci.yml'), 'include:\n  - local: ../../x.yml\nj:\n  image: node:16\n');
    const r = await scan({ root, config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.errors).toEqual([{ file: '.gitlab-ci.yml', message: 'include ../../x.yml resolves outside the repository; not scanned' }]);
    expect(r.items.map(i => i.name)).toEqual(['node']);
  });
  it('anchor defaults to file and range', async () => {
    const r = await run([{ file: '.nvmrc', product: 'nodejs', version: '16', range: pos(3) }]);
    expect(r.items[0]!.anchorFile).toBe('.nvmrc');
    expect(r.items[0]!.anchorRange).toEqual(pos(3));
  });
});

describe('scan dedupe and watch', () => {
  it('findings sharing one written value but used from different places stay separate', async () => {
    const r = await scanFiles({ 'main.tf': [
      'variable "rt" {\n  default = "python3.8"\n}',
      'resource "aws_lambda_function" "a" {\n  runtime = var.rt\n}',
      'resource "aws_lambda_function" "b" {\n  runtime = var.rt\n}',
    ].join('\n') });
    const items = r.items.filter(i => i.product === 'aws-lambda');
    expect(items).toHaveLength(2);
    expect(new Set(items.map(i => i.anchorRange.start.line))).toEqual(new Set([4, 7]));
    expect(new Set(items.map(i => i.id)).size).toBe(2);
  });

  const gitlab = { '.gitlab-ci.yml': 'include:\n  - local: ci/build.yml\n  - local: ../shared/ci.yml\njob:\n  image: node:14\n  script: [x]\n' };

  it('watches missing include targets', async () => {
    const r = await scanFiles(gitlab);
    expect(r.watch).toContain('ci/build.yml');
  });

  it('never watches missing paths outside the root', async () => {
    const r = await scanFiles(gitlab);
    expect((r.watch ?? []).some(w => w.startsWith('..'))).toBe(false);
  });

  it('watch keeps in-root lookups and drops outside-root ones (stub detector)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eol-watch-'));
    writeFileSync(join(root, 'a.txt'), 'x\n');
    const stub: Detector = {
      id: 'stub', globs: ['a.txt'], examples: ['a.txt'],
      detect: (_f, ctx) => { ctx.readFile('../outside.yml'); ctx.readFile('inside-missing.yml'); return []; },
    };
    const r = await scan({ root, detectors: [stub], config: DEFAULT_CONFIG, catalog: cat, today: T });
    expect(r.watch).toContain('inside-missing.yml');
    expect((r.watch ?? []).some(w => w.startsWith('..'))).toBe(false);
  });
});

describe('matchIgnore with cached matchers', () => {
  it('is behaviour-identical across repeated calls (cache itself not observable without mocks)', () => {
    const rules = [{ file: 'a/**/*.yml', index: 0, line: 0 }];
    for (let i = 0; i < 3; i++) {
      expect(matchIgnore({ file: 'a/b/c.yml' }, rules, T)).toBe(rules[0]);
      expect(matchIgnore({ file: 'z/c.yml' }, rules, T)).toBeUndefined();
    }
  });
});
