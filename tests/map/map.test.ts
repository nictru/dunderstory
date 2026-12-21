import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

import type { HostMessage, MapMessage, Snapshot, TreeNode } from "../../contract/protocol";
import { indexSnapshot, layout, visibleTree } from "../../packages/vscode/src/map/layout";
import { mount } from "../../packages/vscode/src/map/mount";
import type { MapPort, ViewState } from "../../packages/vscode/src/map/mount";

const shop: Snapshot = JSON.parse(readFileSync(new URL("../../fixtures/snapshot.json", import.meta.url), "utf8"));
const partial: Snapshot = JSON.parse(
  readFileSync(new URL("../../fixtures/partial.json", import.meta.url), "utf8"),
);
const order = "shop.orders.Order";
const total = `${order}.total`;
const helper = "shop.orders._tiny";

function node(kind: TreeNode["kind"], id: string, parentId: string | null, publicSymbol = true): TreeNode {
  return {
    kind,
    id,
    parentId,
    public: publicSymbol,
    name: id.split(".").at(-1)!,
    qualifiedName: id,
    attributes: [],
    imports: [],
    bases: [],
  };
}

function recordingMap(initial?: unknown) {
  const dom = new JSDOM("<main id=app></main>");
  const document = dom.window.document;
  const app = document.querySelector<HTMLElement>("#app")!;
  let handler: (message: unknown) => void = () => {};
  let currentState: ViewState | undefined;
  const sent: MapMessage[] = [];
  const port: MapPort = {
    send(message) {
      sent.push(message);
    },
    receive(callback) {
      handler = callback;
      return {
        dispose: () => {
          handler = () => {};
        },
      };
    },
    getState: () => initial,
    setState(state) {
      currentState = structuredClone(state);
    },
  };
  const disposable = mount(app, port);
  const by = <T extends HTMLElement = HTMLButtonElement>(selector: string) => {
    const result = document.querySelector<T>(selector);
    assert.ok(result, `Missing ${selector}`);
    return result;
  };
  const key = (target: EventTarget, value: string, modifiers: KeyboardEventInit = {}) =>
    target.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...modifiers }),
    );
  const host = (message: HostMessage) => handler(message);
  const reset = (scope = "one") => host({ type: "reset", v: 1, scope, label: "shop" });
  const publish = (data = shop, revision = 1, scope = "one") =>
    host({ type: "snapshot", v: 1, scope, revision, data });
  const reveal = (id: string, revision = 1, attributeIndex?: number) =>
    host({
      type: "reveal",
      v: 1,
      scope: "one",
      revision,
      id,
      ...(attributeIndex === undefined ? {} : { attributeIndex }),
    });
  const search = (query: string) => {
    const input = by<HTMLInputElement>("#map-search");
    input.value = query;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    return input;
  };
  const selected = () => by(".inspector-body").dataset.selectedId;
  const crumb = () => by("[aria-current=location]").dataset.crumbId;
  const tile = (id: string) => by(`[data-node-id="${id}"]`);
  const resize = (width: number, height: number) => {
    const stage = by(".map-stage");
    Object.defineProperty(stage, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(stage, "clientHeight", { value: height, configurable: true });
    dom.window.dispatchEvent(new dom.window.Event("resize"));
  };
  return {
    by,
    key,
    sent,
    host,
    reset,
    publish,
    reveal,
    search,
    selected,
    crumb,
    tile,
    resize,
    document,
    window: dom.window,
    unsafe: (message: unknown) => handler(message),
    state: () => currentState!,
    dispose: () => {
      disposable.dispose();
      dom.window.close();
    },
  };
}

