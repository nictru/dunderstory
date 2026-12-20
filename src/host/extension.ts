import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Source } from "../../contract/protocol";
import { scanWithPython } from "./python";
import { ExplorerSession, NavigationProblem, type PanelPort, type Root } from "./session";
import { relativeFile, sourceFile, sourceLine } from "./source";

const exploreCommand = "dunderstory.exploreFolder";
const revealCommand = "dunderstory.revealCurrentSymbol";
const refreshCommand = "dunderstory.refresh";

export function activate(context: vscode.ExtensionContext): void {
  const session = createVsCodeSession(context);
  context.subscriptions.push(
    session,
    vscode.commands.registerCommand(exploreCommand, (uri?: vscode.Uri) => session.exploreFolder(uri)),
    vscode.commands.registerCommand(revealCommand, () => inTrustedWorkspace(() => session.revealCurrentSymbol())),
    vscode.commands.registerCommand(refreshCommand, () => inTrustedWorkspace(() => session.refresh())),
  );
}

export function createVsCodeSession(
  context: vscode.ExtensionContext,
  createPanel: (label: string) => PanelPort = (label) => createWebviewPanel(context, label),
): ExplorerSession<vscode.Uri> {
  return new ExplorerSession({
    chooseFolder,
    createPanel,
    watch,
    schedule(onElapsed, delay) {
      const timeout = setTimeout(onElapsed, delay);
      return { dispose: () => clearTimeout(timeout) };
    },
    scan(root, signal) {
      requireTrustedWorkspace();
      const setting = vscode.workspace.getConfiguration("dunderstory").inspect<string>("pythonPath")?.globalValue ?? "";
      return scanWithPython(root.path, context.extensionPath, setting, signal);
    },
    activeLocation,
    openSource,
    explain,
  });
}

function requireTrustedWorkspace(): void {
  if (!vscode.workspace.isTrusted) {
    throw new NavigationProblem("Dunderstory requires a trusted workspace.");
  }
}

async function inTrustedWorkspace(run: () => Promise<void>): Promise<void> {
  try {
    requireTrustedWorkspace();
    await run();
  } catch (error) {
    explain(error instanceof Error ? error.message : String(error));
  }
}

async function chooseFolder(uri?: vscode.Uri): Promise<Root | undefined> {
  requireTrustedWorkspace();
  if (uri === undefined) {
    const choices = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Explore Folder",
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    uri = choices?.[0];
  }
  if (uri === undefined) return undefined;
  // VS Code maps remote resources to file: on the workspace extension host.
  // Never pass a virtual or client-side URI to Node's filesystem or Python.
  if (uri?.scheme === "vscode-remote") {
    throw new NavigationProblem("Install Dunderstory on the remote host and reload the VS Code window.");
  }
  if (uri?.scheme !== "file" || typeof uri.fsPath !== "string" || !path.isAbsolute(uri.fsPath)) {
    throw new NavigationProblem("Choose a folder on the workspace filesystem. Virtual folders are unsupported.");
  }

  try {
    const canonical = await realpath(uri.fsPath);
    if ((await stat(canonical)).isDirectory()) {
      return { path: canonical, watchPath: uri.fsPath, label: path.basename(canonical) || canonical };
    }
  } catch {
    throw new NavigationProblem("Dunderstory could not read this folder. Choose a folder accessible on the workspace host.");
  }
  throw new NavigationProblem("Choose a folder to explore its Python definitions.");
}

function watch(root: Root, onChange: () => void): vscode.Disposable {
  // VS Code delivers events using the workspace spelling, which can differ
  // from the canonical path (for example /var and /private/var on macOS).
  const watchPath = root.watchPath ?? root.path;
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(watchPath), "**/*.py"),
  );
  return vscode.Disposable.from(
    watcher,
    watcher.onDidChange(onChange),
    watcher.onDidCreate(onChange),
    watcher.onDidDelete(onChange),
    vscode.workspace.onDidSaveTextDocument(({ uri }) => {
      if (
        uri.scheme === "file" &&
        uri.fsPath.endsWith(".py") &&
        (relativeFile(watchPath, uri.fsPath) || relativeFile(root.path, uri.fsPath))
      )
        onChange();
    }),
  );
}

