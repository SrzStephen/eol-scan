// The workspace is named `eol-scan-vscode` (the CLI workspace owns `eol-scan`), but the published extension id
// is `eol-scan.eol-scan`, so only the name is rewritten in the manifest handed to vsce.
export function stagedManifest(pkg) {
  return { ...pkg, name: "eol-scan" };
}
