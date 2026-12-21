import assert from "node:assert/strict";
import test from "node:test";
import { isHostMessage, type HostMessage, type Source } from "../../contract/protocol";
import fixture from "../../fixtures/snapshot.json";
import {
  ExplorerSession,
  NavigationProblem,
  type PanelPort,
  type Root,
  type SessionPort,
  type Status,
} from "../../packages/vscode/src/host/session";

const shop = { path: "/project/shop", label: "shop" };
const admin = { path: "/project/admin", label: "admin" };
const total = "shop.orders.Order.total";
const order = "shop.orders.Order";

function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class RecordingPanel implements PanelPort {
  private readonly outgoing: HostMessage[] = [];

  get messages(): HostMessage[] {
    for (const message of this.outgoing) assert(isHostMessage(message), JSON.stringify(message));
    return this.outgoing;
  }
  visible = true;
  reveals = 0;
  private receive?: (message: unknown) => void;
  private close?: () => void;

  send(message: HostMessage): boolean {
    if (!this.visible) return false;
    this.outgoing.push(message);
    return true;
  }

  reveal(): void {
    this.reveals++;
  }

  emit(message: unknown): void {
    this.receive?.(message);
  }

  ready(): void {
    this.visible = true;
    this.emit({ v: 1, type: "ready" });
  }

  dispose(): void {
    this.close?.();
  }

  onMessage(listener: (message: unknown) => void) {
    this.receive = listener;
    return {
      dispose: () => {
        this.receive = undefined;
      },
    };
  }

  onDispose(listener: () => void) {
    this.close = listener;
    return {
      dispose: () => {
        this.close = undefined;
      },
    };
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(overrides: Partial<SessionPort<Root>> = {}) {
  const scans: Array<ReturnType<typeof deferred<unknown>> & { root: Root; signal: AbortSignal }> = [];
  const watchers: Array<{ root: Root; change: () => void; disposed: boolean }> = [];
  const panels: RecordingPanel[] = [];
  const explanations: string[] = [];
  const opened: Array<{ root: Root; source: Source; isCurrent: () => boolean }> = [];
  const location: { path: string; line: number; error?: Error } = { path: "orders.py", line: 12 };
  const timers = new Map<() => void, number>();
  let time = 0;
  const session = new ExplorerSession<Root>({
    async chooseFolder(root) {
      return root;
    },
    createPanel() {
      const panel = new RecordingPanel();
      panels.push(panel);
      return panel;
    },
    watch(root, change) {
      const watcher = { root, change, disposed: false };
      watchers.push(watcher);
      return {
        dispose: () => {
          watcher.disposed = true;
        },
      };
    },
    schedule(callback, ms) {
      timers.set(callback, time + ms);
      return {
        dispose: () => {
          timers.delete(callback);
        },
      };
    },
    scan(root, signal) {
      const scan = { ...deferred<unknown>(), root, signal };
      scans.push(scan);
      return scan.promise;
    },
    async activeLocation() {
      if (location.error) throw location.error;
      return { ...location, isSaved: () => !location.error };
    },
    async openSource(root, source, isCurrent) {
      opened.push({ root, source, isCurrent });
    },
    explain(message) {
      explanations.push(message);
    },
    ...overrides,
  });
  function advance(ms: number): void {
    time += ms;
    for (const [callback, when] of timers) {
      if (when <= time) {
        timers.delete(callback);
        callback();
      }
    }
  }
  return { session, scans, watchers, panels, explanations, opened, location, advance };
}

function latestSnapshot(panel: RecordingPanel) {
  const snapshot = [...panel.messages].reverse().find((message) => message.type === "snapshot");
  assert(snapshot);
  return snapshot;
}

test("cancel keeps the current tab and opening the same root reuses its scan", async () => {
  const { session, scans, watchers, panels } = setup();
  await session.exploreFolder();
  assert.equal(panels.length, 0);
  await session.exploreFolder(shop);
  await session.exploreFolder();
  await session.exploreFolder(shop);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].reveals, 1);
  assert.equal(scans.length, 1);
  assert.equal(watchers.length, 1);

  panels[0].ready();
  assert.deepEqual(
    panels[0].messages.map(({ type }) => type),
    ["reset", "scanning"],
  );
  scans[0].resolve(fixture);
  await settle();
  assert.equal(latestSnapshot(panels[0]).data.rootId, "shop");
  session.dispose();
  assert(watchers[0].disposed);
});