test("D3 allocates sibling areas by inclusive definition weight and fills class interiors", () => {
  const index = indexSnapshot(shop);
  const tree = visibleTree(index, false);
  const width = 1000;
  const height = 600;
  const tiles = layout(tree, "shop", width, height);
  const orders = tiles.find((tile) => tile.node.id === "shop.orders")!;
  const pricing = tiles.find((tile) => tile.node.id === "shop.pricing")!;
  const classBox = tiles.find((tile) => tile.node.id === order)!;
  const methodBox = tiles.find((tile) => tile.node.id === total)!;
  assert.ok(Math.abs((orders.width * orders.height) / (pricing.width * pricing.height) - 3) < 0.1);
  assert.equal(tree.definitions.get("shop"), 5);
  assert.equal(classBox.height - methodBox.height, 32);
  assert.equal(classBox.width - methodBox.width, 8);
  assert.equal(methodBox.y - classBox.y, 28);

  const emptyModule = node("module", "shop.empty", "shop");
  emptyModule.attributes.push({ name: "a", public: true });
  emptyModule.imports.push("import pathlib");
  const withEmpty = visibleTree(indexSnapshot({ ...shop, nodes: [...shop.nodes, emptyModule] }), false);
  const withEmptyTiles = layout(withEmpty, "shop", width, height);
  const empty = withEmptyTiles.find((tile) => tile.node.id === emptyModule.id)!;
  const other = withEmptyTiles.find((tile) => tile.node.id === "shop.report")!;
  assert.ok(Math.abs((empty.width * empty.height) / (other.width * other.height) - 1) < 0.05);
  assert.equal(withEmpty.definitions.get(emptyModule.id), 0);
});

test("click inspects, double-click focuses, source opens only through an explicit ID action", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  assert.deepEqual(ui.sent, [{ v: 1, type: "ready" }]);
  ui.reset();
  ui.publish();
  assert.equal(ui.selected(), "shop");
  const module = ui.tile("shop.orders");
  module.click();
  assert.equal(ui.selected(), "shop.orders");
  assert.equal(ui.crumb(), "shop");
  assert.equal(ui.sent.length, 1);
  module.dispatchEvent(new ui.window.MouseEvent("dblclick", { bubbles: true }));
  assert.equal(ui.crumb(), "shop.orders");
  ui.tile(total).click();
  assert.equal(ui.selected(), total);
  assert.equal(ui.by(".code-block").textContent, "total(amount: int) -> int");
  assert.match(ui.by(".doc-text").textContent!, /discounted total/);
  assert.match(ui.by(".code-list").textContent!, /import decimal as dec/);
  ui.by("#open-source").click();
  assert.deepEqual(ui.sent.at(-1), { v: 1, type: "openSource", scope: "one", revision: 1, id: total });
  ui.key(ui.document, "Escape");
  assert.equal(ui.crumb(), "shop");
  ui.by("#refresh").click();
  assert.deepEqual(ui.sent.at(-1), { v: 1, type: "refresh", scope: "one" });
});

test("boxes preview plain text from the first paragraph and update on resize and refresh", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  const data = structuredClone(shop);
  const method = data.nodes.find((node) => node.id === total)!;
  method.doc = "  Calculate <amount>\n  after discounts.\n \nArgs:\n    amount: In cents.";
  ui.reset();
  ui.publish(data);
  const preview = (id: string) => ui.tile(id).querySelector(".tile-doc");
  assert.equal(preview("shop.orders")?.textContent, "Order management.");
  assert.equal(preview(helper), null);
  ui.resize(420, 300);
  assert.equal(preview("shop.orders"), null);
  ui.by('[aria-label="Zoom in"]').click();
  ui.by('[aria-label="Zoom in"]').click();
  assert.equal(preview("shop.orders")?.textContent, "Order management.");
  ui.reveal(total);
  assert.equal(preview(total)?.textContent, "Calculate <amount> after discounts.");
  assert.equal(preview(total)?.childElementCount, 0);
  assert.equal(ui.by(".doc-text h4").textContent, "Args");
  ui.by(".doc-toggle").click();
  assert.equal(ui.by(".doc-text.is-raw").textContent, method.doc);
  ui.by(".doc-toggle").click();
  assert.match(ui.by(".doc-text p").textContent!, /Calculate <amount>/);
  ui.resize(125, 300);
  assert.equal(preview(total), null);
  ui.resize(500, 40);
  assert.equal(preview(total), null);
  ui.resize(500, 300);
  ui.by(".views button:nth-child(3)").click();
  assert.equal(preview(total)?.textContent, "Calculate <amount> after discounts.");
  method.doc = "Updated.";
  ui.publish(data, 2);
  assert.equal(preview(total)?.textContent, "Updated.");
  delete method.doc;
  ui.publish(data, 3);
  assert.equal(preview(total), null);
  assert.equal(ui.tile(total).hasAttribute("aria-description"), false);
});

