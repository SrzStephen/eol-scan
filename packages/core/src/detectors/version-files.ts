import { parse as parseToml } from 'smol-toml';
import aliasData from '../aliases.json' with { type: 'json' };
import type { Detector, Finding, SourceFile } from './types.js';
import { findOnLine, rangeAt } from './util/position.js';

const runtimeAliases: Record<string, string> = aliasData.runtime;
const javaVendors: Record<string, string> = aliasData.javaVendors;
const DEFAULT_JAVA = 'eclipse-temurin';
const LTS: Record<string, string> = {
  argon: '4', boron: '6', carbon: '8', dubnium: '10', erbium: '12', fermium: '14',
  gallium: '16', hydrogen: '18', iron: '20', jod: '22', krypton: '24',
};

interface Line { n: number; start: number; text: string }

function lines(text: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  let n = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const stop = end > start && text[end - 1] === '\r' ? end - 1 : end;
    out.push({ n, start, text: text.slice(start, stop) });
    start = end + 1;
    n++;
  }
  return out;
}

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

function make(d: string, file: SourceFile, product: string | undefined, name: string, raw: string,
  version: string | undefined, range: Finding['range'], context: string): Finding {
  const f: Finding = { detector: d, ecosystem: 'runtime', name, rawVersion: raw, source: 'versionfile', file: file.path, range, context };
  if (product) f.product = product; else f.optional = true;
  if (version !== undefined) f.version = version;
  return f;
}

/** Detector for files whose first meaningful line is a single version token. */
export function firstToken(id: string, names: string[], product: string,
  normalise: (tok: string) => string | undefined): Detector {
  return {
    id, globs: names.map((n) => `**/${n}`), examples: names,
    detect(file) {
      for (const l of lines(file.text)) {
        const m = /^(\s*)(\S+)/.exec(l.text);
        if (!m || m[2]!.startsWith('#')) continue;
        const tok = m[2]!;
        const version = normalise(tok);
        if (version === undefined) return [];
        const s = l.start + m[1]!.length;
        return [make(id, file, product, product, tok, version, rangeAt(file.text, s, s + tok.length), `${baseName(file.path)} ${tok}`)];
      }
      return [];
    },
  };
}

const numeric = (t: string): string | undefined => (/^\d/.test(t) ? t : undefined);

const nvmrc = firstToken('nvmrc', ['.nvmrc', '.node-version'], 'nodejs', (t) => {
  const lts = /^lts\/(\w+)$/i.exec(t);
  if (lts) return LTS[lts[1]!.toLowerCase()];
  const v = t.replace(/^v/i, '');
  return /^\d/.test(v) ? v : undefined;
});
const pythonVersion = firstToken('python-version', ['.python-version'], 'python', numeric);
const rubyVersion = firstToken('ruby-version', ['.ruby-version'], 'ruby', (t) => numeric(t.replace(/^ruby-/, '')));
const javaVersion = firstToken('java-version', ['.java-version'], DEFAULT_JAVA, numeric);

function javaProduct(value: string): { product: string; version: string } {
  // asdf style "temurin-17.0.9" (vendor prefix) or sdkman style "17.0.9-tem" (vendor suffix)
  const pre = /^([a-z]+)-(.+)$/i.exec(value);
  if (pre && javaVendors[pre[1]!.toLowerCase()]) return { product: javaVendors[pre[1]!.toLowerCase()]!, version: pre[2]! };
  const suf = /^(\d[^-]*)-(.+)$/.exec(value);
  if (suf) return { product: javaVendors[suf[2]!.toLowerCase()] ?? DEFAULT_JAVA, version: suf[1]! };
  return { product: DEFAULT_JAVA, version: value };
}

function toolFinding(id: string, file: SourceFile, tool: string, value: string, range: Finding['range'], context: string): Finding {
  let product: string | undefined = runtimeAliases[tool.toLowerCase()];
  let version = value;
  if (tool.toLowerCase() === 'java') ({ product, version } = javaProduct(value));
  else if (product === 'nodejs') version = value.replace(/^v/i, '');
  return make(id, file, product, product ?? tool, value, version, range, context);
}

const toolVersions: Detector = {
  id: 'tool-versions', globs: ['**/.tool-versions'], examples: ['.tool-versions'],
  detect(file) {
    const out: Finding[] = [];
    for (const l of lines(file.text)) {
      const m = /^(\s*)(\S+)\s+(\S+)/.exec(l.text);
      if (!m || m[2]!.startsWith('#')) continue;
      const value = m[3]!;
      if (value === 'system' || value.includes(':')) continue;
      const s = l.start + l.text.indexOf(value, m[1]!.length + m[2]!.length);
      out.push(toolFinding('tool-versions', file, m[2]!, value, rangeAt(file.text, s, s + value.length), `.tool-versions ${m[2]} ${value}`));
    }
    return out;
  },
};

function tomlTools(file: SourceFile): Record<string, unknown> {
  try {
    const t = parseToml(file.text) as { tools?: Record<string, unknown> };
    return t.tools && typeof t.tools === 'object' ? t.tools : {};
  } catch {
    return {};
  }
}

