import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import type { Relationship, Snapshot, TreeNode } from "../../contract/protocol";
import { callDepths } from "../../packages/vscode/src/map/callTree";
import { networkData } from "../../packages/vscode/src/map/network";
import { indexSnapshot } from "../../packages/vscode/src/map/layout";
import { relationships, renderGraph } from "../../packages/vscode/src/map/relationships";

function node(id: string, kind: TreeNode["kind"], parentId: string | null, isPublic = true): TreeNode {
  return {
    id,
    kind,
    parentId,
    name: id.split(".").at(-1)!,
    qualifiedName: id,
    public: isPublic,
    attributes: [],
    imports: [],
    bases: [],
  };
}

function edge(source: string, target: string, kind: Relationship["kind"], line = 1): Relationship {
  return { source, target, kind, line };
}

function index(nodes: TreeNode[]) {
  const snapshot: Snapshot = { v: 1, rootId: nodes[0].id, filesSeen: 0, filesParsed: 0, issues: [], nodes };
  return indexSnapshot(snapshot);
}

const packageNode = node("repo", "package", null);
const a = node("repo.a", "module", packageNode.id);
const b = node("repo.b", "module", packageNode.id);

test("symbol, class, and module views keep relationships at their respective levels", () => {
  const owner = node("repo.a.Client", "class", a.id);
  const method = node("repo.a.Client.fetch", "method", owner.id);
  const ctor = node("repo.a.Client.__init__", "method", owner.id, false);
  const internal = node("repo.a.Client._handle", "method", owner.id, false);
  const dependency = node("repo.b.Store", "class", b.id);
  const write = node("repo.b.Store.write", "method", dependency.id);
  const helpers = [owner, method, ctor, internal, dependency, write];
  const edges = [
    edge(a.id, b.id, "import"),
    edge(owner.id, dependency.id, "inherit"),
    edge(method.id, write.id, "call"),
    edge(method.id, write.id, "call"),
    edge(method.id, dependency.id, "type", 2),
    edge(ctor.id, dependency.id, "call", 3),
    edge(method.id, internal.id, "call", 4),
    edge(method.id, method.id, "call", 5),
    edge(a.id, "outside", "import", 6),
  ];
  const tree = index([packageNode, a, b, ...helpers]);
  const all = relationships(tree, edges, false);
  assert.deepEqual(all.neighbors(owner.id).outgoing, [
    {
      id: dependency.id,
      kinds: ["inherit", "call", "type"],
      count: 4,
    },
  ]);
  assert.deepEqual(all.neighbors(dependency.id).incoming, [
    {
      id: owner.id,
      kinds: ["inherit", "call", "type"],
      count: 4,
    },
  ]);
  assert.deepEqual(all.neighbors(a.id).outgoing, [
    {
      id: b.id,
      kinds: ["import", "inherit", "call", "type"],
      count: 5,
    },
  ]);
  assert.deepEqual(all.neighbors(write.id).incoming, [{ id: method.id, kinds: ["call"], count: 1 }]);
  assert.deepEqual(
    new Set(all.neighbors(method.id).outgoing.map(({ id }) => id)),
    new Set([internal.id, method.id, dependency.id, write.id]),
  );
  assert.deepEqual(all.cycles, []);
  assert.deepEqual(all.references(owner.id, "call"), [edges[2], edges[5]]);
  assert.deepEqual(all.references(b.id, "type"), [edges[4]]);
  assert.deepEqual(all.references(method.id, "call"), [edges[2], edges[6], edges[7]]);

  const publicGraph = relationships(tree, edges, true);
  assert.deepEqual(publicGraph.neighbors(owner.id).outgoing, [
    {
      id: dependency.id,
      kinds: ["inherit", "call", "type"],
      count: 3,
    },
  ]);
  assert.equal(
    publicGraph.neighbors(method.id).outgoing.some(({ id }) => id === internal.id),
    false,
  );
  assert.deepEqual(publicGraph.neighbors(ctor.id), { incoming: [], outgoing: [] });
});