test("Python references navigate to exact definitions and previews contain only the readable text", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  const data = structuredClone(shop);
  const orders = data.nodes.find((node) => node.id === "shop.orders")!;
  orders.doc = "Compute **totals** with :py:meth:`~shop.orders.Order.total` and ``x ** 2``.\n\nSee :func:`outside.concat`.";
  data.nodes.find((node) => node.id === order)!.attributes[0].doc = "The **currency** as `str`.";
  ui.reset();
  ui.publish(data);
  const module = ui.tile("shop.orders");
  assert.equal(module.querySelector(".tile-doc")?.textContent, "Compute totals with total and x ** 2.");
  module.click();
  assert.equal(ui.by(".doc-text button").textContent, "total");
  assert.equal(ui.by(".doc-text p:last-child code").textContent, "outside.concat");
  assert.equal(ui.document.querySelectorAll(".doc-text button").length, 1);
  ui.by(".doc-text button").click();
  assert.equal(ui.selected(), total);
  ui.reveal(order);
  assert.equal(ui.by(".attribute .doc-text strong").textContent, "currency");
  assert.equal(ui.by(".attribute .doc-text code").textContent, "str");
});

test("small children collapse at narrow widths and remain reachable from members and search", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  const functions = Array.from({ length: 240 }, (_, i) =>
    node("function", `shop.orders.member_${i}`, "shop.orders"),
  );
  ui.reset();
  ui.publish({ ...shop, nodes: [...shop.nodes, ...functions] });
  ui.resize(500, 285);
  assert.equal(ui.tile("shop.orders").dataset.collapsed, "true");
  assert.equal(ui.tile("shop.orders").querySelector(".tile-doc")?.textContent, "Order management.");
  assert.equal(ui.document.querySelector(`[data-node-id="${helper}"]`), null);
  ui.tile("shop.orders").click();
  const row = ui.by(`[data-member-id="${helper}"]`);
  row.focus();
  ui.key(row, "ArrowDown");
  assert.notEqual(ui.document.activeElement, row);
  ui.key(ui.document.activeElement!, "Home");
  assert.equal(ui.document.activeElement, ui.by(".member-list button"));
  row.click();
  assert.equal(ui.selected(), helper);
  const selectedRow = ui.by(`[data-member-id="${helper}"]`);
  selectedRow.focus();
  ui.key(selectedRow, " ");
  assert.equal(ui.crumb(), "shop.orders");
  ui.by(".more-members").click();
  const nextPageMember = ui.document.activeElement as HTMLButtonElement;
  const nextPageId = nextPageMember.dataset.memberId;
  assert.ok(nextPageId);
  nextPageMember.click();
  assert.equal(ui.selected(), nextPageId);
  assert.equal((ui.document.activeElement as HTMLElement).dataset.memberId, nextPageId);
  ui.key(ui.document, "f", { ctrlKey: true });
  const search = ui.search("SHOP.ORDERS.MEMBER_239");
  assert.equal(ui.document.activeElement, search);
  ui.key(search, "ArrowDown");
  const result = ui.by('[data-search-id="shop.orders.member_239"]');
  assert.equal(ui.document.activeElement, result);
  result.click();
  assert.equal(ui.selected(), "shop.orders.member_239");
  assert.equal(ui.crumb(), "shop.orders");
  assert.equal(ui.by("#search-results").hidden, true);
  assert.equal(ui.tile("shop.orders.member_239").getAttribute("aria-pressed"), "true");
});

