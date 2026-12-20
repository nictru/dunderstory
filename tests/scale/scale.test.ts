import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, platform, arch } from "node:os";
import { join, resolve } from "node:path";
import { isSnapshot } from "../../contract/protocol";
import { scanWithPython } from "../../src/host/python";
import { summarize } from "../../src/map/insights";
import { relationships } from "../../src/map/relationships";
import { indexSnapshot, layout, visibleTree } from "../../src/map/layout";

test("10,000 definitions including a single tiny sibling stay searchable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dunderstory-scale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (let i = 0; i < 100; i++) {
    const definitions = Array.from({ length: i === 0 ? 99 : 100 }, (_, n) => `def example_${n}(): return ${n}\n`);
    const next = `example_${(i + 1) % 100}`;
    definitions[0] = `import ${next} as neighbor\ndef example_0(): return neighbor.example_0()\n`;
    await writeFile(join(root, `example_${i}.py`), definitions.join(""));
  }
  await writeFile(join(root, "tiny.py"), "def needle(): pass\n");
  const python =
    process.env.DUNDERSTORY_TEST_PYTHON ||
    resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const version = execFileSync(python, ["-V"], { encoding: "utf8" }).trim();
  const start = performance.now();
  const data = await scanWithPython(root, process.cwd(), python, new AbortController().signal);
  const scanned = performance.now();
  assert.ok(isSnapshot(data));
  assert.deepEqual(data.issues, []);
  const indexed = indexSnapshot(data);
  const visible = visibleTree(indexed, false);
  const tiles = layout(visible, data.rootId, 1440, 900);
  const graph = relationships(indexed, data.relationships!, false);
  const summary = summarize(visible, 15).get(data.rootId)!;
  const rendered = performance.now();
  assert.equal(summary.measured, 10_000);
  assert.equal(summary.over, 0);
  assert.equal(data.relationships?.length, 200);
  assert.deepEqual(graph.cycles.map((group) => group.length), [100]);
  assert.equal(visible.definitions.get(data.rootId), 10000);
  assert.ok(tiles.length > 0);
  const needle = indexed.search.find((record) => record.name === "needle")!.node;
  assert.ok(layout(visible, needle.parentId!, 800, 640).some((tile) => tile.node.id === needle.id));
  t.diagnostic(
    `${platform()}/${arch()}, ${version}, ${Buffer.byteLength(JSON.stringify(data))} bytes, ` +
      `scan ${Math.round(scanned - start)} ms, validation/index/layout ${Math.round(rendered - scanned)} ms`,
  );
});
