import { parseTree } from 'jsonc-parser';
import YAML from 'yaml';
import { modelFinding } from './ai-models.js';
import type { Detector, Finding, SourceFile } from './types.js';
import { parseYamlDoc, walkPairs } from './util/yaml.js';

// Spec section 9.3: model ids in AI config files. Unlike source scanning these are always on.

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Each line's text (without \r) and its offset. */
function eachLine(text: string, visit: (line: string, at: number) => void): void {
  let at = 0;
  for (const line of text.split('\n')) {
    visit(line.replace(/\r$/, ''), at);
    at += line.length + 1;
  }
}

/** A `key = value` line value: quotes stripped, or an unquoted value up to a ` #` comment. Offsets are of the value text. */
function lineValue(line: string, from: number): { value: string; start: number } | undefined {
  const rest = line.slice(from);
  const lead = rest.length - rest.trimStart().length;
  const s = from + lead;
  const q = line[s];
  if (q === '"' || q === "'") {
    const e = line.indexOf(q, s + 1);
    return e === -1 ? undefined : { value: line.slice(s + 1, e), start: s + 1 };
  }
  const value = line.slice(s).replace(/\s+#.*$/, '').trimEnd();
  return value ? { value, start: s } : undefined;
}

function push(out: Finding[], f: Finding | undefined): void {
  if (f) out.push(f);
}

/** Findings for YAML string scalars; `strip` removes a format-specific prefix (promptfoo provider ids) before matching. */
function yamlFinding(detector: string, file: SourceFile, node: YAML.Node, key: string, strip?: RegExp): Finding | undefined {
  if (!YAML.isScalar(node) || typeof node.value !== 'string' || !node.range) return undefined;
  const quoted = node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE';
  const start = node.range[0] + (quoted ? 1 : 0);
  const end = node.range[1] - (quoted ? 1 : 0);
  const value = strip ? node.value.replace(strip, '') : node.value;
  return modelFinding(detector, file, value, start, end, 'versionfile', `${baseName(file.path)} ${key}: ${node.value}`);
}

function yamlDocs(file: SourceFile): YAML.Document.Parsed[] {
  try { return parseYamlDoc(file.text); } catch { return []; }
}

const env: Detector = {
  id: 'ai-env', globs: ['**/.env*'], examples: ['.env', 'svc/.env.local'],
  detect(file) {
    const out: Finding[] = [];
    eachLine(file.text, (line, at) => {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*_MODEL|MODEL_NAME)\s*=/i.exec(line);
      const v = m && lineValue(line, m[0].length);
      if (!v) return;
      push(out, modelFinding('ai-env', file, v.value, at + v.start, at + v.start + v.value.length, 'versionfile', `${baseName(file.path)} ${m[1]}=${v.value}`));
    });
    return out;
  },
};

const litellm: Detector = {
  id: 'ai-litellm', globs: ['**/config.yaml'], examples: ['config.yaml', 'litellm/config.yaml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of yamlDocs(file)) {
      const list = doc.get('model_list', true);
      if (!YAML.isSeq(list)) continue;
      for (const item of list.items) {
        const params = YAML.isMap(item) ? item.get('litellm_params', true) : undefined;
        const model = YAML.isMap(params) ? params.get('model', true) : undefined;
        if (YAML.isNode(model)) push(out, yamlFinding('ai-litellm', file, model, 'litellm_params.model'));
      }
    }
    return out;
  },
};

const SPRING_KEY = /^spring\.ai\.(?:openai|anthropic)\.chat\.options\.model$/;

const springYaml: Detector = {
  id: 'ai-spring', globs: ['**/application*.y?(a)ml'], examples: ['src/main/resources/application.yml', 'application-prod.yaml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of yamlDocs(file)) {
      walkPairs(doc, (path, node) => {
        const key = path.join('.');
        if (SPRING_KEY.test(key)) push(out, yamlFinding('ai-spring', file, node, key));
      });
    }
    return out;
  },
};

const springProperties: Detector = {
  id: 'ai-spring-properties', globs: ['**/application*.properties'], examples: ['src/main/resources/application.properties', 'application-prod.properties'],
  detect(file) {
    const out: Finding[] = [];
    eachLine(file.text, (line, at) => {
      const m = /^\s*([\w.-]+)\s*[=:]\s*/.exec(line);
      if (!m || !SPRING_KEY.test(m[1]!)) return;
      const value = line.slice(m[0].length).trimEnd();
      if (value) push(out, modelFinding('ai-spring-properties', file, value, at + m[0].length, at + m[0].length + value.length, 'versionfile', `${baseName(file.path)} ${m[1]}=${value}`));
    });
    return out;
  },
};

const claudeSettings: Detector = {
  id: 'ai-claude-settings', globs: ['**/.claude/settings.json'], examples: ['.claude/settings.json'],
  detect(file) {
    const root = parseTree(file.text);
    const node = root?.type === 'object' ? root.children?.find((p) => p.children?.[0]?.value === 'model')?.children?.[1] : undefined;
    if (!node || node.type !== 'string') return [];
    const f = modelFinding('ai-claude-settings', file, node.value as string, node.offset + 1, node.offset + node.length - 1, 'versionfile', `settings.json model ${node.value as string}`);
    return f ? [f] : [];
  },
};

const aider: Detector = {
  id: 'ai-aider', globs: ['**/.aider.conf.yml'], examples: ['.aider.conf.yml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of yamlDocs(file)) {
      const model = doc.get('model', true);
      if (YAML.isNode(model)) push(out, yamlFinding('ai-aider', file, model, 'model'));
    }
    return out;
  },
};

/** promptfoo provider ids: `openai:gpt-4o`, `openai:chat:gpt-4`, `anthropic:messages:claude-2.1`. */
const PROMPTFOO_PROVIDER = /^(?:openai|anthropic)(?::(?:chat|completion|messages|responses|embedding|embeddings|assistant|realtime))?:/i;

const promptfoo: Detector = {
  id: 'ai-promptfoo', globs: ['**/promptfooconfig.y?(a)ml'], examples: ['promptfooconfig.yaml', 'evals/promptfooconfig.yml'],
  detect(file) {
    const out: Finding[] = [];
    for (const doc of yamlDocs(file)) {
      const providers = doc.get('providers', true);
      const items = YAML.isSeq(providers) ? providers.items : providers ? [providers] : [];
      for (const p of items) {
        const id = YAML.isMap(p) ? p.get('id', true) : p;
        if (!YAML.isScalar(id) || typeof id.value !== 'string' || !PROMPTFOO_PROVIDER.test(id.value)) continue;
        push(out, yamlFinding('ai-promptfoo', file, id, 'providers', PROMPTFOO_PROVIDER));
      }
    }
    return out;
  },
};

export const aiConfigDetectors: Detector[] = [env, litellm, springYaml, springProperties, claudeSettings, aider, promptfoo];
