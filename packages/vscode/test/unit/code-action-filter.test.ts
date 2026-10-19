import { describe, expect, it } from 'vitest';
import { dropServerIgnoreAction } from '../../src/code-action-filter.js';

describe('dropServerIgnoreAction', () => {
  it('drops only the server ignore-in-config action', () => {
    const actions = [
      { title: 'Ignore node 18 in .eolrc.toml' },
      { title: 'Add eol-ignore comment' },
      { title: 'Open node 18 on endoflife.date' },
    ];
    expect(dropServerIgnoreAction(actions).map((a) => a.title)).toEqual(['Add eol-ignore comment', 'Open node 18 on endoflife.date']);
  });
  it('keeps titles that only partly match', () => {
    const actions = [{ title: 'Ignore this' }, { title: 'Open in .eolrc.toml' }];
    expect(dropServerIgnoreAction(actions)).toEqual(actions);
  });
});
