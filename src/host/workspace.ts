import * as vscode from "vscode";
import { join, relative } from "node:path";
import { realpath } from "node:fs/promises";
import { ReviewController } from "./controller";
import { settings } from "./evidence";
import { openScope } from "./repository";
import { Points } from "./points";
import { defaults } from "./quality";
import type { Health } from "../../contract/quality";
import type { Root } from "./session";

export async function reviewRoot(context: vscode.ExtensionContext, selection: vscode.Uri): Promise<Root> {
  const folder = vscode.workspace.getWorkspaceFolder(selection);
  if (!folder) throw Error("Open this folder in a trusted VS Code workspace to explore it.");
  const workspace = await realpath(folder.uri.fsPath);
  const repo = await openScope(selection.fsPath, workspace);
  const uri = folder.uri;
  const config = () => vscode.workspace.getConfiguration("dunderstory.quality", uri);
  const read = () => settings((key) => config().get(key), defaults);
  const runtime = {
    workspace,
    extension: context.extensionPath,
    storage: context.storageUri?.fsPath,
    authority: vscode.env.remoteName,
    python: vscode.workspace.getConfiguration("dunderstory").inspect<string>("pythonPath")?.globalValue ?? "",
  };
  const points = new Points(repo, runtime, read());
  let diagnostics: vscode.DiagnosticCollection | undefined;
  function problems(health?: Health) {
    diagnostics?.dispose();
    diagnostics = undefined;
    if (!health || !vscode.workspace.isTrusted) return;
    diagnostics = vscode.languages.createDiagnosticCollection("Dunderstory");
    const groups = new Map<string, vscode.Diagnostic[]>();
    const seen = new Set<string>();
    for (const f of health.findings) {
      const s = f.source;
      if (
        !s ||
        f.accepted ||
        f.partial ||
        f.priority === "candidate" ||
        !Object.hasOwn(health.point.digests, s.path)
      )
        continue;
      const file = join(repo.root, s.path);
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === file)) continue;
      const key = JSON.stringify([f.rule, f.id, f.key]);
      if (seen.has(key)) continue;
      seen.add(key);
      const list = groups.get(file) ?? [];
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(s.startLine - 1, 0, s.startLine - 1, 1),
        f.title + " · " + f.evidence,
        f.priority === "high" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information,
      );
      diagnostic.source = "Dunderstory";
      diagnostic.code = f.rule;
      list.push(diagnostic);
      groups.set(file, list);
    }
    diagnostics.set([...groups].map(([file, list]) => [vscode.Uri.file(file), list]));
  }
  const review = new ReviewController(points, {
    settings: read,
    async pick(title, items) {
      return (
        await vscode.window.showQuickPick(items, { title: "Dunderstory · " + title, matchOnDescription: true })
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
    watchPath: join(uri.fsPath, relative(workspace, repo.root)),
    review,
  };
  root.onDirty = (doc) => {
    if (doc.isDirty) diagnostics?.delete(doc.uri);
  };
  return root;
}