async function activeLocation(root: Root) {
  requireTrustedWorkspace();
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== "file") {
    throw new NavigationProblem("Open a saved Python file in the explored folder before revealing a symbol.");
  }
  const { document } = editor;
  const line = editor.selection.active.line + 1;
  const version = document.version;
  let canonical: string;
  try {
    canonical = await realpath(document.uri.fsPath);
  } catch {
    throw new NavigationProblem(
      "This file has no saved source to reveal. Save the file and refresh the map.",
      "refresh",
    );
  }
  const relative = relativeFile(root.path, canonical);
  if (!relative) {
    throw new NavigationProblem(
      "This file is outside the explored folder. Explore its folder to reveal its symbols.",
      "explore",
    );
  }
  const original = relativeFile(root.path, document.uri.fsPath);
  const sameFile =
    process.platform === "win32" ? original?.toLowerCase() === relative.toLowerCase() : original === relative;
  if (original && !sameFile) {
    throw new NavigationProblem(
      "Dunderstory excludes symbolic links. Open the original source file to reveal its symbols.",
    );
  }
  if (document.isDirty || document.version !== version) {
    throw new NavigationProblem("Save this file before revealing the current symbol.");
  }
  return {
    path: relative,
    line,
    isSaved: () => !document.isClosed && !document.isDirty && document.version === version,
  };
}

async function openSource(root: Root, source: Source, isCurrent: () => boolean): Promise<void> {
  requireTrustedWorkspace();
  const before = await sourceFile(root.path, source.path);
  if (!isCurrent()) return;
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(vscode.Uri.file(before.canonical));
  } catch {
    throw new NavigationProblem(
      "Dunderstory could not open the saved source file. Refresh the map and try again.",
      "refresh",
    );
  }
  const after = await sourceFile(root.path, source.path);
  if (!isCurrent()) return;

  if (document.isDirty) {
    throw new NavigationProblem("Save this file before opening its definition from the map.");
  }
  if (
    before.metadata.dev !== after.metadata.dev ||
    before.metadata.ino !== after.metadata.ino ||
    before.metadata.mtimeNs !== after.metadata.mtimeNs ||
    before.metadata.size !== after.metadata.size
  ) {
    throw new NavigationProblem(
      "This file changed while Dunderstory was opening it. Refresh the map and try again.",
      "refresh",
    );
  }
  const line = sourceLine(source, document.lineCount);
  await vscode.window.showTextDocument(document, {
    viewColumn: vscode.ViewColumn.Beside,
    selection: new vscode.Range(line, 0, line, 0),
  });
}

function explain(message: string, recovery?: "refresh" | "explore"): void {
  const action = recovery === "refresh" ? "Refresh" : "Explore Folder";
  if (recovery) {
    void vscode.window.showWarningMessage(message, action).then((chosen) => {
      if (chosen === action)
        void vscode.commands.executeCommand(recovery === "refresh" ? refreshCommand : exploreCommand);
    });
  } else {
    void vscode.window.showWarningMessage(message);
  }
}

function createWebviewPanel(context: vscode.ExtensionContext, label: string): PanelPort {
  const assets = vscode.Uri.joinPath(context.extensionUri, "dist");
  const panel = vscode.window.createWebviewPanel("dunderstory.map", `Dunderstory: ${label}`, vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [assets],
  });
  panel.iconPath = vscode.Uri.joinPath(assets, "icon.png");
  const { webview } = panel;
  const nonce = randomBytes(16).toString("hex");
  const script = escapeAttribute(webview.asWebviewUri(vscode.Uri.joinPath(assets, "map.js")).toString());
  const css = escapeAttribute(webview.asWebviewUri(vscode.Uri.joinPath(assets, "map.css")).toString());
  webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
  <title>Dunderstory</title>
  <link rel="stylesheet" href="${css}">
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  return {
    reveal: () => panel.reveal(panel.viewColumn),
    setLabel: (name) => {
      panel.title = `Dunderstory: ${name}`;
    },
    send: (message) => webview.postMessage(message),
    onMessage: (listener) => webview.onDidReceiveMessage(listener),
    onDispose: (listener) => panel.onDidDispose(listener),
    dispose: () => panel.dispose(),
  };
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
