import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { ExplorerSession, type PanelPort } from "../../packages/vscode/src/host/session";
import { testRuntime } from "../engine";
import { Dunderstory } from "../../packages/vscode/src/host/project";
import type { Source } from "../../contract/protocol";

test("real scanner and session drive the bundled webview without a desktop window", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "dunderstory-headless-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = join(folder, "shop");
  await cp("fixtures/shop-project/src/shop", root, { recursive: true });
  const modulePath = join(root, "orders.py");
  const example =
    "Compute ``(front - back) / (1 + 10 ** (slope * (x + pec50))) + back``. See :meth:`shop.orders.Order.total`.";
  // Use Python string escapes to keep the fixture's source locations unchanged.
  const source = await readFile(modulePath, "utf8");
  await writeFile(modulePath, source.replace("Order management.", "Order management.\\n\\n" + example));
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 780 }, colorScheme: "dark" });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const project = await Dunderstory.open(root, testRuntime(root));
  let send!: (message: unknown) => void;
  let savedChange!: () => void;
  let opened: Source | undefined;
  const disposable = { dispose() {} };
  const panel: PanelPort = {
    ...disposable,
    reveal() {},
    onDispose: () => disposable,
    onMessage(listener) {
      send = listener;
      return disposable;
    },
    send: (message) =>
      page.evaluate((data) => {
        window.dispatchEvent(new MessageEvent("message", { data }));
        return true;
      }, message),
  };
  const session = new ExplorerSession<string>({
    chooseFolder: async () => ({ path: root, label: "shop" }),
    createPanel: () => panel,
    watch(_, handler) {
      savedChange = handler;
      return disposable;
    },
    schedule(handler, ms) {
      const timer = setTimeout(handler, ms);
      return { dispose: () => clearTimeout(timer) };
    },
    scan: async (_, signal) => (await project.get(signal)).snapshot,
    openSource: async (_, source) => {
      opened = source;
    },
    activeLocation: async () => ({ path: "orders.py", line: 17, isSaved: () => true }),
    explain: (message) => errors.push(message),
  });
  t.after(() => session.dispose());
  await session.exploreFolder(root);
  await page.exposeFunction("sendIntent", send);
  await page.addInitScript(`
    window.acquireVsCodeApi = () => ({
      postMessage: window.sendIntent, getState() {}, setState() {}
    })
  `);
  // Intercept every request locally, including the document. No HTTP server or CDN.
  await page.route("**/*", async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name)
      return route.fulfill({
        contentType: "text/html",
        headers: {
          "Content-Security-Policy":
            "default-src 'none'; style-src 'self'; img-src 'self'; script-src 'nonce-test'",
        },
        body: '<!DOCTYPE html><link href="/map.css" rel="stylesheet"><body class="vscode-dark"><div id="app"></div><script nonce="test" src="/map.js"></script>',
      });
    if (!["map.css", "map.js", "icon.png"].includes(name)) return route.abort();
    await route.fulfill({ path: resolve("packages/vscode/dist", name) });
  });
  await page.goto("https://dunderstory.test/");
  assert.equal(await page.locator(".product-name").innerText(), "Dunderstory");
  assert.match(
    await page.locator(".product .icon-brand").evaluate((el) => getComputedStyle(el).backgroundImage),
    /icon\.png/,
  );
  const status = page.locator("#map-status");
  await status.getByText("4 files parsed", { exact: true }).waitFor();
  const orders = page.getByRole("button", { name: "Module shop.orders", exact: true });
  const moduleDoc = orders.locator(".tile-doc");
  assert.equal(await moduleDoc.innerText(), "Order management.");
  const docBox = await moduleDoc.boundingBox();
  const classBox = await page
    .getByRole("button", { name: "Class shop.orders.Order", exact: true })
    .boundingBox();
  assert.ok(docBox && classBox && docBox.y + docBox.height <= classBox.y);
  await orders.dblclick({ position: { x: 14, y: 12 } });
  await page.locator("[data-crumb-id]").filter({ hasText: "orders" }).waitFor();
  await page.locator("#public-only").check();
  const search = page.locator("#map-search");
  await search.fill("_tiny");
  await page.getByText("No matching symbols").waitFor();
  await search.fill("Order.total");
  await search.press("Enter");
  const methodDoc = page.locator(".tile.kind-method .tile-doc");
  assert.equal(await methodDoc.innerText(), "Calculate the discounted total in cents.");
  await page.locator("#open-source").click();
  await page.waitForFunction(() => document.querySelector(".symbol-name")?.textContent === "total");
  assert.deepEqual(opened, { path: "orders.py", startLine: 12, endLine: 14 });
  const view = (name: string) => page.locator(".view-button").filter({ hasText: name }).click();
  await view("Relationships");
  await page.locator('[data-relationship-kind="call"]').click();
  await page.locator(".insights button").filter({ hasText: "calls discount" }).click();
  assert.deepEqual(opened, { path: "orders.py", startLine: 14, endLine: 14 });
  await page.locator(".relationship-outgoing button").filter({ hasText: "discount" }).click();
  await page.locator(".relationship-incoming button").filter({ hasText: "total" }).click();
  const callTree = page.locator(".relationship-call-tree");
  await callTree.click();
  assert.equal(await page.locator(".call-title .call-depth").innerText(), "2 frames");
  assert.equal(await page.locator(".call-row .call-depth").innerText(), "1 frame");
  await page.locator(".call-line").first().click();
  assert.deepEqual(opened, { path: "orders.py", startLine: 14, endLine: 14 });
  await page.locator(".call-name").filter({ hasText: "discount" }).click();
  await page.locator(".call-controls button").filter({ hasText: "Called by" }).click();
  await page.locator(".call-name").filter({ hasText: "Order.total" }).click();
  await callTree.click();
  await page.locator(".relationship-diagram").click();
  const network = page.locator("svg.network");
  await network.waitFor();
  const fit = await network.getAttribute("viewBox");
  assert.doesNotMatch(fit!, /NaN/);
  await page.locator('.network-controls [aria-label="Zoom in"]').click();
  assert.notEqual(await network.getAttribute("viewBox"), fit);
  await page.locator('.network-controls [aria-label="Fit"]').click();
  assert.equal(await network.getAttribute("viewBox"), fit);
  const discount = network.locator('.network-node[aria-label$=".discount"] circle');
  const connection = network.locator(".network-edge").filter({ hasText: "discount" }).first();
  const originalPath = await connection.getAttribute("d");
  const nodeCenter = async () => {
    const box = (await discount.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const { x, y } = await nodeCenter();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 35, y - 24, { steps: 5 });
  assert.notEqual(await connection.getAttribute("d"), originalPath);
  await page.mouse.up();
  const moved = await nodeCenter();
  assert.ok(Math.abs(moved.x - x - 35) < 1 && Math.abs(moved.y - y + 24) < 1);
  assert.equal(await network.getAttribute("viewBox"), fit);
  assert.equal(await page.locator(".symbol-name").innerText(), "total");
  await discount.click();
  assert.ok(Math.abs((await nodeCenter()).x - moved.x) < 1);
  await page.locator('.network-controls [aria-label="Reset layout"]').click();
  assert.equal(await connection.getAttribute("d"), originalPath);
  await page.locator(".symbol-name").filter({ hasText: "discount" }).waitFor();
  await page.locator(".relationship-diagram").click();
  await page.locator(".relationship-incoming button").filter({ hasText: "total" }).click();
  await view("Complexity");
  await methodDoc.waitFor({ state: "visible" });
  assert.match(await page.locator(".score-summary").innerText(), /Within limit of 15/);
  await view("Structure");
  await session.revealCurrentSymbol();
  await page.locator(".symbol-name").filter({ hasText: "_tiny" }).waitFor();
  assert.equal(await page.locator("#public-only").isChecked(), false);
  await page.setViewportSize({ width: 520, height: 760 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator("body").evaluate((body) => {
    body.setAttribute("class", "vscode-light");
  });
  const report = join(root, "report.py");
  const original = await readFile(report);
  await writeFile(report, "def broken(:\n");
  savedChange();
  await status.filter({ hasText: "report.py" }).waitFor();
  const rect = await status.boundingBox();
  assert.ok(rect && rect.y + rect.height <= 760);
  await writeFile(report, original);
  savedChange();
  await status.getByText("4 files parsed", { exact: true }).waitFor();
  assert.equal(await page.locator(".symbol-name").innerText(), "_tiny");
  const nested = Array.from({ length: 6 }, (_, i) => "    ".repeat(i + 1) + "if x:").join("\n");
  await writeFile(report, "def complicated(x):\n" + nested + "\n" + "    ".repeat(7) + "return x\n");
  savedChange();
  await page.locator(".crumb").first().click();
  await view("Complexity");
  const top = page.locator(".ranked-symbol").first();
  await top.filter({ hasText: "complicated" }).waitFor();
  assert.equal(await top.locator(".score-badge").innerText(), "21");
  const moduleArea = (name: string) =>
    page
      .locator(`.tile.kind-module[title^="shop.${name} ·"]`)
      .evaluate((cell) => cell.clientWidth * cell.clientHeight);
  assert.ok((await moduleArea("report")) > (await moduleArea("orders")));
  await top.click();
  await page.locator(".insights button").filter({ hasText: "Line 7" }).click();
  assert.deepEqual(opened, { path: "report.py", startLine: 7, endLine: 8 });
  await page.getByLabel("Complexity limit").fill("21");
  await page.getByLabel("Complexity limit").press("Enter");
  assert.match(await page.locator(".score-summary").innerText(), /Within limit of 21/);
  await search.fill("shop.orders");
  await search.press("Enter");
  const docs = page.locator(".doc-text").first();
  assert.match(await docs.locator("code").first().innerText(), /10 \*\* \(slope/);
  assert.equal(await docs.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await page.getByRole("button", { name: "Raw docstring" }).click();
  assert.ok((await docs.textContent())?.includes(example));
  await page.getByRole("button", { name: "Raw docstring" }).click();
  await docs.getByRole("button", { name: "shop.orders.Order.total" }).click();
  await page.locator(".symbol-name").filter({ hasText: "total" }).waitFor();
  assert.deepEqual(errors, []);
});