test("filtering uses definition ancestry and reveals hidden attributes on explicit request", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  const privateClass = node("class", "shop.orders._Internal", "shop.orders", false);
  const publicMethod = node("method", "shop.orders._Internal.exposed", privateClass.id);
  const data = structuredClone(shop);
  data.nodes.push(privateClass, publicMethod);
  data.nodes
    .find((candidate) => candidate.id === order)!
    .attributes.push({
      name: "_secret",
      public: false,
      source: { path: "orders.py", startLine: 8, endLine: 8 },
    });
  ui.reset();
  ui.publish(data);
  ui.reveal(order);
  const filter = ui.by<HTMLInputElement>("#public-only");
  filter.click();
  assert.equal(ui.document.querySelector(`[data-node-id="${helper}"]`), null);
  assert.equal(ui.document.querySelector(`[data-node-id="${privateClass.id}"]`), null);
  assert.equal(ui.document.querySelector('[data-attribute-open="1"]'), null);
  ui.search("exposed");
  assert.match(ui.by("#search-results").textContent!, /No matching symbols/);
  ui.reveal(order, 1, 1);
  assert.equal(filter.checked, false);
  assert.match(ui.by("[data-attribute-revealed]").textContent!, /_secret/);
  assert.match(ui.by("#map-status").textContent!, /Public only turned off/);
  ui.by('[data-attribute-open="1"]').click();
  assert.deepEqual(ui.sent.at(-1), {
    v: 1,
    type: "openSource",
    scope: "one",
    revision: 1,
    id: order,
    attributeIndex: 1,
  });
  filter.click();
  ui.reveal(publicMethod.id);
  assert.equal(filter.checked, false);
  assert.equal(ui.selected(), publicMethod.id);
  assert.equal(ui.crumb(), privateClass.id);
});

test("refresh reconciles IDs and ancestors, surfaces partial and stale results and rejects old scopes", (t) => {
  const ui = recordingMap();
  t.after(ui.dispose);
  ui.reset();
  ui.unsafe({ type: "snapshot", v: 2, scope: "one", revision: 1, data: shop });
  assert.equal(ui.selected(), "");
  ui.publish();
  ui.reveal(total);
  ui.host({ type: "scanning", v: 1, scope: "one" });
  assert.match(ui.by("#map-status").textContent!, /Scanning/);
  ui.publish(partial, 2);
  assert.equal(ui.selected(), total);
  assert.match(ui.by("#map-status").textContent!, /broken\.py/);
  assert.equal(ui.by("#open-source").disabled, false);
  assert.match(ui.by(".diagnostic-list").textContent!, /invalid syntax/);

  ui.host({ type: "failure", v: 1, scope: "one", message: "Interpreter exited", stale: true });
  assert.match(ui.by("#map-status").textContent!, /stale.+Interpreter exited/);
  assert.equal(ui.by("#open-source").disabled, true);
  ui.by(".retry").click();
  assert.deepEqual(ui.sent.at(-1), { v: 1, type: "refresh", scope: "one" });

  const reduced = {
    ...shop,
    nodes: shop.nodes.filter((candidate) => candidate.id !== total && candidate.id !== order),
  };
  ui.publish(reduced, 3);
  assert.equal(ui.selected(), "shop.orders");
  assert.equal(ui.crumb(), "shop.orders");
  assert.equal(ui.by(".diagnostics").hidden, true);
  ui.reveal("shop.report", 2);
  assert.equal(ui.selected(), "shop.orders");

  ui.reset("two");
  ui.publish(shop, 5);
  assert.equal(ui.selected(), "");
  ui.host({ type: "failure", v: 1, scope: "two", message: "Python 3.11+ is required", stale: false });
  assert.match(ui.by(".empty-map").textContent!, /Python 3\.11\+/);
  ui.publish({ ...shop, nodes: [node("folder", "shop", null)], filesSeen: 0, filesParsed: 0 }, 1, "two");
  assert.match(ui.by(".empty-map").textContent!, /No Python files found/);
});

