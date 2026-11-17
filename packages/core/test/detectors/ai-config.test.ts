import { describe, expect, it } from 'vitest';
import { scanFiles, slice } from './scan-helper.js';

type Item = { file: string; product?: string; cycle?: string; rawVersion: string; tier: string; source: string; ecosystem: string; detector: string };
const rows = (items: Item[]) => items.map((i) => [i.file, i.product ?? null, i.cycle ?? null, i.rawVersion]);

describe('ai config files', () => {
  it('.env *_MODEL and MODEL_NAME', async () => {
    const t = '# OPENAI_MODEL=gpt-4\nOPENAI_MODEL=gpt-4-0613\nexport ANTHROPIC_MODEL="claude-2.1"\nMODEL_NAME=gpt-4o\nOTHER=gpt-4\nEMBEDDING_MODEL=nomic-embed-text\n';
    const r = await scanFiles({ '.env': t, 'svc/.env.local': 'LLM_MODEL=openai/gpt-oss-20b\n' });
    expect(rows(r.items)).toEqual([
      ['.env', 'openai-api-models', 'gpt-4', 'gpt-4-0613'],
      ['.env', 'claude', 'claude-2.1', 'claude-2.1'],
      ['.env', 'openai-api-models', 'gpt-4o', 'gpt-4o'],
      ['svc/.env.local', 'openai-api-models', 'gpt-oss-20b', 'gpt-oss-20b'],
    ]);
    expect(r.items[0]).toMatchObject({ ecosystem: 'model', source: 'versionfile', detector: 'ai-env' });
    expect(slice(t, r.items[0]!.range)).toBe('gpt-4-0613');
    expect(slice(t, r.items[1]!.range)).toBe('claude-2.1');
  });
  it('LiteLLM config.yaml model_list[].litellm_params.model', async () => {
    const t = 'model_list:\n  - model_name: smart\n    litellm_params:\n      model: anthropic/claude-3-opus-20240229\n  - model_name: fast\n    litellm_params:\n      model: "openai/gpt-3.5-turbo"\nother:\n  model: gpt-4\n';
    const r = await scanFiles({ 'config.yaml': t });
    expect(rows(r.items)).toEqual([
      ['config.yaml', 'claude', 'claude-3-opus-20240229', 'claude-3-opus-20240229'],
      ['config.yaml', 'openai-api-models', 'gpt-3.5-turbo', 'gpt-3.5-turbo'],
    ]);
    expect(slice(t, r.items[0]!.range)).toBe('anthropic/claude-3-opus-20240229');
    expect(slice(t, r.items[1]!.range)).toBe('openai/gpt-3.5-turbo');
  });
  it('a config.yaml without model_list is ignored', async () => {
    expect((await scanFiles({ 'config.yaml': 'model: gpt-4\n' })).items).toEqual([]);
  });
  it('Spring AI application.yml and application.properties', async () => {
    const yml = 'spring:\n  ai:\n    openai:\n      chat:\n        options:\n          model: gpt-4o-mini\n    anthropic:\n      chat.options.model: claude-3-haiku-20240307\n';
    const props = '# spring.ai.openai.chat.options.model=gpt-4\nspring.ai.openai.chat.options.model = gpt-4-turbo\nspring.ai.anthropic.chat.options.model: claude-2.0\n';
    const r = await scanFiles({ 'src/main/resources/application.yml': yml, 'src/main/resources/application-prod.properties': props });
    expect(rows(r.items)).toEqual([
      ['src/main/resources/application-prod.properties', 'openai-api-models', 'gpt-4-turbo', 'gpt-4-turbo'],
      ['src/main/resources/application-prod.properties', 'claude', 'claude-2.0', 'claude-2.0'],
      ['src/main/resources/application.yml', 'openai-api-models', 'gpt-4o-mini', 'gpt-4o-mini'],
      ['src/main/resources/application.yml', 'claude', 'claude-3-haiku-20240307', 'claude-3-haiku-20240307'],
    ]);
  });
  it('.claude/settings.json model, .aider.conf.yml model, promptfooconfig.yaml providers', async () => {
    const r = await scanFiles({
      '.claude/settings.json': '{\n  "model": "claude-3-5-sonnet-20241022",\n  "env": { "x": "claude-2.1" }\n}\n',
      '.aider.conf.yml': 'model: anthropic/claude-3-opus-20240229\nweak-model: gpt-4\n',
      'promptfooconfig.yaml': 'providers:\n  - openai:gpt-4o-mini\n  - id: openai:chat:gpt-4\n  - anthropic:messages:claude-2.1\nprompts: ["gpt-4"]\n',
    });
    expect(rows(r.items)).toEqual([
      ['.aider.conf.yml', 'claude', 'claude-3-opus-20240229', 'claude-3-opus-20240229'],
      ['.claude/settings.json', 'claude', 'claude-3-5-sonnet-20241022', 'claude-3-5-sonnet-20241022'],
      ['promptfooconfig.yaml', 'openai-api-models', 'gpt-4o-mini', 'gpt-4o-mini'],
      ['promptfooconfig.yaml', 'openai-api-models', 'gpt-4', 'gpt-4'],
      ['promptfooconfig.yaml', 'claude', 'claude-2.1', 'claude-2.1'],
    ]);
  });
  it('Claude Code model aliases (opus, sonnet) are not model ids', async () => {
    expect((await scanFiles({ '.claude/settings.json': '{ "model": "opus" }' })).items).toEqual([]);
  });
});
