// Full desktop acceptance test in a disposable profile with the built VSIX installed.
import { _electron as electron, errors } from "playwright-core";
import { resolveCliPathFromVSCodeExecutablePath } from "@vscode/test-electron";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { testProfile } from "./vscode.mjs";
import manifest from "../packages/vscode/package.json" with { type: "json" };

const env = await testProfile();
let app, page;
try {
  const vsix = resolve(`${manifest.name}-${manifest.version}.vsix`);
  execFileSync(
    resolveCliPathFromVSCodeExecutablePath(env.executable),
    [...env.flags, "--install-extension", vsix, "--force"],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  app = await electron.launch({
    executablePath: env.executable,
    args: [
      ...env.flags,
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-updates",
      "--disable-telemetry",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      env.workspace,
    ],
    timeout: 20000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => console.warn(error.message));
  await page.route(/^https?:/, (route) => route.abort());
  // The Activity Bar must work before any map tab has been opened.
  const activity = page.locator(".activitybar");
  const sidebar = page.locator(".part.sidebar");
  await activity.locator('[aria-label^="Dunderstory"]').first().click();
  const candidate = sidebar.getByText("No internal uses", { exact: true });
  // A clean profile provisions the workspace interpreter on first use.
  await candidate.waitFor({ timeout: 180_000 });
  assert.equal(await page.locator("iframe.webview").count(), 0);
  await candidate.click();
  await page.locator(".tab").filter({ hasText: "orders.py" }).first().waitFor();
  await page.getByText("Ln 17, Col 1", { exact: true }).waitFor();
  await writeFile(join(env.workspace, "pyproject.toml"), "[tool.dunderstory.thresholds]\nlines = [1, 2]\n");
  await sidebar.getByText("report.py", { exact: true }).waitFor();
  const filter = sidebar.locator('[aria-label*="Show Active File Only"]:visible');
  await filter.click();
  await sidebar.getByText("report.py", { exact: true }).waitFor({ state: "hidden" });
  await candidate.waitFor();
  await sidebar.getByText("Code lines 2", { exact: true }).first().waitFor();
  await filter.click();
  await sidebar.getByText("report.py", { exact: true }).waitFor();
  // Exercise the Problems toggle and a real default-threshold warning in the same file.
  const demo = join(env.workspace, "src/shop/shipping.py");
  await rm(join(env.workspace, "pyproject.toml"));
  await copyFile("fixtures/shipping.py", demo);
  const shipping = sidebar.getByText("shipping.py", { exact: true });
  await shipping.waitFor();
  await shipping.click();
  const warning = sidebar.getByText("Complexity 31", { exact: true });
  await warning.click();
  await page.getByText("Ln 4, Col 1", { exact: true }).waitFor();
  const more = sidebar.locator('[aria-label*="More Actions"]:visible').first();
  const toggle = page.getByText("Show Confirmed Findings in Problems", { exact: false }).first();
  await more.click();
  await toggle.click();
  const problems = page.locator(".part.panel");
  await problems.getByText("Cognitive complexity", { exact: false }).first().waitFor();
  await warning.waitFor();
  await page.mouse.move(660, 60);
  await page.screenshot({ path: ".build/findings.png", scale: "css" });
  await more.click();
  await toggle.click();
  await page.keyboard.press("Control+j");
  await rm(demo);
  await shipping.waitFor({ state: "hidden" });
  await activity.locator('[aria-label^="Explorer"]').first().click();
  const explorer = page.locator(".explorer-folders-view");
  const src = explorer.locator('[aria-label="src"]');
  await src.waitFor();
  if ((await src.getAttribute("aria-expanded")) !== "true") await src.click();
  const shop = explorer.locator('[aria-label="shop"]');
  const item = page.getByText("Dunderstory: Explore Folder", { exact: true }).first();
  // A menu opened during startup can predate extension command registration.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await shop.click({ button: "right" });
    try {
      await item.hover({ timeout: 4000 });
      break;
    } catch (error) {
      if (!(error instanceof errors.TimeoutError) || attempt === 3) throw error;
      await page.keyboard.press("Escape");
    }
  }
  await item.click({ delay: 80 });
  await item.waitFor({ state: "hidden" });
  const map = page.frameLocator("iframe.webview").frameLocator("#active-frame");
  const status = map.locator("#map-status");
  await status.getByText("5 files parsed", { exact: true }).waitFor();
  await map.getByRole("button", { name: "Health", exact: true }).waitFor();
  await map.getByRole("button", { name: "Architecture", exact: true }).click();
  await map.locator(".architecture table").waitFor();
  await map.getByRole("button", { name: "Structure", exact: true }).click();
  const search = map.locator("#map-search");
  const inspect = map.locator(".inspector-body");
  await page.screenshot({ path: ".build/map.png", scale: "css" });
  await map.getByRole("button", { name: /Module .*shop\.orders$/ }).dblclick({ position: { x: 18, y: 12 } });
  await map.locator("[data-crumb-id]").filter({ hasText: "orders" }).first().waitFor();
  await search.fill("_tiny");
  await map.locator("[data-search-id]").first().click();
  await inspect.getByText("_tiny", { exact: true }).first().waitFor();
  await map.locator("#public-only").check();
  await search.fill("_tiny");
  await map.getByText("No matching symbols").waitFor();
  await search.fill("Order.total");
  await search.press("Enter");
  await inspect.getByText("Calculate the discounted total in cents.").waitFor();
  await map
    .locator(".tile.kind-method .tile-doc")
    .filter({ hasText: "Calculate the discounted total" })
    .waitFor();
  await page.screenshot({ path: ".build/details.png", scale: "css" });
  await map.locator(".view-button").filter({ hasText: "Relationships" }).click();
  await map.locator(".relationship-outgoing button").filter({ hasText: "discount" }).waitFor();
  await map.locator(".view-button").filter({ hasText: "Complexity" }).click();
  await map.locator(".score-summary").filter({ hasText: "Within limit" }).waitFor();
  await map.locator(".view-button").filter({ hasText: "Structure" }).click();
  await map.locator("#open-source").click();
  await page.locator(".tab").filter({ hasText: "orders.py" }).first().waitFor();
  // Move away from total before revealing, to verify a real editor-to-map transition.
  await page.locator(".monaco-editor .view-line").filter({ hasText: "_tiny" }).first().click();
  await page.keyboard.press("F1");
  const palette = page.locator(".quick-input-widget input").first();
  await palette.fill(">Dunderstory: Reveal Current Symbol");
  await page
    .locator(".quick-input-list .monaco-list-row")
    .filter({ hasText: "Reveal Current Symbol" })
    .first()
    .click();
  await inspect.locator(".symbol-name").filter({ hasText: "_tiny" }).waitFor();
  assert.equal(await map.locator("#public-only").isChecked(), false);
  await map.locator("#public-only").check();
  await search.fill("Order.total");
  await search.press("Enter");
  await inspect.getByText("Calculate the discounted total in cents.").waitFor();
  const report = join(env.workspace, "src/shop/report.py");
  const saved = await readFile(report);
  await writeFile(report, "def broken(:\n");
  await status.filter({ hasText: "report.py" }).waitFor();
  await inspect.getByText("Calculate the discounted total in cents.").waitFor();
  await writeFile(report, saved);
  await status.getByText("5 files parsed", { exact: true }).waitFor();
  assert.ok(await map.locator("#public-only").isChecked());
  await page.screenshot({ path: ".build/beside.png", scale: "css" });
  console.log("Installed VSIX walkthrough passed.");
} catch (error) {
  console.log(
    "Map status:",
    await page
      ?.frameLocator("iframe.webview")
      .frameLocator("#active-frame")
      .locator("#map-status")
      .textContent({ timeout: 1000 })
      .catch(() => "unavailable"),
  );
  await page?.screenshot({ path: ".build/smoke-failure.png", scale: "css" }).catch(() => {});
  throw error;
} finally {
  await app?.close();
  await env.close();
}
