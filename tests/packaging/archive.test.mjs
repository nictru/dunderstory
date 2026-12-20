import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import manifest from "../../package.json" with { type: "json" };

test("the VSIX runs outside the checkout with Python site packages disabled", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "dunderstory bundle "));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const archive = unzipSync(await readFile(`${manifest.name}-${manifest.version}.vsix`));
  const extension = join(temp, "extension");
  for (const [name, bytes] of Object.entries(archive)) {
    if (!name.startsWith("extension/")) continue;
    assert.doesNotMatch(
      name,
      /(?:^|\/)(?:\.\.|node_modules|\.venv|__pycache__|tests|fixtures|scripts|src)(?:\/|$)/,
    );
    const file = join(temp, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  for (const path of [
    "package.json",
    "THIRD_PARTY_NOTICES.md",
    "dist/map.js",
    "dist/map.css",
    "dist/extension.js",
    "dist/complexipy/LICENSE",
    "dist/complexipy/NOTICES.txt",
    "dist/complexipy/complexipy_wasm.js",
    "dist/complexipy/complexipy_wasm_bg.wasm",
    "dist/complexityWorker.js",
    "dist/qualityWorker.js",
    "dist/python/facts.py",
    "dist/python/relationships.py",
    "dist/python/vendor/LICENSE-griffelib",
    "dist/python/vendor/griffe/__init__.py",
  ]) {
    await access(join(extension, path));
  }
  const packaged = JSON.parse(await readFile(join(extension, "package.json"), "utf8"));
  assert.equal(packaged.name, "dunderstory");
  assert.equal(packaged.publisher, "NicoTrummer");
  assert.deepEqual(packaged.extensionKind, ["workspace"]);
  assert.equal(packaged.capabilities.virtualWorkspaces.supported, false);
  assert.equal(packaged.capabilities.untrustedWorkspaces.supported, false);
  assert.equal(packaged.contributes.configuration.properties["dunderstory.pythonPath"].scope, "machine");
  for (const context of ["explorer/context", "editor/context"]) {
    assert.match(packaged.contributes.menus[context][0].when, /\(resourceScheme == file \|\| resourceScheme == vscode-remote\)/);
  }
  assert.match(Buffer.from(archive["extension.vsixmanifest"]).toString("utf8"), /<Identity\b[^>]*\bPublisher="NicoTrummer"/);
  assert.equal(packaged.displayName, "Dunderstory — Python Code Explorer");
  assert.deepEqual(await readFile(join(extension, packaged.icon)), await readFile("assets/icon.png"));
  assert.deepEqual(
    packaged.contributes.commands.map((command) => command.command),
    ["dunderstory.exploreFolder", "dunderstory.revealCurrentSymbol", "dunderstory.refresh"],
  );
  const python =
    process.env.DUNDERSTORY_TEST_PYTHON ||
    resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const root = join(temp, "Café shop");
  await cp("fixtures/shop-project/src/shop", root, { recursive: true });
  const data = JSON.parse(
    execFileSync(python, ["-I", "-S", "dist/python/runner.py"], {
      cwd: extension,
      input: JSON.stringify({ v: 1, root }),
      encoding: "utf8",
    }),
  );
  assert.equal(data.filesParsed, 4);
  assert.ok(data.relationships.some((edge) => edge.kind === "call"));
  const worker = new Worker(join(extension, "dist/complexityWorker.js"), {
    workerData: { "check.py": "def f(x):\n if x:\n  if x > 2: return True\n" },
  });
  const [result] = await once(worker, "message");
  assert.equal(result.files.get("check.py").get(1).score, 3);
  assert.ok(data.nodes.some((n) => n.kind === "method" && n.name === "total"));
  await assert.rejects(access(join(root, "EXECUTED")), { code: "ENOENT" });
});
