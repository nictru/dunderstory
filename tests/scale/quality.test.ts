import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Points, score } from "../../src/host/points";
import { defaults } from "../../src/host/quality";
import { settings } from "../../src/host/evidence";
import { project } from "../../src/host/history/store";

test("large static reviews keep measured zeros and source-free checkpoint comparisons", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "quality-scale-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (let i = 0; i < 100; i++)
    await writeFile(
      join(root, "example_" + i + ".py"),
      Array.from({ length: 100 }, (_, j) => "def example_" + j + "(): return " + j + "\n").join(""),
    );
  const runtime = {
    workspace: root,
    extension: process.cwd(),
    python:
      process.env.DUNDERSTORY_TEST_PYTHON ||
      resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"),
  };
  const points = new Points(
    { root, focus: "", git: false, prefix: "" },
    runtime,
    settings(() => undefined, defaults),
  );
  const signal = new AbortController().signal;
  const start = performance.now();
  const point = await points.get(signal);
  const scanned = performance.now();
  assert.equal(point.snapshot.filesParsed, 100);
  const stored = project(point);
  const result = await score(runtime, point, defaults, signal, stored);
  assert.equal(result.health.values[point.snapshot.rootId].cognitive, 0);
  assert.equal(result.changes!.matches.length, 10101);
  assert.equal(result.changes!.regressions.length, 0);
  assert.equal(result.changes!.improvements.length, 0);
  const compared = performance.now();
  assert.equal((await points.get(signal)).facts, point.facts);
  t.diagnostic(
    "10k functions · extraction " +
      Math.round(scanned - start) +
      " ms · two evaluations and comparison " +
      Math.round(compared - scanned) +
      " ms · unchanged read " +
      Math.round(performance.now() - compared) +
      " ms · " +
      Buffer.byteLength(JSON.stringify(stored)) +
      " stored bytes",
  );
});
