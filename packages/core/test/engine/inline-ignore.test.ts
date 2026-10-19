import { expect, it } from 'vitest';
import { hasInlineIgnore } from '../../src/engine/inline-ignore.js';

it.each([
  ['FROM python:3.8 # eol-ignore', 0, true], ['# eol-ignore\nFROM python:3.8', 1, true], ['// eol-ignore\n"node": ">=16"', 1, true],
  ['<!-- eol-ignore -->\n<TargetFramework>net6.0</TargetFramework>', 1, true], ['FROM python:3.8', 0, false], ['# eol-ignore\n\nFROM x', 2, false],
  ['  # eol-ignore\npython 3.6', 1, true], ['nodejs 14 # eol-ignore\npython 3.6', 1, false], ['nodejs 14 # eol-ignore\npython 3.6', 0, true],
  ['FROM node:14 // eol-ignore\nFROM python:3.6', 1, false],
])('hasInlineIgnore(%j, %i) = %s', (text, line, out) => expect(hasInlineIgnore(text, line)).toBe(out));
