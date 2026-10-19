// The workspace is named `eol-scan-vscode` (the CLI workspace owns `eol-scan`), but the published extension id
// is `eol-scan.eol-scan`, so the manifest handed to vsce is rewritten.
export function stagedManifest(pkg) {
  const { scripts, devDependencies, dependencies, private: _private, ...rest } = pkg;
  return { ...rest, name: 'eol-scan' };
}
