import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isSnapshot } from "../../contract/protocol";
import { enrichSnapshot } from "../../src/host/complexity";
import { scanWithPython } from "../../src/host/python";

test("Complexipy matches decorated methods by file and range and keeps the input local", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dunderstory-score-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "a.py"),
    [
      "class C:",
      " @staticmethod",
      " def f(x):",
      "  if x:",
      "   if x > 1:",
      "    if x > 2: return True",
      "  return False",
      "# private source marker",
    ].join("\n"),
  );
  await writeFile(join(root, "b.py"), "class C:\n @staticmethod\n def f(x): return x\n");
  const python =
    process.env.DUNDERSTORY_TEST_PYTHON ||
    resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const data = await scanWithPython(root, process.cwd(), python, new AbortController().signal);
  assert.ok(isSnapshot(data));
  assert.deepEqual(data.issues, []);
  const methods = data.nodes.filter((node) => node.kind === "method");
  assert.deepEqual(
    methods.map((node) => node.complexity?.score),
    [6, 0],
  );
  assert.deepEqual(methods[0].complexity?.lines, [
    { line: 4, points: 1 },
    { line: 5, points: 2 },
    { line: 6, points: 3 },
  ]);
  assert.doesNotMatch(JSON.stringify(data), /private source marker/);
});

test("worker failure leaves a usable snapshot and cancellation still interrupts scoring", async () => {
  const input = {
    snapshot: {
      v: 1,
      rootId: "root",
      filesSeen: 1,
      filesParsed: 1,
      issues: [],
      nodes: [
        {
          id: "root",
          kind: "folder",
          parentId: null,
          name: "root",
          qualifiedName: "root",
          public: true,
          attributes: [],
          imports: [],
          bases: [],
        },
      ],
    },
    sources: { "a.py": "def f(): pass" },
  };
  const result = await enrichSnapshot(input, join(tmpdir(), "missing-worker"), new AbortController().signal);
  assert.ok(isSnapshot(result));
  assert.equal(result.issues[0].code, "complexity");
  const controller = new AbortController();
  const scoring = enrichSnapshot(input, process.cwd(), controller.signal);
  controller.abort();
  await assert.rejects(scoring, { name: "AbortError" });
});
