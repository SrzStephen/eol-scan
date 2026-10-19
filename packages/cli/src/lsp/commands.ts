import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendIgnore, findConfigFile, type AddIgnoreArgs } from '@eol-scan/core';

/** The config file's text, or undefined when it does not exist. Any other read error is rethrown so nothing overwrites it. */
export function readConfigText(p: string): string | undefined {
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export interface ConfigFs { read(p: string): string | undefined; write(p: string, s: string): void }

/** Appends an [[ignore]] rule to the folder's config (or a new .eolrc.toml at the folder root). Returns the path written. */
export function executeAddIgnore(args: AddIgnoreArgs, fs: ConfigFs): string {
  const folder = fileURLToPath(args.folderUri);
  const path = findConfigFile(folder) ?? join(folder, '.eolrc.toml');
  const { folderUri: _folderUri, ...rule } = args;
  fs.write(path, appendIgnore(fs.read(path), rule));
  return path;
}