test("switch, save bursts and immediate refresh abort obsolete requests and wait for child exit", async () => {
  const { session, scans, watchers, panels, advance } = setup();
  await session.exploreFolder(shop);
  const panel = panels[0];
  panel.ready();
  const oldScope = panel.messages[0].scope;
  await session.exploreFolder(admin);
  assert(watchers[0].disposed);
  assert(scans[0].signal.aborted);
  assert.equal(scans.length, 1);
  const newScope = panel.messages.at(-1)?.scope;
  assert.notEqual(oldScope, newScope);

  scans[0].resolve(fixture);
  await settle();
  assert.equal(
    panel.messages.some(({ type }) => type === "snapshot"),
    false,
  );
  assert.equal(scans.length, 2);
  assert.equal(scans[1].root, admin);
  watchers[1].change();
  assert(scans[1].signal.aborted);
  advance(300);
  watchers[1].change();
  scans[1].reject(new Error("late scan failure"));
  await settle();
  assert.equal(
    panel.messages.some(({ type }) => type === "failure"),
    false,
  );
  advance(349);
  assert.equal(scans.length, 2);
  advance(1);
  assert.equal(scans.length, 3);

  watchers[1].change();
  panel.emit({ v: 1, type: "refresh", scope: newScope });
  assert(scans[2].signal.aborted);
  assert.equal(scans.length, 3);
  scans[2].resolve(fixture);
  await settle();
  assert.equal(scans.length, 4);
  advance(350);
  assert.equal(scans.length, 4);
  scans[3].resolve(fixture);
  await settle();
  assert.equal(latestSnapshot(panel).scope, newScope);
  session.dispose();
});

test("hidden panel replays snapshot and stale status, then retry replaces the revision", async () => {
  const { session, scans, panels, opened } = setup();
  await session.exploreFolder(shop);
  const panel = panels[0];
  panel.ready();
  scans[0].resolve(fixture);
  await settle();
  const original = latestSnapshot(panel);
  panel.visible = false;
  await session.refresh();
  scans[1].reject(new Error("broken scanner"));
  await settle();
  panel.ready();
  assert.deepEqual(
    panel.messages.slice(-3).map(({ type }) => type),
    ["reset", "snapshot", "failure"],
  );
  assert.deepEqual(panel.messages.at(-1), {
    v: 1,
    type: "failure",
    scope: original.scope,
    message: "broken scanner",
    stale: true,
  });

  panel.emit({ v: 1, type: "openSource", scope: original.scope, revision: original.revision, id: total });
  assert.equal(opened.length, 0);
  panel.emit({ v: 1, type: "refresh", scope: original.scope });
  scans[2].resolve({
    ...fixture,
    filesParsed: 3,
    issues: [{ path: "another.py", code: "syntax", message: "Broken file." }],
  });
  await settle();
  const replacement = latestSnapshot(panel);
  assert(replacement.revision > original.revision);
  assert.equal(replacement.scope, original.scope);
  assert.equal(replacement.data.issues[0].path, "another.py");
  session.dispose();
});

