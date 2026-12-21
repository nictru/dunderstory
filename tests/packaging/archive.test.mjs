import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { ensureInterpreter } from "../../packages/vscode/src/host/runtime.ts";
import manifest from "../../packages/vscode/package.json" with { type: "json" };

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
    "assets/activity.svg",
    "dist/map.js",
    "dist/map.css",
    "dist/extension.js",
    "dist/python/bootstrap.py",
    "dist/python/requirements.txt",
    "dist/python/platforms.json",
    "dist/python/runtime.json",
    `dist/python/dunderstory-${manifest.version}-py3-none-any.whl`,
  ]) {
    await access(join(extension, path));
  }
  const packaged = JSON.parse(await readFile(join(extension, "package.json"), "utf8"));
  assert.equal(packaged.name, "dunderstory");
  assert.equal(packaged.publisher, "NicoTrummer");
  assert.deepEqual(packaged.extensionKind, ["workspace"]);
  assert.equal(packaged.capabilities.virtualWorkspaces.supported, false);
  assert.equal(packaged.capabilities.untrustedWorkspaces.supported, false);
  assert.equal("dunderstory.pythonPath" in packaged.contributes.configuration.properties, false);
  assert.doesNotMatch(await readFile(join(extension, "dist/extension.js"), "utf8"), /pythonPath/);
  for (const context of ["explorer/context", "editor/context"]) {
    assert.match(
      packaged.contributes.menus[context][0].when,
      /\(resourceScheme == file \|\| resourceScheme == vscode-remote\)/,
    );
  }
  assert.match(
    Buffer.from(archive["extension.vsixmanifest"]).toString("utf8"),
    /<Identity\b[^>]*\bPublisher="NicoTrummer"/,
  );
  assert.equal(packaged.displayName, "Dunderstory — Python Code Explorer");
  assert.deepEqual(
    await readFile(join(extension, packaged.icon)),
    await readFile("packages/vscode/assets/icon.png"),
  );
  assert.equal(packaged.contributes.viewsContainers.activitybar[0].id, "dunderstory");
  assert.equal(packaged.contributes.views.dunderstory[0].id, "dunderstory.findings");
  const commands = new Set(packaged.contributes.commands.map((command) => command.command));
  for (const key of [
    "exploreFolder",
    "revealCurrentSymbol",
    "refresh",
    "showFindings",
    "mapFinding",
    "toggleProblems",
  ])
    assert.ok(commands.has("dunderstory." + key));
  const root = join(temp, "Café shop");
  await cp("fixtures/shop-project/src/shop", root, { recursive: true });
  const wheel = `dunderstory-${manifest.version}-py3-none-any.whl`;
  assert.deepEqual(
    await readFile(join(extension, "dist/python", wheel)),
    await readFile(join("dist", wheel)),
  );
  assert.equal(
    Object.keys(archive).some((name) => /\.wasm$|Worker\.js$|node_modules/.test(name)),
    false,
  );
  const requirements = await readFile(join(extension, "dist/python/requirements.txt"), "utf8");
  assert.match(requirements, /^complexipy==9\.0\.0 /m);
  assert.match(requirements, /^griffelib==2\.4\.1 /m);
  assert.doesNotMatch(requirements, /^(typer|uv)==/m);
  const cache = resolve(".build/test-deps");
  const { executable: python, uv } = await ensureInterpreter(
    { bundle: extension, dependencies: cache },
    new AbortController().signal,
  );
  function request(operation, extra = {}, offline = false) {
    const output = execFileSync(python, ["-I", "-S", "-B", "dist/python/bootstrap.py", cache, uv], {
      cwd: extension,
      env: { ...process.env, PYTHONPATH: root, ...(offline ? { PATH: "", UV_OFFLINE: "1" } : {}) },
      input: JSON.stringify({ v: 1, operation, workspace: root, selection: root, ...extra }),
      encoding: "utf8",
    });
    return JSON.parse(output).result;
  }
  const { repo } = request("scope");
  const { result } = request("analyze", { repo });
  const data = result.health.point.snapshot;
  assert.equal(data.filesParsed, 4);
  assert.ok(data.relationships.some((edge) => edge.kind === "call"));
  assert.ok(data.nodes.some((n) => n.kind === "method" && n.name === "total"));
  await writeFile(join(root, "check.py"), "def f(x):\n if x:\n  if x > 2: return True\n");
  const next = request("analyze", { repo }, true);
  const f = next.result.health.point.snapshot.nodes.find((n) => n.name === "f");
  assert.equal(f.complexity.score, 3);
  assert.equal(next.result.health.values[f.id].cognitive, 3);
  await assert.rejects(access(join(root, "EXECUTED")), { code: "ENOENT" });
  await assert.rejects(access(join(root, ".venv")), { code: "ENOENT" });
});
