// Throwaway "driver" extension for recording docs/demo/vscode.gif. It only scripts the UI (opens files and views
// on a timer) so the recording is hands-free; all diagnostics and decorations come from the real extension.
const vscode = require('vscode');
const path = require('path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
exports.activate = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const open = async (f, line) => {
    const doc = await vscode.workspace.openTextDocument(path.join(root, f));
    const ed = await vscode.window.showTextDocument(doc, { preview: false });
    const p = new vscode.Position(line, 0);
    ed.selection = new vscode.Selection(p, p);
    ed.revealRange(new vscode.Range(p, p));
  };
  await sleep(5000); // let the scan finish
  await open('Dockerfile', 0);
  await sleep(3500);
  await vscode.commands.executeCommand('workbench.view.extension.eol');
  await sleep(4500);
  await vscode.commands.executeCommand('workbench.actions.view.problems');
  await sleep(4500);
  await open('docker-compose.yml', 2);
  await sleep(4500);
  await open('.nvmrc', 0);
  await sleep(3500);
};
