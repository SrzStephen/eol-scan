import { describe, expect, it } from 'vitest';
import { extractLiterals, notebookSource } from '../../src/detectors/util/literals.js';
import { scanFiles, slice } from './scan-helper.js';

const model = (items: { ecosystem: string; product?: string; cycle?: string; rawVersion: string; tier: string; source: string }[]) =>
  items.filter((i) => i.ecosystem === 'model').map((i) => [i.product ?? null, i.cycle ?? null, i.rawVersion, i.tier, i.source]);

describe('extractLiterals', () => {
  it('single, double and backtick literals with content offsets', () => {
    const t = `a = 'x1'; b = "y2"; c = \`z3\`;`;
    expect(extractLiterals(t, 'c').map((l) => [l.value, t.slice(l.start, l.end)])).toEqual([['x1', 'x1'], ['y2', 'y2'], ['z3', 'z3']]);
  });
  it('skips backticks with ${ and Python triple quotes; honours escapes', () => {
    const t = 'a = `gpt-${v}`\nb = "say \\"hi\\""\n';
    expect(extractLiterals(t, 'c').map((l) => l.value)).toEqual(['say \\"hi\\"']);
    const p = 'x = """gpt-4\n"""\ny = \'\'\'claude-2.1\'\'\'\nz = "o1"\n';
    expect(extractLiterals(p, 'python').map((l) => l.value)).toEqual(['o1']);
  });
  it('ignores comments so a stray apostrophe does not pair up quotes', () => {
    expect(extractLiterals("# don't\nm = 'gpt-4'\n", 'python').map((l) => l.value)).toEqual(['gpt-4']);
    expect(extractLiterals("// don't\n/* it's */ m = 'gpt-4'\n", 'c').map((l) => l.value)).toEqual(['gpt-4']);
  });
  it('does not let an unterminated quote run past the end of the line', () => {
    expect(extractLiterals("x = it's\ny = 'gpt-4'\n", 'c').map((l) => l.value)).toEqual(['gpt-4']);
  });
  it('maps notebook code cells back to offsets in the JSON text', () => {
    // Raw notebook JSON: the code cell escapes its quotes and spells "0" as 0.
    const nb = '{"cells": [\n {"cell_type": "markdown", "source": ["\\"gpt-4\\""]},\n'
      + ' {"cell_type": "code", "source": ["import openai\\n", "m = \\"gpt-4\\u0030\\"\\n", "n = \'o1\'"]},\n'
      + ' {"cell_type": "code", "source": "x = \\"o3\\""}\n]}';
    const src = notebookSource(nb);
    const lits = src.flatMap((s) => extractLiterals(s.code, 'python').map((l) => ({ value: l.value, raw: nb.slice(s.offset(l.start), s.offset(l.end)) })));
    expect(lits).toEqual([{ value: 'gpt-40', raw: 'gpt-4\\u0030' }, { value: 'o1', raw: 'o1' }, { value: 'o3', raw: 'o3' }]);
  });
});

