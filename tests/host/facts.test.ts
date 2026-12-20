import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeFiles } from "../../src/host/python";

test("analyzes admitted bytes independently of files on disk", async () => {
  const temp = await mkdtemp(join(tmpdir(), "dunderstory-facts-"));
  try {
    const ext = process.cwd();
    const python =
      process.env.DUNDERSTORY_TEST_PYTHON ||
      resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
    await writeFile(join(temp, "a.py"), "def disk(): pass\n");
    const output = await analyzeFiles(
      temp,
      new Map([["a.py", Buffer.from("def admitted(x):\n    if x:\n        return 1\n    return 0\n")]]),
      ext,
      python,
      new AbortController().signal,
    );
    const node = output.snapshot.nodes.find((n) => n.name === "admitted");
    assert.ok(node);
    assert.equal(output.facts[node.id].decisions, 2);
    assert.equal(output.facts[node.id].parametersShape?.[0].kind, "positional");
    assert.match(output.facts[node.id].parametersShape?.[0].name ?? "", /^[a-f0-9]{64}$/);
    assert.match(output.facts[node.id].exactCloneHash ?? "", /^[a-f0-9]{64}$/);
    assert.ok((output.facts[node.id].blocks?.[0].tokens ?? 0) > 0);
    assert.ok(!output.snapshot.nodes.some((n) => n.name === "disk"));
    await assert.rejects(
      analyzeFiles(temp, new Map([["../bad.py", Buffer.from("pass")]]), ext, python, new AbortController().signal),
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
