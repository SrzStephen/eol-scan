import type { Detector, Finding, SourceFile } from './types.js';
import { extractLiterals, notebookSource, type CellSource } from './util/literals.js';
import { rangeAt } from './util/position.js';

/** LiteLLM / LangChain style provider prefixes stripped before the catalog lookup. */
const PROVIDER_PREFIX = /^(?:openai[:/]|anthropic[:/]|azure\/)/i;
/** Spec section 9.2: ids of this shape that are not in the catalog are reported as unrecognised models. */
const MODEL_LIKE = /^(gpt-|o\d|claude-|chatgpt-|text-(davinci|curie|babbage|ada|embedding|moderation)|davinci|babbage|whisper|tts-|dall-e)/;
/** Anything that could be a model id at all; other literals (prose, paths with spaces) are never looked up. */
const ID_SHAPE = /^[a-z0-9][a-z0-9._:/-]{0,99}$/i;

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/**
 * A model finding for the text at [start, end) of `file`, or undefined when it cannot be a model id.
 * Ids that look like models are reported even when the catalog does not know them (unrecognised);
 * any other id-shaped value is optional and dropped unless the catalog's llm index resolves it.
 */
export function modelFinding(detector: string, file: SourceFile, raw: string, start: number, end: number,
  source: Finding['source'], context: string): Finding | undefined {
  const id = raw.trim().replace(PROVIDER_PREFIX, '');
  if (!ID_SHAPE.test(id)) return undefined;
  const f: Finding = {
    detector, ecosystem: 'model', name: id, version: id, rawVersion: id, source,
    file: file.path, range: rangeAt(file.text, start, end), context,
  };
  if (!MODEL_LIKE.test(id.toLowerCase())) f.optional = true;
  return f;
}

/** Spec section 9.2: only files that mention an AI SDK are scanned. */
const PREFILTER = /langchain|huggingface_hub|openai|anthropic|litellm|llama_index|llamaindex|@ai-sdk|pydantic_ai|semantic_kernel|semantickernel|spring-ai|crewai|autogen|dspy/i;

const SOURCE_EXTS = ['py', 'ipynb', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'cs', 'java', 'kt', 'go'];

const aiModels: Detector = {
  id: 'ai-models',
  globs: [`**/*.{${SOURCE_EXTS.join(',')}}`],
  examples: SOURCE_EXTS.map((e) => `src/app.${e}`),
  scope: 'ai-source',
  detect(file) {
    if (!PREFILTER.test(file.text)) return [];
    const notebook = file.path.endsWith('.ipynb');
    const lang = notebook || file.path.endsWith('.py') ? 'python' : 'c';
    const sources: CellSource[] = notebook ? notebookSource(file.text) : [{ code: file.text, offset: (i) => i }];
    const out: Finding[] = [];
    for (const s of sources) {
      for (const l of extractLiterals(s.code, lang)) {
        const f = modelFinding('ai-models', file, l.value, s.offset(l.start), s.offset(l.end), 'code', `${baseName(file.path)} "${l.value}"`);
        if (f) out.push(f);
      }
    }
    return out;
  },
};

export const aiModelDetectors: Detector[] = [aiModels];
