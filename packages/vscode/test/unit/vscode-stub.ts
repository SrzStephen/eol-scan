// Minimal stand-in for the `vscode` module: only what the unit-tested modules touch at runtime.
export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  readonly event = (l: (e: T) => void): { dispose(): void } => {
    this.listeners.push(l);
    return { dispose: () => { this.listeners = this.listeners.filter((x) => x !== l); } };
  };
  fire(e: T): void { for (const l of [...this.listeners]) l(e); }
  dispose(): void { this.listeners = []; }
}

export const CodeActionKind = { QuickFix: { value: "quickfix" } };
export class CodeAction {
  diagnostics?: unknown[];
  command?: unknown;
  edit?: unknown;
  kind?: unknown;
  constructor(public title: string, kind?: unknown) { this.kind = kind; }
}

export const window = {
  showInputBox: async (_options?: unknown): Promise<string | undefined> => undefined,
};

export class Range {
  constructor(public startLine: number, public startCharacter: number, public endLine: number, public endCharacter: number) {}
}
export class WorkspaceEdit {
  edits: { uri: unknown; range: unknown; text: string }[] = [];
  replace(uri: unknown, range: unknown, text: string): void { this.edits.push({ uri, range, text }); }
}
