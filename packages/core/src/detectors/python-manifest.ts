import { parse as parseToml } from 'smol-toml';
import type { Detector, Finding, SourceFile } from './types.js';
import { findOnLine } from './util/position.js';
import { lowerBound } from '../ranges.js';

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => !!v && typeof v === 'object' && !Array.isArray(v);

function sectionOf(line: string): string | undefined {
  const m = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
  return m ? m[1]!.replace(/\s*\.\s*/g, '.').replace(/"/g, '') : undefined;
}

function emit(file: SourceFile, name: string, spec: string, range: Finding['range'], runtime: boolean, context: string): Finding {
  const version = lowerBound(spec, 'pep440');
  const f: Finding = {
    detector: 'pyproject', ecosystem: runtime ? 'runtime' : 'pypi', name: runtime ? 'python' : name, rawVersion: spec,
    source: 'range', file: file.path, range, context,
  };
  if (runtime) f.product = 'python'; else f.optional = true;
  if (version !== undefined) f.version = version;
  return f;
}

/** PEP 508 requirement -> name and the version specifier text (markers and extras removed). */
function parseRequirement(s: string): { name: string; spec: string } | undefined {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?([^;@()]*)\)?\s*(?:;.*)?$/.exec(s);
  if (!m || !m[2]!.trim()) return undefined;
  return { name: m[1]!, spec: m[2]!.trim() };
}

export const pythonManifestDetectors: Detector[] = [{
  id: 'pyproject', globs: ['**/pyproject.toml'], examples: ['pyproject.toml'],
  detect(file) {
    let doc: Table;
    try { doc = parseToml(file.text) as Table; } catch { return []; }
    const all = file.text.split('\n').map((t) => (t.endsWith('\r') ? t.slice(0, -1) : t));
    const sections = all.map(sectionOf);
    // Line of the first `key =` inside the named table, searching from `from`.
    const keyLine = (section: string, key: string, from = 0): number => {
      let cur: string | undefined;
      const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^\\s*(?:"${esc}"|'${esc}'|${esc})\\s*=`);
      for (let i = 0; i < all.length; i++) {
        if (sections[i] !== undefined) cur = sections[i];
        else if (i >= from && cur === section && re.test(all[i]!)) return i;
      }
      return -1;
    };
    const out: Finding[] = [];
    const base = 'pyproject.toml';

    const project = isTable(doc.project) ? doc.project : {};
    const rp = project['requires-python'];
    if (typeof rp === 'string') {
      const l = keyLine('project', 'requires-python');
      const range = l >= 0 ? findOnLine(file.text, l, rp, all[l]!.indexOf('=')) : undefined;
      if (range) out.push(emit(file, 'python', rp, range, true, `${base} requires-python ${rp}`));
    }

    const requirementList = (section: string, key: string, list: unknown): void => {
      if (!Array.isArray(list)) return;
      let line = keyLine(section, key);
      if (line < 0) return;
      for (const item of list) {
        if (typeof item !== 'string') continue;
        const req = parseRequirement(item);
        if (!req) continue;
        for (let j = line; j < Math.min(all.length, line + 200); j++) {
          const at = all[j]!.indexOf(item, j === line ? all[j]!.indexOf('=') : 0);
          if (at === -1) continue;
          const specAt = at + item.indexOf(req.spec, item.indexOf(req.name) + req.name.length);
          const range = findOnLine(file.text, j, req.spec, specAt);
          if (range) out.push(emit(file, req.name, req.spec, range, false, `${base} ${key} ${item}`));
          line = j;
          break;
        }
      }
    };
    requirementList('project', 'dependencies', project.dependencies);
    if (isTable(project['optional-dependencies'])) {
      for (const [g, list] of Object.entries(project['optional-dependencies'])) requirementList('project.optional-dependencies', g, list);
    }
    if (isTable(doc['dependency-groups'])) {
      for (const [g, list] of Object.entries(doc['dependency-groups'])) requirementList('dependency-groups', g, list);
    }

    const poetry = isTable(doc.tool) && isTable(doc.tool.poetry) ? doc.tool.poetry : {};
    const poetryTables: [string, Table][] = [];
    if (isTable(poetry.dependencies)) poetryTables.push(['tool.poetry.dependencies', poetry.dependencies]);
    if (isTable(poetry['dev-dependencies'])) poetryTables.push(['tool.poetry.dev-dependencies', poetry['dev-dependencies']]);
    if (isTable(poetry.group)) {
      for (const [g, v] of Object.entries(poetry.group)) {
        if (isTable(v) && isTable(v.dependencies)) poetryTables.push([`tool.poetry.group.${g}.dependencies`, v.dependencies]);
      }
    }
    for (const [section, table] of poetryTables) {
      for (const [name, v] of Object.entries(table)) {
        const spec = typeof v === 'string' ? v : isTable(v) && typeof v.version === 'string' ? v.version : undefined;
        if (spec === undefined || spec === '*') continue;
        let range: Finding['range'] | undefined;
        const l = keyLine(section, name);
        if (l >= 0) range = findOnLine(file.text, l, spec, all[l]!.indexOf('='));
        else {
          const vl = keyLine(`${section}.${name}`, 'version');
          if (vl >= 0) range = findOnLine(file.text, vl, spec, all[vl]!.indexOf('='));
        }
        if (!range) continue;
        const isPython = name.toLowerCase() === 'python' && section === 'tool.poetry.dependencies';
        out.push(emit(file, name, spec, range, isPython, isPython ? `${base} python ${spec}` : `${base} ${name} ${spec}`));
      }
    }
    return out;
  },
}];
