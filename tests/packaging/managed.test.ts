import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";
import manifest from "../../packages/vscode/package.json";
import { Dunderstory } from "../../packages/vscode/src/host/project";
import type { Runtime } from "../../packages/vscode/src/host/python";
import type { Interpreter } from "../../packages/vscode/src/host/runtime";

test("a fresh VSIX installs privately, resumes setup and analyzes offline without Python or uv on PATH", async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "dunderstory test ")));
  const original = process.env;
  t.after(async () => {
    process.env = original;
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const workspace = join(temp, "Café project");
  const dependencies = join(temp, "host storage");
  const bundle = join(temp, "extension");
  const python = join(bundle, "dist", "python");
  const archive = unzipSync(await readFile(manifest.name + "-" + manifest.version + ".vsix"));
  await mkdir(python, { recursive: true });
  for (const [name, data] of Object.entries(archive)) {
    if (/^extension\/dist\/python\/[^/]+$/.test(name)) await writeFile(join(temp, name), data);
  }
  await cp("fixtures/shop-project", workspace, { recursive: true });
  await copyFile("fixtures/shipping.py", join(workspace, "src/shop/shipping.py"));
  const files = await readdir(workspace, { recursive: true });
  // Poison the inherited project settings. None may steer the private install.
  process.env = {
    ...Object.fromEntries(Object.entries(original).filter(([key]) => key.toUpperCase() !== "PATH")),
    PATH: "",
    UV_PYTHON: "3.11",
    UV_PYTHON_INSTALL_DIR: join(workspace, ".python"),
    UV_PYTHON_DOWNLOADS_JSON_URL: "https://invalid.invalid",
    UV_DEFAULT_INDEX: "https://invalid.invalid",
    UV_TOOL_BIN_DIR: workspace,
    PIP_TARGET: workspace,
    PYTHONPATH: workspace,
    VIRTUAL_ENV: join(workspace, ".venv"),
  };
  delete process.env.UV_OFFLINE;
  const messages: string[] = [];
  const canceled = new AbortController();
  const runtime: Runtime = {
    bundle,
    workspace,
    dependencies,
    setup: (signal, install) =>
      install(signal, (message) => {
        messages.push(message);
        if (message.includes("CPython")) canceled.abort();
      }),
  };
  await assert.rejects(Dunderstory.open(workspace, runtime, canceled.signal), { name: "AbortError" });
  assert.match(messages[0], /Downloading uv/);
  assert.match(messages[1], /CPython 3\.14\./);
  let installed: Interpreter | undefined;
  runtime.setup = async (signal, install) => {
    installed = await install(signal, (message) => messages.push(message));
    return installed;
  };
  const scan = async () => {
    const project = await Dunderstory.open(workspace, runtime);
    const { health } = await project.analyze({ signal: new AbortController().signal });
    assert.equal(health.point.grammar, "3.14");
    const snapshot = health.point.snapshot;
    assert.equal(snapshot.filesParsed, 6);
    assert.ok(snapshot.relationships?.some((edge) => edge.kind === "call"));
    const shipping = snapshot.nodes.find((node) => node.name === "quote_shipping");
    assert.ok(shipping);
    assert.equal(health.values[shipping.id].cognitive, 31);
    assert.ok(health.findings.some((finding) => finding.rule === "cognitive"));
  };
  await scan();
  assert.ok(installed?.uv);
  for (const executable of [installed.uv, installed.executable])
    assert.ok((await realpath(executable)).startsWith(join(dependencies, "runtime") + sep));
  assert.equal(messages.filter((message) => message.includes("Downloading uv")).length, 1);
  assert.match(messages.at(-1)!, /Griffe and Complexipy/);
  process.env.UV_OFFLINE = "1";
  const setup = runtime.setup;
  runtime.setup = () => assert.fail("Cached runtime should not ask to run setup again");
  await scan();
  assert.deepEqual(await readdir(workspace, { recursive: true }), files);

  // A damaged dependency set should be repaired without replacing Python.
  const libraries = join(dependencies, "python");
  const [key] = await readdir(libraries);
  const native = join(libraries, key, "complexipy");
  const binary = (await readdir(native)).find((name) => /\.(so|pyd)$/.test(name));
  assert.ok(binary);
  await rm(join(native, binary));
  runtime.setup = setup;
  messages.length = 0;
  delete process.env.UV_OFFLINE;
  await scan();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Griffe and Complexipy/);
  assert.deepEqual(await readdir(workspace, { recursive: true }), files);
});
