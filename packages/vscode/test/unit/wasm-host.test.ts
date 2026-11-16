import { mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeHost, readTextFile } from '../../src/wasm-host.js';

const MAX = 50 * 1024 * 1024; // eol_core::engine::MAX_FILE_BYTES

/** What Node's own readFileSync throws, for comparison. */
function nodeError(p: string): string {
  try {
    readFileSync(p, 'utf8');
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

describe('readTextFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eol-host-'));

  it('reads text like readFileSync, replacing invalid UTF-8', () => {
    writeFileSync(join(dir, 'a'), Buffer.from([0x31, 0xff, 0x0a]));
    expect(readTextFile(join(dir, 'a'), MAX)).toBe('1�\n');
  });

  it('refuses a file over the cap unread, with EFBIG', () => {
    const big = join(dir, 'big');
    writeFileSync(big, '');
    truncateSync(big, 60 * 1024 * 1024); // sparse: the size, not the content, is what counts
    expect(() => readTextFile(big, MAX)).toThrow(`EFBIG: file too large, open '${big}'`);
    truncateSync(big, MAX);
    expect(readTextFile(big, MAX)).toHaveLength(MAX);
  });

  it("keeps Node's error text for missing files and directories (the server probes the prefixes)", () => {
    const missing = join(dir, 'nope');
    expect(() => readTextFile(missing, MAX)).toThrow(nodeError(missing));
    expect(nodeError(missing)).toMatch(/^ENOENT: no such file or directory, open /);
    expect(() => readTextFile(dir, MAX)).toThrow(nodeError(dir));
    expect(nodeError(dir)).toMatch(/^EISDIR/);
    expect(() => readTextFile(join(dir, 'a', 'x'), MAX)).toThrow(/^ENOTDIR/);
  });

  it('is what the host object uses for readFile', () => {
    const unused = () => { throw new Error('unused'); };
    const host = createNodeHost({ readCache: unused, writeCache: unused, fetch: unused }, 4);
    writeFileSync(join(dir, 'five'), '12345');
    expect(() => host.readFile(join(dir, 'five'))).toThrow(/^EFBIG/);
    writeFileSync(join(dir, 'four'), '1234');
    expect(host.readFile(join(dir, 'four'))).toBe('1234');
  });
});