const mise: Detector = {
  id: 'mise', globs: ['**/mise.toml', '**/.mise.toml'], examples: ['mise.toml', '.mise.toml'],
  detect(file) {
    const tools = tomlTools(file);
    const all = lines(file.text);
    const out: Finding[] = [];
    let inTools = false;
    for (let i = 0; i < all.length; i++) {
      const l = all[i]!;
      const sec = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(l.text);
      if (sec) { inTools = sec[1]!.trim() === 'tools'; continue; }
      const km = inTools ? /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*=/.exec(l.text) : null;
      if (!km) continue;
      const tool = km[1] ?? km[2] ?? km[3]!;
      let v: unknown = tools[tool];
      if (Array.isArray(v)) v = v[0];
      if (v && typeof v === 'object') v = (v as { version?: unknown }).version;
      if (typeof v !== 'string' || !v || v === 'latest') continue;
      let range;
      for (let j = i; j < Math.min(all.length, i + 10) && !range; j++) {
        range = findOnLine(file.text, j, v, j === i ? l.text.indexOf('=') : 0);
      }
      if (!range) continue;
      out.push(toolFinding('mise', file, tool, v, range, `${baseName(file.path)} ${tool} ${v}`));
    }
    return out;
  },
};

const sdkmanrc: Detector = {
  id: 'sdkmanrc', globs: ['**/.sdkmanrc'], examples: ['.sdkmanrc'],
  detect(file) {
    const out: Finding[] = [];
    for (const l of lines(file.text)) {
      const m = /^\s*java\s*=\s*(\S+)/.exec(l.text);
      if (!m) continue;
      const value = m[1]!;
      const { product, version } = javaProduct(value);
      const s = l.start + l.text.indexOf(value, l.text.indexOf('='));
      out.push(make('sdkmanrc', file, product, product, value, version, rangeAt(file.text, s, s + value.length), `.sdkmanrc java ${value}`));
    }
    return out;
  },
};

const CHANNEL = /^\d+\.\d+(\.\d+)?$/;

const rustToolchain: Detector = {
  id: 'rust-toolchain', globs: ['**/rust-toolchain', '**/rust-toolchain.toml'], examples: ['rust-toolchain', 'rust-toolchain.toml'],
  detect(file) {
    const name = baseName(file.path);
    const all = lines(file.text);
    const isToml = name.endsWith('.toml') || all.some((l) => /^\s*\[toolchain\]/.test(l.text));
    if (!isToml) {
      const l = all.find((x) => x.text.trim() && !x.text.trim().startsWith('#'));
      if (!l) return [];
      const tok = l.text.trim();
      if (!CHANNEL.test(tok)) return [];
      const s = l.start + l.text.indexOf(tok);
      return [make('rust-toolchain', file, 'rust', 'rust', tok, tok, rangeAt(file.text, s, s + tok.length), `${name} ${tok}`)];
    }
    let channel: unknown;
    try { channel = (parseToml(file.text) as { toolchain?: { channel?: unknown } }).toolchain?.channel; } catch { return []; }
    if (typeof channel !== 'string' || !CHANNEL.test(channel)) return [];
    const l = all.find((x) => /^\s*channel\s*=/.test(x.text));
    const range = l && findOnLine(file.text, l.n, channel);
    if (!range) return [];
    return [make('rust-toolchain', file, 'rust', 'rust', channel, channel, range, `${name} channel ${channel}`)];
  },
};

const globalJson: Detector = {
  id: 'global-json', globs: ['**/global.json'], examples: ['global.json'],
  detect(file) {
    let version: unknown;
    try { version = (JSON.parse(file.text) as { sdk?: { version?: unknown } }).sdk?.version; } catch { return []; }
    if (typeof version !== 'string' || !/^\d/.test(version)) return [];
    const sdkAt = Math.max(file.text.indexOf('"sdk"'), 0);
    const key = file.text.indexOf('"version"', sdkAt);
    const at = key === -1 ? -1 : file.text.indexOf(`"${version}"`, key);
    if (at === -1) return [];
    return [make('global-json', file, 'dotnet', 'dotnet', version, version, rangeAt(file.text, at + 1, at + 1 + version.length), `global.json sdk.version ${version}`)];
  },
};

const goMod: Detector = {
  id: 'go-mod', globs: ['**/go.mod'], examples: ['go.mod'],
  detect(file) {
    const out: Finding[] = [];
    for (const l of lines(file.text)) {
      const g = /^(\s*go\s+)(\d+\.\d+(?:\.\d+)?)(?=\s|$)/.exec(l.text);
      const t = g ? null : /^(\s*toolchain\s+go)(\d+\.\d+(?:\.\d+)?)(?=\s|$)/.exec(l.text);
      const m = g ?? t;
      if (!m) continue;
      const s = l.start + m[1]!.length;
      const ctx = g ? `go.mod go ${m[2]}` : `go.mod toolchain go${m[2]}`;
      out.push(make('go-mod', file, 'go', 'go', m[2]!, m[2]!, rangeAt(file.text, s, s + m[2]!.length), ctx));
    }
    return out;
  },
};

export const versionFileDetectors: Detector[] = [
  nvmrc, pythonVersion, rubyVersion, javaVersion, toolVersions, mise, sdkmanrc, rustToolchain, globalJson, goMod,
];
