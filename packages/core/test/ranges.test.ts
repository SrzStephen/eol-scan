import { expect, it } from 'vitest';
import { lowerBound, type RangeFlavor } from '../src/ranges.js';

it.each([
  ['>=16', 'npm', '16.0.0'], ['^18.2', 'npm', '18.2.0'], ['>=14 <21', 'npm', '14.0.0'], ['18.x || 20.x', 'npm', '18.0.0'],
  ['>=3.8', 'pep440', '3.8'], ['>=3.8,<4', 'pep440', '3.8'], ['~=3.9', 'pep440', '3.9'], ['==3.11.*', 'pep440', '3.11'], ['^3.10', 'pep440', '3.10'],
  ['~> 3.1', 'ruby', '3.1'], ['>= 3.0, < 4', 'ruby', '3.0'],
  ['^8.1|^8.2', 'composer', '8.1'], ['>=7.4', 'composer', '7.4'], ['~8.2.0', 'composer', '8.2.0'],
])('lowerBound(%s, %s) = %s', (r, f, v) => expect(lowerBound(r, f as RangeFlavor)).toBe(v));
it('npm upper-bound-only ranges with a 0 in the text have no lower bound', () => {
  expect(lowerBound('<10', 'npm')).toBeUndefined();
  expect(lowerBound('<=20', 'npm')).toBeUndefined();
});
it.each(['<=0', '<=0.0.0', '<=0.x', '<=0 || <=5', '<0'])('npm upper-bound-only %s has no lower bound', (r) => {
  expect(lowerBound(r, 'npm')).toBeUndefined();
});
it('npm explicit zero lower bounds are kept', () => {
  expect(lowerBound('>=0.0.0', 'npm')).toBe('0.0.0');
  expect(lowerBound('0.x', 'npm')).toBe('0.0.0');
});
it('unparseable ranges have no lower bound', () => {
  expect(lowerBound('not a range', 'npm')).toBeUndefined();
  expect(lowerBound('>=latest', 'pep440')).toBeUndefined();
});
it('upper-bound-only ranges have no lower bound', () => {
  expect(lowerBound('<4', 'pep440')).toBeUndefined();
  expect(lowerBound('*', 'npm')).toBeUndefined();
  expect(lowerBound('<4', 'npm')).toBeUndefined();
});