test("only saved locations from validated current IDs or attribute indices reach the editor", async () => {
  const { session, scans, panels, opened, watchers } = setup();
  await session.exploreFolder(shop);
  const panel = panels[0];
  panel.ready();
  scans[0].resolve(fixture);
  await settle();
  const { scope, revision } = latestSnapshot(panel);
  const intent = { v: 1, type: "openSource", scope, revision, id: total };
  panel.emit({ ...intent, v: 2 });
  panel.emit({ ...intent, path: "../../escape.py" });
  panel.emit({ ...intent, scope: "previous" });
  panel.emit({ ...intent, revision: revision + 1 });
  panel.emit({ ...intent, id: "missing" });
  panel.emit({ ...intent, line: 11 });
  panel.emit({ ...intent, line: 15 });
  panel.emit({ ...intent, id: order, attributeIndex: 0, line: 10 });
  panel.emit({ ...intent, id: order, attributeIndex: 900 });
  assert.equal(opened.length, 0);

  panel.emit(intent);
  panel.emit({ ...intent, id: order, attributeIndex: 0 });
  assert.deepEqual(
    opened.map(({ source }) => source),
    [
      { path: "orders.py", startLine: 12, endLine: 14 },
      { path: "orders.py", startLine: 10, endLine: 10 },
    ],
  );
  assert(opened[0].isCurrent());
  watchers[0].change();
  assert.equal(opened[0].isCurrent(), false);
  panel.emit(intent);
  assert.equal(opened.length, 2);
  session.dispose();
});

test("reveal queues the deepest node or attribute and refuses dirty editor locations", async () => {
  const { session, scans, panels, location, explanations } = setup();
  await session.revealCurrentSymbol();
  assert.match(explanations.at(-1) ?? "", /Choose a folder/);
  await session.exploreFolder(shop);
  scans[0].resolve(fixture);
  await settle();

  const panel = panels[0];
  location.error = new NavigationProblem("Save this file before revealing the current symbol.");
  await session.revealCurrentSymbol();
  assert.match(explanations.at(-1) ?? "", /Save this file/);
  assert.equal(panel.reveals, 0);
  location.error = undefined;
  await session.revealCurrentSymbol();
  assert.equal(panel.reveals, 1);
  assert.equal(panel.messages.length, 0);
  panel.ready();
  assert.deepEqual(
    panel.messages.map(({ type }) => type),
    ["reset", "snapshot", "reveal"],
  );
  assert.deepEqual(panel.messages.at(-1), {
    v: 1,
    type: "reveal",
    scope: latestSnapshot(panel).scope,
    revision: latestSnapshot(panel).revision,
    id: total,
  });
  await settle();

  panel.visible = false;
  location.line = 10;
  await session.revealCurrentSymbol();
  panel.ready();
  assert.deepEqual(panel.messages.at(-1), {
    v: 1,
    type: "reveal",
    scope: latestSnapshot(panel).scope,
    revision: latestSnapshot(panel).revision,
    id: order,
    attributeIndex: 0,
  });

  location.line = 2;
  await session.revealCurrentSymbol();
  assert.deepEqual(panel.messages.at(-1), {
    v: 1,
    type: "reveal",
    scope: latestSnapshot(panel).scope,
    revision: latestSnapshot(panel).revision,
    id: "shop.orders",
  });
  session.dispose();
});

test("closing cancels scans and debounce without letting replies affect the next tab", async () => {
  const { session, scans, panels, watchers, advance } = setup();
  await session.exploreFolder(shop);
  panels[0].ready();
  watchers[0].change();
  panels[0].dispose();
  assert(watchers[0].disposed);
  assert(scans[0].signal.aborted);
  advance(1_000);
  assert.equal(scans.length, 1);

  await session.exploreFolder(admin);
  assert.equal(panels.length, 2);
  panels[1].ready();
  scans[0].resolve(fixture);
  await settle();
  assert.equal(scans.length, 2);
  assert.equal(scans[1].root, admin);
  assert(!panels[1].messages.some(({ type }) => type === "snapshot"));
  session.dispose();
  assert(watchers[1].disposed);
  assert(scans[1].signal.aborted);
  scans[1].reject(new Error("late exit after dispose"));
  await settle();
});

