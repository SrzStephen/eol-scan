import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { buildCatalog } from '../src/catalog.js';
import { matchCycle } from '../src/matcher.js';

const cat = buildCatalog(JSON.parse(readFileSync(fileURLToPath(new URL('../../../fixtures/catalog.json', import.meta.url)), 'utf8')));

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