test("saved view state rehydrates only within its scope and clamps the viewport as the map resizes", (t) => {
  const ui = recordingMap({
    scope: "one",
    focusedId: order,
    selectedId: total,
    ancestors: { focused: [order, "shop.orders", "shop"], selected: [total, order, "shop.orders", "shop"] },
    query: "total",
    publicOnly: true,
    viewport: { scale: 2, x: -5000, y: -6000 },
  });
  t.after(ui.dispose);
  ui.resize(800, 400);
  ui.reset();
  ui.publish();
  assert.equal(ui.selected(), total);
  assert.equal(ui.crumb(), order);
  assert.equal(ui.by<HTMLInputElement>("#map-search").value, "total");
  assert.equal(ui.by<HTMLInputElement>("#public-only").checked, true);
  assert.deepEqual(ui.state().viewport, { scale: 2, x: -800, y: -400 });
  ui.resize(600, 300);
  assert.deepEqual(ui.state().viewport, { scale: 2, x: -600, y: -300 });
  ui.by('[aria-label="Zoom in"]').click();
  assert.equal(ui.state().viewport.scale, 2.5);
  ui.by('[aria-label="Fit map"]').click();
  assert.deepEqual(ui.state().viewport, { scale: 1, x: 0, y: 0 });
  const stage = ui.by(".map-stage");
  stage.dispatchEvent(
    new ui.window.WheelEvent("wheel", { deltaY: -100, clientX: 100, clientY: 70, cancelable: true }),
  );
  assert.ok(ui.state().viewport.scale > 1);
  const wheelX = ui.state().viewport.x;
  stage.focus();
  ui.key(stage, "ArrowRight");
  assert.ok(ui.state().viewport.x < wheelX);
  ui.reset("two");
  ui.publish(shop, 1, "two");
  assert.equal(ui.selected(), "shop");
  assert.equal(ui.by<HTMLInputElement>("#map-search").value, "");
  assert.equal(ui.by<HTMLInputElement>("#public-only").checked, false);
});

test("the bundled browser entry mounts through the VS Code port and renders source text literally", async (t) => {
  const assets = await build({
    entryPoints: ["packages/vscode/src/map/index.ts"],
    bundle: true,
    platform: "browser",
    loader: { ".png": "file" },
    assetNames: "[name]",
    target: "chrome128",
    outfile: "map.js",
    write: false,
  });
  const script = assets.outputFiles.find((file) => basename(file.path) === "map.js")!.text;
  const css = assets.outputFiles.find((file) => basename(file.path) === "map.css")!.text;
  assert.match(css, /--vscode-editor-background/);
  assert.match(css, /\.vscode-light/);
  assert.match(css, /\.vscode-dark/);
  assert.match(css, /prefers-reduced-motion: no-preference/);

  const dom = new JSDOM("<main id=app></main>", { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const sent: MapMessage[] = [];
  let stored: ViewState | undefined;
  Object.defineProperty(dom.window, "acquireVsCodeApi", {
    value: () => ({
      postMessage: (message: MapMessage) => sent.push(message),
      getState: () => undefined,
      setState: (state: ViewState) => {
        stored = state;
      },
    }),
  });
  dom.window.eval(script);
  const host = (message: HostMessage) =>
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "ready", v: 1 }]);
  const data = structuredClone(shop);
  data.nodes[0].doc = "<img src=x onerror=alert(1)>";
  host({ v: 1, type: "reset", scope: "one", label: "<i>shop</i>" });
  host({ v: 1, type: "snapshot", scope: "one", revision: 1, data });
  assert.equal(stored?.selectedId, "shop");
  assert.equal(dom.window.document.querySelector(".scope-label")?.textContent, "<i>shop</i>");
  assert.equal(dom.window.document.querySelector(".doc-text")?.textContent, data.nodes[0].doc);
  assert.equal(dom.window.document.querySelector("img"), null);
});