test("cycle groups follow only directed imports, with no cycles inferred from the hierarchy", () => {
  const c = node("repo.c", "module", packageNode.id);
  const d = node("repo.d", "module", packageNode.id);
  const e = node("repo.e", "module", packageNode.id);
  const f = node("repo.f", "module", packageNode.id);
  const g = node("repo.g", "module", packageNode.id);
  const decl = node("repo.d.work", "function", d.id);
  const graph = relationships(
    index([packageNode, a, b, c, d, e, f, g, decl]),
    [
      edge(packageNode.id, a.id, "import"),
      edge(a.id, b.id, "import"),
      edge(b.id, c.id, "import"),
      edge(c.id, a.id, "import"),
      edge(c.id, packageNode.id, "call"),
      edge(c.id, d.id, "import"),
      edge(d.id, c.id, "use"),
      edge(d.id, decl.id, "import"),
      edge(d.id, f.id, "import"),
      edge(e.id, e.id, "import"),
      edge(f.id, g.id, "import"),
      edge(g.id, f.id, "import"),
    ],
    false,
  );
  assert.deepEqual(graph.cycles, [[a.id, b.id, c.id], [e.id], [f.id, g.id]]);
});

test("deferred and type-only dependencies stay visible outside import-time cycles", () => {
  for (const importContext of ["deferred", "type-only"] as const) {
    const back = { ...edge(b.id, a.id, "import", 2), importContext };
    const graph = relationships(index([packageNode, a, b]), [edge(a.id, b.id, "import"), back], false);
    assert.deepEqual(graph.cycles, []);
    assert.deepEqual(graph.references(b.id, "import"), [edge(a.id, b.id, "import"), back]);
  }
});

test("cycle detection handles long import paths", () => {
  const modules = Array.from({ length: 15_000 }, (_, i) => node(`repo.m${i}`, "module", packageNode.id));
  const edges = modules.slice(1).map((module, i) => edge(modules[i].id, module.id, "import"));
  const last = modules.at(-1)!;
  const other = modules.at(-2)!;
  edges.push(edge(last.id, other.id, "import"));
  const graph = relationships(index([packageNode, ...modules]), edges, false);
  assert.deepEqual(graph.cycles, [[other.id, last.id]]);
});

test("the root opens an overview with cycle navigation, and selecting its package opens root links", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const panel = dom.window.document.querySelector("main")!;
  const graph = relationships(
    index([packageNode, a, b]),
    [edge(packageNode.id, a.id, "import"), edge(a.id, b.id, "import"), edge(b.id, a.id, "import")],
    false,
  );
  function open(node: TreeNode) {
    renderGraph(panel, graph, node, open);
  }
  open(packageNode);
  assert.equal(panel.querySelector("h2")?.textContent, "Dependency overview");
  assert.equal(panel.querySelectorAll(".relationship-cycle-module").length, 2);
  panel
    .querySelector<HTMLButtonElement>(`.relationship-ranked-module[data-node-id="${packageNode.id}"]`)!
    .click();
  assert.equal(panel.querySelector("h2")?.textContent, packageNode.name);
  assert.equal(
    panel.querySelector(".relationship-outgoing .relationship-card")?.getAttribute("data-node-id"),
    a.id,
  );
  panel.querySelector<HTMLButtonElement>(".relationship-mode")!.click();
  assert.equal(panel.querySelector("h2")?.textContent, "Dependency overview");
  panel.querySelector<HTMLButtonElement>(`.relationship-cycle-module[data-node-id="${b.id}"]`)!.click();
  assert.equal(panel.querySelector("h2")?.textContent, b.name);
  assert.equal(
    panel.querySelector(".relationship-cycle-module[aria-current]")?.getAttribute("data-node-id"),
    b.id,
  );
});

test("filtering preserves button focus and follows dependency nodes with the same filter", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const panel = document.querySelector("main")!;
  const c = node("repo.c", "module", packageNode.id);
  const graph = relationships(
    index([packageNode, a, b, c]),
    [edge(a.id, b.id, "import"), edge(a.id, c.id, "call"), edge(c.id, b.id, "call")],
    false,
  );
  function open(node: TreeNode) {
    renderGraph(panel, graph, node, open);
  }
  open(a);
  const filter = panel.querySelector<HTMLButtonElement>("[data-relationship-kind=call]")!;
  filter.focus();
  filter.click();
  assert.equal(document.activeElement, filter);
  assert.equal(filter.getAttribute("aria-pressed"), "true");
  assert.equal(panel.querySelectorAll(".relationship-card").length, 1);
  const dependency = panel.querySelector<HTMLButtonElement>(".relationship-outgoing [data-node-id]")!;
  assert.equal(dependency.dataset.nodeId, c.id);
  dependency.focus();
  dependency.click();
  assert.equal(panel.querySelector("h2")?.textContent, c.name);
  assert.equal(panel.querySelector("[data-relationship-kind=call]")?.getAttribute("aria-pressed"), "true");
  assert.equal(
    panel.querySelector(".relationship-incoming [data-node-id]")?.getAttribute("data-node-id"),
    a.id,
  );
  assert.equal(
    panel.querySelector(".relationship-outgoing [data-node-id]")?.getAttribute("data-node-id"),
    b.id,
  );
  assert.equal(document.activeElement?.getAttribute("data-relationship-focus"), "");
});

