import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, cp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { defaults } from "../../src/host/quality";
import { settings } from "../../src/host/evidence";
import { openScope } from "../../src/host/repository";
import { Points } from "../../src/host/points";
import { ReviewController } from "../../src/host/controller";
import { ExplorerSession, type PanelPort } from "../../src/host/session";

test("bundled quality review drives the map, evidence and checkpoint picker", async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "review-browser-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "project");
  await cp("fixtures/shop-project", root, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1430, height: 840 }, colorScheme: "dark" });
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const python =
    process.env.DUNDERSTORY_TEST_PYTHON ||
    resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const repo = await openScope(join(root, "src/shop"), root);
  const config = settings((k) => (k === "thresholds" ? { cognitive: [1, 2] } : undefined), defaults);
  const points = new Points(
    repo,
    { workspace: root, extension: process.cwd(), storage: join(temp, "store"), python },
    config,
  );
  let copied = "";
  const review = new ReviewController(points, {
    settings: () => config,
    confirm: async () => true,
    input: async () => "Before",
    pick: async (_, items) => items[0].id,
    problems() {},
    configure: async () => {},
    copy: async (text) => {
      copied = text;
    },
  });
  const deliver = (m: unknown) =>
    page.evaluate((data) => {
      window.dispatchEvent(new MessageEvent("message", { data }));
      return true;
    }, m);
  let send!: (message: unknown) => void;
  const empty = { dispose() {} };
  const panel: PanelPort = {
    ...empty,
    reveal() {},
    send: deliver,
    sendReview: (m) => void deliver(m),
    onDispose: () => empty,
    onMessage: (listener) => {
      send = listener;
      return empty;
    },
  };
  const session = new ExplorerSession<string>({
    chooseFolder: async () => ({ path: root, label: "shop", review }),
    watch: () => empty,
    createPanel: () => panel,
    scan: (_, signal) => review.scan(signal),
    schedule: () => empty,
    openSource: async () => {},
    activeLocation: async () => ({ path: "", line: 0, isSaved: () => true }),
    explain: (msg) => errors.push(msg),
  });
  t.after(() => session.dispose());
  await session.exploreFolder(root);
  await page.exposeFunction("sendIntent", send);
  await page.addInitScript(
    "window.acquireVsCodeApi=()=>({postMessage:window.sendIntent,getState(){},setState(){}})",
  );
  await page.route("**/*", (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name)
      return route.fulfill({
        contentType: "text/html",
        body: '<!DOCTYPE html><link href="/map.css" rel="stylesheet"><div id="app"></div><script src="/map.js"></script>',
      });
    return ["map.css", "map.js", "icon.png"].includes(name)
      ? route.fulfill({ path: resolve("dist", name) })
      : route.abort();
  });
  await page.goto("https://dunderstory.test/");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Health").waitFor();
  assert.equal(await page.locator(".breadcrumbs button").last().textContent(), "shop");
  await button("Save checkpoint").click();
  await page.locator(".review-progress").filter({ hasText: "Saved checkpoint" }).waitFor();

  assert.equal((await points.store!.list()).length, 1);
  await writeFile(
    join(root, "src/shop/report.py"),
    "def review(x):\n    if x:\n        if x > 1:\n            return x\n    return 0\n",
  );
  await session.refresh();
  await page.locator(".finding[data-priority=high]").first().click();
  await button("Changes").click();
  await page.locator(".finding-rail summary").filter({ hasText: "Added" }).first().waitFor();
  await page.getByLabel("Metric layer").selectOption("nesting");
  await button("Architecture").click();
  await page.locator(".architecture table").waitFor();
  await button("Report").click();
  await page.locator("dialog[open] article").waitFor();
  await button("Copy Markdown").click();
  await button("Close").click();
  assert.ok(copied.length > 10);
  await button("Health").click();
  await button("Structure").click();
  await page.locator(".review-detail summary").filter({ hasText: "Impact" }).click();
  await page.locator(".impact-paths > *").first().waitFor();
  await page.screenshot({ path: ".build/quality-review.png" });
  await page.setViewportSize({ width: 550, height: 800 });
  await page.locator(".review-actions button").filter({ hasText: "Findings" }).click();
  await page.locator(".finding-rail").waitFor();
  assert.deepEqual(errors, []);
});
