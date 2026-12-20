import type { ReviewEvent } from "../../contract/review";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import manifest from "../../package.json";
import { isHostMessage, type HostMessage } from "../../contract/protocol";
import { createVsCodeSession } from "../../src/host/extension";
import type { PanelPort } from "../../src/host/session";

async function until<T>(read: () => T | undefined, description: string): Promise<T> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for " + description);
}

export async function run() {
  const project = vscode.workspace.workspaceFolders![0].uri;
  const shop = vscode.Uri.joinPath(project, "src/shop");
  const admin = vscode.Uri.joinPath(project, "src/admin");
  const extension = vscode.extensions.getExtension(`${manifest.publisher}.${manifest.name}`);
  assert.ok(extension);
  await vscode.commands.executeCommand("dunderstory.exploreFolder", shop);
  const tabs = () =>
    vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.label.startsWith("Dunderstory:"));
  await until(() => tabs().some((tab) => tab.label === "Dunderstory: shop"), "real webview tab");
  await vscode.commands.executeCommand("dunderstory.refresh");
  await vscode.commands.executeCommand("dunderstory.exploreFolder", admin);
  await until(() => tabs().some((tab) => tab.label === "Dunderstory: admin"), "scope replacement");
  assert.equal(tabs().length, 1);
  await vscode.window.tabGroups.close(tabs());

  // Replace only the panel to observe messages while using real VS Code editors and watchers.
  const messages: HostMessage[] = [];
  const reviews: ReviewEvent[] = [];
  const input = new vscode.EventEmitter<unknown>();
  const close = new vscode.EventEmitter<void>();
  const panel: PanelPort = {
    reveal() {},
    onMessage: input.event,
    onDispose: close.event,
    sendReview(message) {
      reviews.push(message);
    },
    send(message) {
      messages.push(message);
      return true;
    },
    dispose() {
      close.fire();
    },
  };
  const session = createVsCodeSession(
    { extensionPath: extension.extensionPath } as vscode.ExtensionContext,
    () => panel,
  );
  function nextSnapshot(condition: (message: Extract<HostMessage, { type: "snapshot" }>) => boolean) {
    return until(
      () => {
        const last = messages.at(-1);
        if (last?.type === "failure") throw new Error(last.message);
        return last?.type === "snapshot" && condition(last) ? last : undefined;
      },
      "matching snapshot: " + String(condition),
    );
  }
  try {
    await session.exploreFolder(shop);
    input.fire({ v: 1, type: "ready" });
    const first = await nextSnapshot(() => true);
    assert.equal(first.data.filesParsed, 5);
    const initial = await until(() => reviews.find((m) => m.type === "view"), "initial quality review");
    assert.ok(initial.type === "view" && initial.view.focus === "src/shop");
    assert.ok(initial.view.mode === "Health");
    assert.ok(first.data.nodes.some((node) => node.name === "Admin"));
    const target = first.data.nodes.find((n) => n.qualifiedName.endsWith("shop.orders.Order.total"))!;
    assert.equal(target.complexity?.score, 0, "Complexipy runs in the VS Code extension host");
    const discount = first.data.nodes.find((n) => n.qualifiedName.endsWith("shop.pricing.discount"))!;
    assert.ok(
      first.data.relationships?.some(
        (edge) => edge.source === target.id && edge.target === discount.id && edge.kind === "call",
      ),
    );
    input.fire({ v: 1, type: "openSource", scope: first.scope, revision: first.revision, id: target.id });
    await until(() => {
      const editor = vscode.window.activeTextEditor;
      return editor?.document.fileName.endsWith("orders.py") && editor.selection.active.line === 11;
    }, "source jump to line 12");
    await session.revealCurrentSymbol();
    assert.ok(messages.some((m) => m.type === "reveal" && m.id === target.id));
    const report = vscode.Uri.joinPath(shop, "report.py").fsPath;
    const original = await readFile(report);
    await writeFile(report, "def broken(:\n");
    const partial = await nextSnapshot((m) => m.data.issues.some((i) => i.path === "src/shop/report.py"));
    assert.equal(partial.data.filesParsed, 4);
    await writeFile(report, original);
    await nextSnapshot((m) => m.revision > partial.revision && m.data.filesParsed === 5 && !m.data.issues.length);
    const diagnostics = () =>
      vscode.languages.getDiagnostics(vscode.Uri.file(report)).filter((d) => d.source === "Dunderstory");
    const settings = vscode.workspace.getConfiguration("dunderstory.quality", project);
    assert.equal(diagnostics().length, 0);
    await settings.update("problems.enabled", true, vscode.ConfigurationTarget.Workspace);
    await settings.update("thresholds", { cognitive: [1, 2] }, vscode.ConfigurationTarget.Workspace);
    await writeFile(
      report,
      "def price(amount):\n    if amount:\n        if amount > 1:\n            return amount\n    return 0\n",
    );
    await until(() => diagnostics().length > 0 || undefined, "confirmed Problems warning");
    await settings.update("problems.enabled", false, vscode.ConfigurationTarget.Workspace);
    await until(() => diagnostics().length === 0 || undefined, "Problems opt-out clears diagnostics");
    await writeFile(report, original);
    await nextSnapshot((m) => m.data.nodes.some((n) => n.name === "report" && n.kind === "function"));
    await session.exploreFolder(admin);
    await until(
      () => reviews.find((m) => m.type === "view" && m.scope === first.scope && m.view.focus === "src/admin"),
      "same repository refocus",
    );
    assert.ok(messages.every(isHostMessage));
    close.fire();
    const count = messages.length;
    await writeFile(vscode.Uri.joinPath(admin, "extra.py").fsPath, "x = 1\n");
    await delay(700);
    assert.equal(messages.length, count);
    console.log(
      "Dunderstory VS Code command, editor, file watcher, partial scan, recovery and disposal checks passed.",
    );
  } finally {
    session.dispose();
    close.dispose();
    input.dispose();
  }
}
