/** Drops the server's "Ignore <x> in .eolrc.toml" action; the extension replaces it with "Ignore until…". */
export function dropServerIgnoreAction<T extends { title: string }>(actions: readonly T[]): T[] {
  return actions.filter((a) => !(a.title.startsWith('Ignore ') && a.title.endsWith(' in .eolrc.toml')));
}
