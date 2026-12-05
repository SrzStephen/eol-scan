import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildCatalog } from '../src/catalog.js';
import { matchCycle } from '../src/matcher.js';

const cat = buildCatalog(JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url)), 'utf8')));

it.each([
  ['python', '3.12.4', '3.12'], ['python', '3.8', '3.8'], ['nodejs', '20.11.1', '20'], ['nodejs', '16', '16'],
  ['ubuntu', '22.04', '22.04'], ['debian', 'bookworm', '12'], ['debian', 'Bookworm', '12'],
  ['aws-lambda', 'nodejs16.x', 'nodejs16.x'], ['github-actions-runner-images', 'ubuntu-22.04', 'ubuntu-22.04'],
  ['windows-server', '2022', '2022'], ['dotnet', '6.0', '6'], ['alpine-linux', '3.18.4', '3.18'],
  ['python', '3', '3.15'],
  ['nodejs', 'latest', '26'], ['nodejs', 'lts', '24'],
])('%s %s → %s', (p, v, cycle) => expect(matchCycle(cat.get(p)!, v, cat.codenames(p))?.name).toBe(cycle));
it('ubuntu codename via aliases', () => expect(matchCycle(cat.get('ubuntu')!, 'jammy', cat.codenames('ubuntu'))?.name).toBe('22.04'));
it('does not match across dot boundary', () => expect(matchCycle(cat.get('python')!, '3.1')?.name).toBe('3.1'));
it('unknown version', () => expect(matchCycle(cat.get('python')!, '9.9')).toBeUndefined());

const MODELS = 'openai-api-models';
it('openai alias → cycle', () => expect(matchCycle(cat.get(MODELS)!, 'gpt-4o-2024-08-06')?.name).toBe('gpt-4o'));
it('openai cycle name exact', () => expect(matchCycle(cat.get(MODELS)!, 'GPT-4o')?.name).toBe('gpt-4o'));
it('llm: no prefix fallback', () => {
  const trimmed = { ...cat.get(MODELS)!, releases: cat.get(MODELS)!.releases.filter((r) => r.name !== 'gpt-4-turbo') };
  expect(matchCycle(trimmed, 'gpt-4-turbo')).toBeUndefined();
  expect(matchCycle(cat.get(MODELS)!, 'gpt-4o-mini-foo')).toBeUndefined();
  expect(matchCycle(cat.get(MODELS)!, 'gpt-4o-mini')?.name).toBe('gpt-4o-mini');
  expect(matchCycle(cat.get(MODELS)!, 'gpt-5-foo')).toBeUndefined();
});
it('llm: no dot-boundary / latest / lts shortcuts', () => {
  expect(matchCycle(cat.get(MODELS)!, 'latest')).toBeUndefined();
  expect(matchCycle(cat.get('claude')!, 'claude-sonnet-4-5-20250929-extra')).toBeUndefined();
});
it('claude dated ↔ undated, both directions', () => {
  expect(matchCycle(cat.get('claude')!, 'claude-sonnet-4-5')?.name).toBe('claude-sonnet-4-5-20250929');
  expect(matchCycle(cat.get('claude')!, 'claude-sonnet-4-5-20250929')?.name).toBe('claude-sonnet-4-5-20250929');
  expect(matchCycle(cat.get('claude')!, 'claude-sonnet-5-5-20261101')?.name).toBe('claude-sonnet-5-5');
});
it('alias list with whitespace and empty entries', () => {
  const p = { ...cat.get(MODELS)!, releases: [{ ...cat.get(MODELS)!.releases[0]!, name: 'm-x', custom: { aliases: ' , m-a ,,  m-b  ,' } }] };
  expect(matchCycle(p, 'm-a')?.name).toBe('m-x');
  expect(matchCycle(p, 'M-B')?.name).toBe('m-x');
  expect(matchCycle(p, '')).toBeUndefined();
});
it('catalog.llm index', () => {
  expect(cat.llm('gpt-4o-2024-08-06')?.product.name).toBe(MODELS);
  expect(cat.llm('claude-sonnet-4-5')?.release.name).toBe('claude-sonnet-4-5-20250929');
  expect(cat.llm('claude-sonnet-4-5-20250929')?.product.name).toBe('claude');
  expect(cat.llm('gpt-4-turbo-preview')).toBeUndefined();
  expect(cat.llm('python')).toBeUndefined();
});
