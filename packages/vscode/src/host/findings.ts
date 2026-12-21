import { basename, dirname, join } from "node:path";
import * as vscode from "vscode";
import { byFile, measured, type FileFinding } from "./grouping";
import { relativeFile } from "./source";
import type { ExplorerSession, Root, Status } from "./session";

type File = { path: string; uri: vscode.Uri; children: FileFinding[] };
type Row = File | FileFinding;

function fileInRoot(root: Root, uri?: vscode.Uri) {
  if (!uri || uri.scheme !== "file") return;
  return relativeFile(root.watchPath ?? root.path, uri.fsPath) ?? relativeFile(root.path, uri.fsPath);
}

export function problemsEnabled(root: Root) {
  return (
    vscode.workspace
      .getConfiguration("dunderstory.quality", vscode.Uri.file(root.watchPath ?? root.path))
      .get<boolean>("problems.enabled") === true
  );
}

export class FindingsTree implements vscode.TreeDataProvider<Row>, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  readonly view = vscode.window.createTreeView("dunderstory.findings", {
    treeDataProvider: this,
    showCollapseAll: true,
  });
  private files: File[] = [];
  private visibleFiles: File[] = [];
  private dirty = new Set<string>();
  private readonly expanded = new Set<string>();
  private activeOnly = false;
  private root?: Root;
  private status?: Status;
  private readonly subscriptions = [
    this.view.onDidExpandElement(({ element }) => {
      if ("children" in element) this.expanded.add(element.path);
    }),
    this.view.onDidCollapseElement(({ element }) => {
      if ("children" in element) this.expanded.delete(element.path);
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (this.activeOnly) this.render();
    }),
    vscode.workspace.onDidChangeTextDocument(({ document }) => this.changed(document)),
    vscode.workspace.onDidCloseTextDocument((doc) => this.changed(doc)),
  ];

  dispose() {
    this.view.dispose();
    this.changes.dispose();
    for (const sub of this.subscriptions) sub.dispose();
  }

  getChildren(row?: Row) {
    return row ? ("children" in row ? row.children : []) : this.visibleFiles;
  }

  getTreeItem(row: Row) {
    if ("children" in row) {
      const file = row.uri;
      const item = new vscode.TreeItem(
        file,
        this.visibleFiles.length === 1 || this.expanded.has(row.path)
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      );
      const count = row.children.length;
      const confirmed = row.children.filter(({ finding }) => measured(finding)).length;
      item.id = (this.activeOnly ? "active:" : "all:") + file.toString();
      item.iconPath = vscode.ThemeIcon.File;
      item.description = [String(count), dirname(row.path) === "." ? "" : dirname(row.path)]
        .filter(Boolean)
        .join(" · ");
      item.tooltip = `${row.path}\n${confirmed} confirmed · ${count - confirmed} to review`;
      return item;
    }
    const { finding, source, subject } = row;
    const review = !measured(finding);
    const label =
      finding.title === "No internal references detected"
        ? "No internal uses"
        : finding.rule === "cognitive"
          ? "Complexity"
          : finding.rule === "cyclomatic"
            ? "Cyclomatic"
            : finding.title;
    const item = new vscode.TreeItem(
      label + (finding.value === undefined ? "" : " " + Number(finding.value.toFixed(1))),
    );
    const severity = review ? "Review candidate" : finding.priority === "high" ? "High" : "Elevated";
    item.contextValue = "dunderstory.finding";
    item.iconPath = review
      ? new vscode.ThemeIcon("lightbulb")
      : finding.priority === "high"
        ? new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground"))
        : new vscode.ThemeIcon("info", new vscode.ThemeColor("problemsInfoIcon.foreground"));
    item.description = ["L" + source.startLine, subject.split(".").at(-1)].filter(Boolean).join(" · ");
    item.tooltip = [
      `${severity} · ${finding.title}`,
      subject,
      `${source.path}:${source.startLine}`,
      finding.evidence,
      ...(finding.reasons ?? []).filter((r) => r !== finding.evidence),
      finding.partial ? "Evidence is incomplete." : "",
    ]
      .filter(Boolean)
      .join("\n");
    item.command = { command: "dunderstory.openFinding", title: "Open Source", arguments: [row] };
    return item;
  }

  update(root?: Root, status?: Status) {
    if (this.root !== root) this.expanded.clear();
    this.root = root;
    this.status = status;
    const health = !status && root?.review?.liveHealth;
    this.files =
      root && health
        ? [...byFile(health)].map(([path, children]) => ({
            path,
            uri: vscode.Uri.file(join(root.watchPath ?? root.path, path)),
            children,
          }))
        : [];
    this.dirty.clear();
    if (root) {
      for (const doc of vscode.workspace.textDocuments) {
        const path = fileInRoot(root, doc.uri);
        if (doc.isDirty && path?.endsWith(".py")) this.dirty.add(path);
      }
    }
    this.render();
  }

  private changed(doc: vscode.TextDocument) {
    const path = this.root && fileInRoot(this.root, doc.uri);
    if (!path || !path.endsWith(".py")) return;
    const dirty = doc.isDirty && !doc.isClosed;
    if (this.dirty.has(path) === dirty) return;
    if (dirty) this.dirty.add(path);
    else this.dirty.delete(path);
    this.render();
  }

  private render() {
    const { view, root, status } = this;
    const active = root && fileInRoot(root, vscode.window.activeTextEditor?.document.uri);
    this.visibleFiles = this.files.filter(
      ({ path }) => !this.dirty.has(path) && (!this.activeOnly || path === active),
    );
    const count = this.visibleFiles.reduce((n, f) => n + f.children.length, 0);
    view.description = root ? (this.activeOnly ? "Active file" : basename(root.path)) : undefined;
    view.badge = count
      ? { value: count, tooltip: `${count} findings across ${this.visibleFiles.length} files` }
      : undefined;
    const messages = [];
    if (status?.type === "failure") messages.push(status.message, "Refresh to retry.");
    else if (status) messages.push("Analyzing saved files…");
    else if (!root) messages.push("Open a trusted workspace folder to review saved Python files.");
    else {
      const gaps = [...(root.review?.points.warnings ?? []), ...(root.review?.liveHealth?.gaps ?? [])].filter(
        (gap) => !gap.startsWith("Coverage · "),
      );
      if (this.activeOnly && !active?.endsWith(".py")) messages.push("Select a Python file in this project.");
      else if (this.activeOnly && active && this.dirty.has(active))
        messages.push("Save this file to update its findings.");
      else if (!count) messages.push("No findings in the analyzed files.");
      if (!this.activeOnly && this.dirty.size) messages.push("Files with unsaved edits are hidden.");
      if (gaps.length) messages.push(gaps[0] + (gaps.length > 1 ? " See the map for more details." : ""));
    }
    view.message = messages.join(" ") || undefined;
    this.changes.fire();
  }

  toggleFilter() {
    this.activeOnly = !this.activeOnly;
    void vscode.commands.executeCommand("setContext", "dunderstory.activeFileOnly", this.activeOnly);
    this.render();
  }

  async navigate(session: ExplorerSession<vscode.Uri>, row: FileFinding, map: boolean) {
    // Only accept live objects supplied by this tree, never arbitrary path arguments.
    if (this.root && this.visibleFiles.some((file) => file.children.includes(row)))
      await session.navigate(this.root, row.source, map);
  }
}