test("diagram follows filtered links across hops and switches aggregation level", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const panel = dom.window.document.querySelector("main")!;
  const first = node("repo.a.first", "function", a.id);
  const next = node("repo.a.next", "function", a.id);
  const last = node("repo.b.last", "function", b.id);
  const hidden = node("repo.b.hidden", "function", b.id, false);
  const graph = relationships(
    index([packageNode, a, b, first, next, last, hidden]),
    [
      edge(first.id, next.id, "call"),
      edge(next.id, last.id, "call"),
      edge(next.id, last.id, "call", 2),
      edge(last.id, first.id, "type"),
      edge(first.id, hidden.id, "call"),
    ],
    true,
  );
  function open(node: TreeNode) {
    renderGraph(panel, graph, node, open);
  }
  open(first);
  const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
  click(".relationship-diagram");
  const nodes = () => panel.querySelectorAll(".network-node").length;
  const links = () => panel.querySelectorAll(".network-edge").length;
  assert.equal(nodes(), 3);
  assert.equal(links(), 3);
  click("[data-relationship-kind=call]");
  assert.equal(links(), 2);
  click('[aria-label="1 hop"]');
  assert.equal(nodes(), 2);
  click('[aria-label="2 hops"]');
  assert.equal(nodes(), 3);
  click('[aria-label="Modules"]');
  assert.equal(nodes(), 2);
  assert.equal(links(), 1);
  assert.match(panel.querySelector(".network-edge title")!.textContent!, /repo.a → repo.b · call \(2\)/);
  click("[data-relationship-kind=inherit]");
  assert.equal(nodes(), 0);
  assert.match(panel.textContent!, /No matching module links/);
});

test("large networks retain the selection and prioritize its links", () => {
  const modules = Array.from({ length: 120 }, (_, i) => node("repo.m" + i, "module", packageNode.id));
  const selected = modules.at(-1)!;
  const edges = modules.flatMap((source, i) =>
    modules.slice(i + 1, i + 7).map((target) => edge(source.id, target.id, "import")),
  );
  const graph = relationships(index([packageNode, ...modules]), edges, false);
  const result = networkData(graph, selected, "all", { modules: true, depth: 0 });
  assert.equal(result.total, 120);
  assert.equal(result.points.length, 100);
  assert.equal(result.arcs.length, 400);
  assert.equal(result.clipped, true);
  assert.equal(result.arcs.filter((arc) => arc.target.id === selected.id).length, 6);
});

