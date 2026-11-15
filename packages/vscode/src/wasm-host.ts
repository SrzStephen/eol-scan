// The host object the WASM server calls for I/O, over Node's sync fs (the worker has nothing else
// to do while a message is handled). Errors are left as Node throws them: the server reads the
// `ENOENT`/`ENOTDIR`/`EISDIR` prefixes of `Error.message` to probe for files and directories.
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { CatalogRequest, CatalogResult, EolHost } from 'eol-wasm';
import { todayIso } from './today.js';

/** `readDir` entry kinds, after following symlinks (like walkdir with `follow_links`). */
function kindOf(dir: string, d: fs.Dirent): string | undefined {
  if (d.isSymbolicLink()) {
    try {
      const st = fs.statSync(join(dir, d.name));
      return st.isDirectory() ? 'l' : st.isFile() ? 'f' : undefined;
    } catch {
      return undefined; // broken link
    }
  }
  return d.isDirectory() ? 'd' : d.isFile() ? 'f' : undefined;
}

export function createNodeHost(loadCatalog: (req: CatalogRequest) => Promise<CatalogResult>): EolHost {
  return {
    readFile: (path) => fs.readFileSync(path, 'utf8'),
    readDir: (dir) => {
      const out: string[] = [];
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const kind = kindOf(dir, d);
        if (kind) out.push(kind + d.name);
      }
      return out;
    },
    realPath: (path) => fs.realpathSync(path),
    writeFile: (path, text) => fs.writeFileSync(path, text),
    now: () => Date.now(),
    today: () => todayIso(),
    loadCatalog,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