test("all files failing is an error and a truly empty scan is usable", async () => {
  const { session, scans, panels } = setup();
  await session.exploreFolder(shop);
  panels[0].ready();
  const issue = { path: "failed.py", code: "syntax", message: "Invalid syntax." };
  scans[0].resolve({ ...fixture, filesSeen: 1, filesParsed: 0, nodes: [fixture.nodes[0]], issues: [issue] });
  await settle();
  const failure = panels[0].messages.at(-1);
  assert.equal(failure?.type, "failure");
  assert.match(failure?.message ?? "", /failed\.py/);
  assert.equal(failure?.stale, false);
  await session.refresh();
  scans[1].resolve({
    ...fixture,
    filesSeen: 0,
    filesParsed: 0,
    nodes: [{ ...fixture.nodes[0], kind: "folder", source: undefined }],
    issues: [],
  });
  await settle();
  assert.equal(latestSnapshot(panels[0]).data.filesSeen, 0);
  session.dispose();
});

test("a superseded pending reveal and unsafe scanner data never reach the map", async () => {
  const { session, scans, panels, watchers, advance } = setup();
  await session.exploreFolder(shop);
  scans[0].resolve(fixture);
  await settle();
  await session.revealCurrentSymbol();
  watchers[0].change();
  panels[0].ready();
  assert.deepEqual(
    panels[0].messages.map(({ type }) => type),
    ["reset", "snapshot", "scanning"],
  );

  advance(350);
  scans[1].resolve({
    ...fixture,
    nodes: fixture.nodes.map((node) =>
      node.id === total ? { ...node, source: { ...node.source, path: "../orders.py" } } : node,
    ),
  });
  await settle();
  const failure = panels[0].messages.at(-1);
  assert.equal(failure?.type, "failure");
  assert.equal(failure?.stale, true);
  assert.match(failure?.message ?? "", /invalid Dunderstory snapshot/);
  assert.equal(
    latestSnapshot(panels[0]).data.nodes.find(({ id }) => id === total)?.source?.path,
    "orders.py",
  );
  session.dispose();
});

test("a queued reveal checks that the document is still saved when the panel becomes ready", async () => {
  const { session, scans, panels, location } = setup();
  await session.exploreFolder(shop);
  scans[0].resolve(fixture);
  await settle();
  await session.revealCurrentSymbol();
  location.error = new Error("Document is now dirty.");
  panels[0].ready();
  assert.deepEqual(
    panels[0].messages.map(({ type }) => type),
    ["reset", "snapshot", "notice"],
  );
  session.dispose();
});

test("the sidebar shows setup failures and Refresh retries the same folder without opening a map", async () => {
  let available = false;
  const attempts: Root[] = [];
  const states: (Status | undefined)[] = [];
  const actions: (string | undefined)[] = [];
  const { session, panels, scans } = setup({
    async chooseFolder(root) {
      assert.ok(root);
      attempts.push(root);
      if (!available) throw Error("Could not install managed Python");
      return root;
    },
    retain: () => true,
    state: (_, status) => states.push(status),
    explain: (_, action) => actions.push(action),
  });
  await session.analyzeFolder(shop);
  assert.deepEqual(actions, ["refresh"]);
  assert.deepEqual(states.at(-1), {
    type: "failure",
    message: "Could not install managed Python",
    stale: false,
  });
  assert.equal(session.root, undefined);
  available = true;
  await session.refresh();
  scans[0].resolve(fixture);
  await settle();
  assert.equal(states.at(-1), undefined);
  assert.equal(session.root, shop);
  assert.deepEqual(attempts, [shop, shop]);
  assert.equal(panels.length, 0);
  session.dispose();
});

test("superseding a folder, hiding an idle sidebar and disposal stop provisioning quietly", async () => {
  const pending: AbortSignal[] = [];
  const { session, explanations, panels } = setup({
    chooseFolder(_, signal) {
      pending.push(signal);
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(Error("setup canceled")), { once: true }),
      );
    },
  });
  const idle = session.analyzeFolder(shop);
  session.releaseIfIdle();
  await idle;
  assert.ok(pending[0].aborted);
  const first = session.analyzeFolder(shop);
  const second = session.exploreFolder(admin);
  await first;
  assert.ok(pending[1].aborted);
  session.releaseIfIdle();
  assert.equal(pending[2].aborted, false);
  session.dispose();
  await second;
  assert.ok(pending[2].aborted);
  assert.deepEqual(explanations, []);
  assert.deepEqual(panels, []);
});