describe('ai-models detector', () => {
  it('LangChain Python ChatOpenAI and init_chat_model with provider prefix', async () => {
    const t = 'from langchain_openai import ChatOpenAI\nfrom langchain.chat_models import init_chat_model\nllm = ChatOpenAI(model="gpt-3.5-turbo-0125")\nm = init_chat_model("openai:gpt-4")\n';
    const r = await scanFiles({ 'app.py': t });
    expect(model(r.items)).toEqual([
      ['openai-api-models', 'gpt-3.5-turbo', 'gpt-3.5-turbo-0125', expect.any(String), 'code'],
      ['openai-api-models', 'gpt-4', 'gpt-4', expect.any(String), 'code'],
    ]);
    const gpt4 = r.items.find((i) => i.rawVersion === 'gpt-4')!;
    expect(slice(t, gpt4.range)).toBe('openai:gpt-4');
    expect(gpt4.detector).toBe('ai-models');
  });
  it('a dated id that is not a catalog alias is unrecognised, never prefix-matched', async () => {
    const r = await scanFiles({ 'app.py': 'from langchain_openai import ChatOpenAI\nChatOpenAI(model="gpt-3.5-turbo-0301")\nChatOpenAI(model="gpt-4-turbo")\n' });
    expect(model(r.items)).toEqual([
      [null, null, 'gpt-3.5-turbo-0301', 'unknown', 'code'],
      ['openai-api-models', 'gpt-4-turbo', 'gpt-4-turbo', expect.any(String), 'code'],
    ]);
  });
  it('JS ChatAnthropic, Vercel AI SDK and LiteLLM-style prefixes', async () => {
    const t = "import { ChatAnthropic } from '@langchain/anthropic';\nimport { openai } from '@ai-sdk/openai';\nconst a = new ChatAnthropic({ model: \"claude-2.1\" });\nconst b = openai('gpt-4o');\nconst c = 'anthropic/claude-3-opus-20240229';\n";
    const r = await scanFiles({ 'src/chat.ts': t });
    expect(model(r.items)).toEqual([
      ['claude', 'claude-2.1', 'claude-2.1', 'red', 'code'],
      ['openai-api-models', 'gpt-4o', 'gpt-4o', expect.any(String), 'code'],
      ['claude', 'claude-3-opus-20240229', 'claude-3-opus-20240229', expect.any(String), 'code'],
    ]);
    expect(r.items.find((i) => i.cycle === 'claude-2.1')!.message).toMatch(/claude-2\.1/);
  });
  it('Hugging Face openai/gpt-oss-120b resolves after stripping openai/', async () => {
    const r = await scanFiles({ 'hf.py': 'from huggingface_hub import InferenceClient\nc = InferenceClient(model="openai/gpt-oss-120b")\n' });
    expect(model(r.items)).toEqual([['openai-api-models', 'gpt-oss-120b', 'gpt-oss-120b', expect.any(String), 'code']]);
  });
  it('model-like literals not in the catalog are unrecognised; other literals are ignored', async () => {
    const t = 'from huggingface_hub import InferenceClient\nInferenceClient(model="openai/gpt-9-imaginary")\nInferenceClient(model="meta-llama/Llama-3.1-8B")\nx = "hello world"\ny = f"gpt-{v}"\n';
    const r = await scanFiles({ 'hf.py': t });
    expect(model(r.items)).toEqual([[null, null, 'gpt-9-imaginary', 'unknown', 'code']]);
    expect(r.items[0]!.message).toMatch(/gpt-9-imaginary/);
  });
  it('text- prefix is model-like only for OpenAI legacy families (Tailwind classes are ignored)', async () => {
    const t = "import { openai } from '@ai-sdk/openai';\nconst a = { model: 'text-sm' };\nconst b = { model: 'text-lg' };\nconst c = { model: 'text-davinci-003' };\n";
    const r = await scanFiles({ 'app.ts': t });
    const ids = r.items.filter((i) => i.ecosystem === 'model').map((i) => i.rawVersion);
    expect(ids).not.toContain('text-sm');
    expect(ids).not.toContain('text-lg');
    expect(ids).toContain('text-davinci-003');
  });
  it('files without an AI SDK import are not scanned', async () => {
    const r = await scanFiles({ 'plain.py': 'MODEL = "gpt-4"\n', 'plain.ts': "const m = 'claude-2.1';\n" });
    expect(model(r.items)).toEqual([]);
  });
  it('.ipynb code cells only, with ranges in the notebook JSON', async () => {
    const nb = JSON.stringify({ cells: [
      { cell_type: 'markdown', source: ['Use "claude-2.1"'] },
      { cell_type: 'code', source: ['from anthropic import Anthropic\n', 'client.messages.create(model="claude-2.0")'] },
    ] }, null, 1);
    const r = await scanFiles({ 'nb/demo.ipynb': nb });
    expect(model(r.items)).toEqual([['claude', 'claude-2.0', 'claude-2.0', 'red', 'code']]);
    expect(slice(nb, r.items[0]!.range)).toBe('claude-2.0');
  });
  it('[ai] source_scan = false disables source scanning but not config files', async () => {
    const files = { 'app.py': 'import openai\nm = "gpt-4"\n', '.env': 'OPENAI_MODEL=gpt-4-0613\n' };
    const r = await scanFiles(files, { ai: { sourceScan: false } });
    expect(r.items.map((i) => i.file)).toEqual(['.env']);
  });
  it('skips dist, build, *.min.* and files over 1 MB', async () => {
    const big = `import openai\n${'#'.repeat(1024 * 1024)}\nm = "gpt-4"\n`;
    const src = 'import openai\nm = "gpt-4"\n';
    const r = await scanFiles({ 'big.py': big, 'build/a.py': src, 'dist/a.js': src, 'web/app.min.js': src, 'ok.py': src });
    expect(r.items.map((i) => i.file)).toEqual(['ok.py']);
  });
  it('the size cap and *.min.* skip apply only to source scanners', async () => {
    const r = await scanFiles({ '.python-version': `3.8\n${'#'.repeat(1024 * 1024 + 1)}\n` });
    expect(r.items.map((i) => [i.file, i.product, i.cycle])).toEqual([['.python-version', 'python', '3.8']]);
  });
  it('C# (case-insensitive prefilter), skipping $"..." interpolation', async () => {
    const t = 'using OpenAI.Chat;\nvar c = new ChatClient(model: "gpt-4", apiKey: key);\nvar d = $"gpt-{v}";\n';
    const r = await scanFiles({ 'Program.cs': t });
    expect(model(r.items)).toEqual([['openai-api-models', 'gpt-4', 'gpt-4', expect.any(String), 'code']]);
  });
});