test("call tree expands by call site, stops cycles per path and opens the caller in both directions", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const panel = dom.window.document.querySelector("main")!;
  const start = node("repo.a.start", "function", a.id);
  const next = node("repo.a.next", "function", a.id);
  const hidden = node("repo.a.hidden", "function", a.id, false);
  start.source = next.source = { path: "a.py", startLine: 1, endLine: 40 };
  const graph = relationships(
    index([packageNode, a, start, next, hidden]),
    [
      edge(start.id, next.id, "call", 12),
      edge(start.id, next.id, "call", 5),
      edge(next.id, start.id, "call", 30),
      edge(start.id, start.id, "call", 15),
      edge(start.id, hidden.id, "call", 6),
      edge(start.id, a.id, "type", 9),
    ],
    true,
  );
  const opened: [string, number][] = [];
  function select(node: TreeNode) {
    renderGraph(panel, graph, node, select, undefined, (caller, line) => opened.push([caller.id, line]));
  }
  const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
  select(packageNode);
  click(".relationship-call-tree");
  assert.equal(panel.querySelectorAll(".call-name").length, 2);
  select(start);
  assert.deepEqual(
    [...panel.querySelectorAll(".call-line")].map((el) => el.textContent),
    ["L5", "L12", "L15"],
  );
  const toggles = panel.querySelectorAll<HTMLButtonElement>(".call-expand");
  assert.equal(toggles.length, 2);
  for (const toggle of toggles) toggle.click();
  assert.equal(panel.querySelectorAll(".call-recursion").length, 3);
  assert.equal(panel.querySelectorAll(".call-expand").length, 2);
  click(".call-tree ul .call-line");
  toggles[0].click();
  assert.equal(panel.querySelector(".call-tree ul")!.hasAttribute("hidden"), true);
  click(".call-controls button:last-child");
  assert.equal(panel.querySelectorAll(".call-expand[aria-expanded=true]").length, 0);
  click(".call-controls button:nth-child(2)");
  click(".call-line");
  assert.deepEqual(opened, [
    [next.id, 30],
    [next.id, 30],
  ]);
  click(".call-name");
  assert.equal(panel.querySelector("h2")?.textContent, next.qualifiedName);
  assert.equal(panel.querySelector(".call-line")?.textContent, "L5");
});

test("call tree pages wide branches and disables unavailable source navigation", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const panel = dom.window.document.querySelector("main")!;
  const graph = relationships(
    index([packageNode, a, b]),
    Array.from({ length: 30 }, (_, i) => edge(a.id, b.id, "call", i + 1)),
    false,
  );
  renderGraph(panel, graph, a, () => {});
  panel.querySelector<HTMLButtonElement>(".relationship-call-tree")!.click();
  assert.equal(panel.querySelectorAll(".call-line:disabled").length, 25);
  panel.querySelector<HTMLButtonElement>(".call-tree .relationship-more")!.click();
  assert.equal(panel.querySelectorAll(".call-line").length, 30);
});

test("call depth counts the longest path, flags reachable cycles and handles long chains", () => {
  const depth = callDepths([
    edge("start", "leaf", "call"),
    edge("start", "via", "call"),
    edge("start", "via", "call", 2),
    edge("via", "leaf", "call"),
    edge("leaf", "loop", "type"),
    edge("loop", "loop", "call"),
    edge("entry", "a", "call"),
    edge("entry", "leaf", "call"),
    edge("a", "b", "call"),
    edge("b", "a", "call"),
    ...Array.from({ length: 10000 }, (_, i) => edge(String(i), String(i + 1), "call")),
  ]);
  assert.equal(depth("start"), 3);
  assert.equal(depth("leaf"), 1);
  assert.equal(depth("entry"), Infinity);
  assert.equal(depth("loop"), Infinity);
  assert.equal(depth("0"), 10001);
});

test("module call depths include leaves, honor visibility and only appear for outgoing paths", (t) => {
  const dom = new JSDOM("<main></main>");
  t.after(() => dom.window.close());
  const panel = dom.window.document.querySelector("main")!;
  const leaf = node("repo.a.alpha", "function", a.id);
  const start = node("repo.a.start", "function", a.id);
  const hidden = node("repo.a.hidden", "function", a.id, false);
  const loop = node("repo.a.loop", "function", a.id);
  const graph = relationships(
    index([packageNode, a, start, leaf, hidden, loop]),
    [
      edge(start.id, leaf.id, "call"),
      edge(leaf.id, hidden.id, "call"),
      edge(loop.id, loop.id, "call"),
      edge(a.id, start.id, "call"),
    ],
    true,
  );
  function select(node: TreeNode) {
    renderGraph(panel, graph, node, select);
  }
  select(a);
  panel.querySelector<HTMLButtonElement>(".relationship-call-tree")!.click();
  assert.deepEqual(
    [...panel.querySelectorAll(".call-entry")].map((el) => el.textContent),
    ["repo.a.loop↻ Recursion", "repo.a.start2 frames", "repo.a.alpha1 frame"],
  );
  select(start);
  assert.equal(panel.querySelector(".call-title .call-depth")?.textContent, "2 frames");
  panel.querySelector<HTMLButtonElement>(".call-controls button:nth-child(2)")!.click();
  assert.equal(panel.querySelector(".call-depth"), null);
});