test("Complexity sizes boxes by visible score totals and restores definition weights in Structure", (t) => {
  const data = structuredClone(shop);
  const scores = new Map([
    [total, 4],
    [helper, 12],
    ["shop.pricing.discount", 8],
    ["shop.report.report", 0],
  ]);
  for (const node of data.nodes) {
    const score = scores.get(node.id);
    if (score !== undefined) node.complexity = { score, lines: [] };
  }
  const ui = recordingMap();
  t.after(ui.dispose);
  ui.reset();
  ui.publish(data);
  const area = (id: string) => {
    const { width, height } = ui.tile(id).style;
    return parseFloat(width) * parseFloat(height);
  };
  const ratio = () => area("shop.orders") / area("shop.pricing");
  const structure = ratio();
  assert.ok(Math.abs(structure - 3) < 0.1);
  ui.tile("shop.orders").click();
  ui.by(".views button:nth-child(3)").click();
  assert.equal(ui.selected(), "shop.orders");
  assert.ok(Math.abs(ratio() - 2) < 0.1);
  // Allow for the fixed gutters and pixel rounding around the two siblings.
  assert.ok(Math.abs(area(helper) / area(order) - 3) < 0.15);
  assert.match(ui.tile("shop.orders").title, /Total 16 · Peak 12/);
  assert.match(ui.by(".score-help").textContent!, /Total score 16/);
  assert.ok(area("shop.report") > 0);
  ui.by(".views button:first-child").click();
  assert.equal(ratio(), structure);
  ui.by(".views button:nth-child(3)").click();
  ui.by("#public-only").click();
  assert.ok(Math.abs(ratio() - 0.5) < 0.05);
  assert.match(ui.tile("shop.orders").title, /Total 4 · Peak 4/);
  data.nodes.find((node) => node.id === total)!.complexity!.score = 8;
  ui.publish(data, 2);
  assert.ok(Math.abs(ratio() - 1) < 0.05);
  ui.by('[aria-label="Zoom in"]').click();
  ui.by(".views button:first-child").click();
  assert.equal(ui.state().viewport.scale, 1.25);
  assert.equal(ui.tile("shop.orders").getAttribute("aria-pressed"), "true");
});

test("explicitly suppressed complexity stays separate from missing scores", () => {
  const data = structuredClone(shop);
  data.nodes.find((node) => node.id === total)!.complexitySuppression = { scoreWithoutIgnore: 0 };
  const map = recordingMap();
  map.reset();
  map.publish(data);
  map.by(".views button:nth-child(3)").click();
  assert.match(map.by(".score-summary").textContent!, /3 unscored · 1 suppressed/);
  map.tile(total).click();
  assert.match(map.by(".score-summary").textContent!, /Suppressed.*Complexipy ignore/);
  map.dispose();
});

test("complexity rolls up peaks, excludes hidden definitions and keeps unmeasured code distinct from zero", () => {
  const data = structuredClone(shop);
  const setScore = (id: string, score: number) => {
    data.nodes.find((node) => node.id === id)!.complexity = { score, lines: [] };
  };
  setScore(total, 15);
  setScore(helper, 31);
  setScore("shop.pricing.discount", 0);
  const map = recordingMap();
  map.reset();
  map.publish(data);
  map.by('.views button:nth-child(3)').click();
  assert.equal(map.tile("shop.orders").dataset.band, "high");
  assert.equal(map.tile("shop.pricing").dataset.band, "within");
  assert.equal(map.tile("shop.report").dataset.band, "unknown");
  assert.match(map.by(".score-summary").textContent!, /1 of 3 above 15 · 1 unscored/);
  assert.equal(map.by(".ranked-symbol").title, helper);
  map.by("#public-only").click();
  assert.equal(map.tile("shop.orders").dataset.band, "within");
  assert.equal(map.by(".ranked-symbol").title, total);
  const input = map.by<HTMLInputElement>(".limit-label input");
  input.value = "10";
  input.dispatchEvent(new map.window.Event("change"));
  assert.equal(map.tile("shop.orders").dataset.band, "over");
  map.by(".ranked-symbol").click();
  assert.equal(map.selected(), total);
  setScore(total, 5);
  map.publish(data, 2);
  assert.equal(map.state().limit, 10);
  assert.match(map.by(".score-summary").textContent!, /Within limit of 10/);
  map.dispose();
});
