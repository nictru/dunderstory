import * as vscode from "vscode";
import { join, relative } from "node:path";
import { realpath } from "node:fs/promises";
import { ReviewController } from "./controller";
import { Dunderstory } from "./project";
import { byFile, measured } from "./grouping";
import type { Health } from "../../../../contract/quality";
import type { Root } from "./session";

export async function reviewRoot(
  context: vscode.ExtensionContext,
  selection: vscode.Uri,
  signal: AbortSignal,
): Promise<Root> {
  const folder = vscode.workspace.getWorkspaceFolder(selection);
  if (!folder) throw Error("Open this folder in a trusted VS Code workspace to explore it.");
  const workspace = await realpath(folder.uri.fsPath);
  const uri = folder.uri;
  const config = () => vscode.workspace.getConfiguration("dunderstory.quality", uri);
  const points = await Dunderstory.open(
    selection.fsPath,
    {
      setup(signal, install) {
        return vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Dunderstory", cancellable: true },
          async (progress, token) => {
            const cancel = new AbortController();
            const subscription = token.onCancellationRequested(() => cancel.abort());
            try {
              return await install(AbortSignal.any([signal, cancel.signal]), (message) =>
                progress.report({ message }),
              );
            } catch (error) {
              if (cancel.signal.aborted) throw Error("Dunderstory setup canceled.");
              throw error;
            } finally {
              subscription.dispose();
            }
          },
        );
      },
      override(key) {
        const current = config();
        const v = current.inspect(key);
        if (v && [v.globalValue, v.workspaceValue, v.workspaceFolderValue].some((x) => x !== undefined))
          return current.get(key);
      },
      workspace,
      bundle: context.extensionPath,
      storage: context.storageUri?.fsPath,
      dependencies: context.globalStorageUri.fsPath,
      authority: vscode.env.remoteName,
    },
    signal,
  );
  const { repo } = points;
  const watchPath = join(uri.fsPath, relative(workspace, repo.root));
  let diagnostics: vscode.DiagnosticCollection | undefined;
  function problems(health?: Health) {
    diagnostics?.dispose();
    diagnostics = undefined;
    if (!health || !vscode.workspace.isTrusted || !config().get("problems.enabled")) return;
    diagnostics = vscode.languages.createDiagnosticCollection("Dunderstory");
    const dirty = new Set(vscode.workspace.textDocuments.filter((d) => d.isDirty).map((d) => d.uri.fsPath));
    for (const [path, rows] of byFile(health, health.findings.filter(measured))) {
      const file = join(watchPath, path);
      if (dirty.has(file) || dirty.has(join(repo.root, path))) continue;
      diagnostics.set(
        vscode.Uri.file(file),
        rows.map(({ finding: f, source }) => {
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(source.startLine - 1, 0, source.startLine - 1, 1),
            f.title + " · " + f.evidence,
            f.priority === "high" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information,
          );
          diagnostic.source = "Dunderstory";
          diagnostic.code = f.rule;
          return diagnostic;
        }),
      );
    }
  }
  const review = new ReviewController(points, {
    async pick(title, items) {
      return (
        await vscode.window.showQuickPick(items, {
          title: "Dunderstory · " + title,
          matchOnDescription: true,
        })
      )?.id;
    },
    async input(title, value) {
      return vscode.window.showInputBox({
        title: "Dunderstory · " + title,
        value,
        validateInput: (text) => (text.length > 120 ? "Use at most 120 characters." : undefined),
      });
    },
    async confirm(message) {
      return (await vscode.window.showWarningMessage(message, { modal: true }, "Continue")) === "Continue";
    },
    copy: (text) => vscode.env.clipboard.writeText(text),
    async configure(limit) {
      if (limit === undefined) {
        await vscode.commands.executeCommand("workbench.action.openSettings", "dunderstory.quality");
        return;
      }
      const current = config();
      const thresholds = current.get<Record<string, number[]>>("thresholds") ?? {};
      await current.update(
        "thresholds",
        { ...thresholds, cognitive: [limit, 2 * limit] },
        vscode.workspace.workspaceFile
          ? vscode.ConfigurationTarget.WorkspaceFolder
          : vscode.ConfigurationTarget.Workspace,
      );
    },
    problems,
  });
  const root: Root = {
    path: repo.root,
    label: selection.path.split("/").filter(Boolean).at(-1) ?? "Workspace",
    watchPath,
    review,
  };
  root.onDirty = (doc) => {
    if (doc.isDirty) diagnostics?.delete(doc.uri);
  };
  return root;
}
