import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendIgnore, findConfigFile, type AddIgnoreArgs } from '@eol-scan/core';

export interface ConfigFs { read(p: string): string | undefined; write(p: string, s: string): void }

/** Appends an [[ignore]] rule to the folder's config (or a new .eolrc.toml at the folder root). Returns the path written. */
export function executeAddIgnore(args: AddIgnoreArgs, fs: ConfigFs): string {
  const folder = fileURLToPath(args.folderUri);
  const path = findConfigFile(folder) ?? join(folder, '.eolrc.toml');
  const { folderUri: _folderUri, ...rule } = args;
  fs.write(path, appendIgnore(fs.read(path), rule));
  return path;
}

