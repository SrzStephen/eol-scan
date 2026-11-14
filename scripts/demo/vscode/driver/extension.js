// Throwaway "driver" extension for recording docs/demo/vscode.gif. It only scripts the UI (opens files and views
// on a timer) so the recording is hands-free; all diagnostics and decorations come from the real extension.
const vscode = require('vscode');
const path = require('path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.activate = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const open = async (f, line, col = 0) => {
    const doc = await vscode.workspace.openTextDocument(path.join(root, f));
    const ed = await vscode.window.showTextDocument(doc, { preview: false });
    const p = new vscode.Position(line, col);
    ed.selection = new vscode.Selection(p, p);
    ed.revealRange(new vscode.Range(p, p));
  };
  await sleep(5000); // let the scan finish
  await open('Dockerfile', 0, 12); // inside `node:18-alpine`, where the diagnostic sits
  await sleep(2500);
  await vscode.commands.executeCommand('workbench.view.extension.eol');
  await sleep(3500);
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  await vscode.commands.executeCommand('editor.action.quickFix'); // shows "Upgrade node to 26-alpine"; never applied
  await sleep(4500);
  await vscode.commands.executeCommand('workbench.actions.view.problems'); // also dismisses the menu
  await sleep(3500);
  await open('docker-compose.yml', 2);
  await sleep(3500);
};
