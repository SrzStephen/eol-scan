import aliasData from './aliases.json' with { type: 'json' };
import type { Ecosystem, Product, RawCatalogFile } from './types.js';

export interface Catalog {
  schemaVersion: string; generatedAt: string;
  get(name: string): Product | undefined;
  resolve(ecosystem: Ecosystem, name: string): Product | undefined;
  codenames(product: string): Record<string, string>;
  all(): Product[];
}

const aliases = aliasData as unknown as Record<string, Record<string, string> | Record<string, Record<string, string>>>;

/** purl type → scannable Ecosystem; null = recognised but not a dependency ecosystem we scan (OS packages, installers, SCM). */
export const PURL_TYPE_ECOSYSTEM: Record<string, Ecosystem | null> = {
  npm: 'npm', pypi: 'pypi', gem: 'gem', composer: 'composer', maven: 'maven', nuget: 'nuget', golang: 'golang', docker: 'docker',
  oci: null, github: null, generic: null, swid: null,
  deb: null, rpm: null, apk: null, alpm: null,
  brew: null, chocolatey: null, scoop: null, winget: null,
};

/** 'pkg:<type>/<namespace/name>': lower-cased, %40 decoded, qualifiers/version/subpath stripped, docker 'library/' removed. */
export function normalisePurl(purl: string): string {
  let s = purl.trim().replace(/^pkg:\/*/i, '');
  s = s.split('#')[0]!.split('?')[0]!;
  const slash = s.indexOf('/');
  const type = (slash < 0 ? s : s.slice(0, slash)).toLowerCase();
  let rest = slash < 0 ? '' : s.slice(slash + 1);
  try { rest = decodeURIComponent(rest); } catch { rest = rest.replace(/%40/gi, '@'); }
  const at = rest.lastIndexOf('@');
  if (at > 0) rest = rest.slice(0, at); // version; a leading scope '@' (index 0) is kept
  rest = rest.toLowerCase();
  if (type === 'docker' && rest.startsWith('library/')) rest = rest.slice('library/'.length);
  return `pkg:${type}/${rest}`;
}

function aliasTable(eco: string): Record<string, string> {
  return (aliases[eco] ?? {}) as Record<string, string>;
}

export function buildCatalog(raw: RawCatalogFile): Catalog {
  const products = raw.result;
  const byName = new Map<string, Product>();
  const byPurl = new Map<string, Product>();
  for (const p of products) {
    byName.set(p.name, p);
    for (const id of p.identifiers) {
      if (id.type !== 'purl') continue;
      const key = normalisePurl(id.id);
      if (!byPurl.has(key)) byPurl.set(key, p);
    }
  }
  const get = (name: string) => byName.get(name);
  return {
    schemaVersion: raw.schema_version,
    generatedAt: raw.generated_at,
    get,
    resolve(ecosystem, name) {
      let n = name;
      if (ecosystem === 'docker') n = n.replace(/^(index\.)?docker\.io\//, '').replace(/^library\//, '');
      const viaPurl = byPurl.get(normalisePurl(`pkg:${ecosystem}/${n}`));
      if (viaPurl) return viaPurl;
      const table = aliasTable(ecosystem);
      const target = table[n] ?? table[n.toLowerCase()];
      if (target) return get(target);
      if (ecosystem === 'runtime') return get(n) ?? get(n.toLowerCase());
      return undefined;
    },
    codenames(product) {
      const c = (aliases['codenames'] as Record<string, Record<string, string>>)[product];
      return c ? { ...c } : {};
    },
    all: () => products.slice(),
  };
}
