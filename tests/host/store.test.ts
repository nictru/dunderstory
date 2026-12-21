import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Point } from "../../contract/quality";
import { Store } from "../../packages/vscode/src/host/history/store";

function point(): Point {
  const snapshot = JSON.parse(readFileSync("fixtures/snapshot.json", "utf8"));
  snapshot.nodes[0].doc = "SECRET_DOCUMENTATION_978";
  snapshot.nodes[0].imports = ["SECRET_IMPORT_978"];
  snapshot.nodes[3].signature = "SECRET_SIGNATURE_978";
  snapshot.nodes.find((n: { id: string }) => n.id === "shop.orders.Order.total").complexitySuppression = {
    scoreWithoutIgnore: 0,
  };
  snapshot.issues.push({ code: "syntax", path: "orders.py", message: "SECRET_ERROR_978" });
  return {
    id: "point",
    date: "2026-01-01T00:00:00Z",
    grammar: "3.11",
    population: "all",
    snapshot,
    facts: {
      "shop.orders.Order.total": {
        fingerprint: "a".repeat(64),
        lines: 2,
        decisions: 1,
        nesting: 0,
        statements: 1,
        tokens: 3,
        vocabulary: 2,
      },
    },
    digests: { "orders.py": "b".repeat(64) },
    coverage: {},
  };
}

test("checkpoint projects an allowlist and supports independent named management", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-store-"));
  try {
    const store = new Store(dir, "repository");
    const first = await store.save(point(), "Before edits");
    const second = await store.save(point(), "After edits");
    const raw = await readFile(join(store.directory, first + ".json"), "utf8");
    assert.ok(!raw.includes("SECRET_"));
    const saved = await store.load(first);
    assert.equal(saved.label, "Before edits");
    assert.equal(saved.point.snapshot.nodes[0].doc, undefined);
    assert.deepEqual(saved.point.snapshot.nodes[0].imports, []);
    assert.equal(
      saved.point.snapshot.nodes.find((n) => n.id === "shop.orders.Order.total")?.complexitySuppression
        ?.scoreWithoutIgnore,
      0,
    );
    assert.equal(saved.point.facts["shop.orders.Order.total"].lines, 2);
    assert.equal((await store.list()).length, 2);
    await store.save(saved.point, "Renamed", first);
    assert.equal((await store.load(first)).label, "Renamed");
    await store.remove(first);
    assert.deepEqual(
      (await store.list()).map((x) => x.id),
      [second],
    );
    await assert.rejects(store.remove("../../outside"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("historical cache eviction preserves named checkpoints and reports corrupt data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-store-"));
  try {
    const store = new Store(dir, "repository", 1, 128);
    const saved = await store.save(point(), "Keep me");
    const old = "git-" + "a".repeat(64),
      recent = "git-" + "b".repeat(64);
    await store.save(point(), "", old);
    await utimes(join(store.directory, old + ".json"), new Date(0), new Date(0));
    await store.save(point(), "", recent);
    await assert.rejects(store.load(old));
    assert.equal((await store.load(recent)).point.id, "point");
    assert.equal((await store.load(saved)).label, "Keep me");
    await writeFile(join(store.directory, saved + ".json"), "{broken");
    assert.equal((await store.list())[0].label, "Unreadable checkpoint");
    await assert.rejects(store.load(saved));
    await store.trim(true);
    await assert.rejects(store.load(recent));
    assert.equal((await store.list()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("save rejects invalid measurements and cancellation leaves no checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-store-"));
  try {
    const store = new Store(dir, "repository");
    const invalid = point();
    invalid.facts["shop.orders.Order.total"].lines = -1;
    await assert.rejects(store.save(invalid, "invalid"));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(store.save(point(), "canceled", undefined, controller.signal));
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkpoint preserves supported structural facts for replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-store-"));
  try {
    const store = new Store(dir, "repository");
    const analysis = point();
    Object.assign(analysis.facts["shop.orders.Order.total"], {
      exactCloneHash: "c".repeat(64),
      instance: true,
      parametersShape: [{ kind: "positional", required: true, name: "d".repeat(64) }],
      blocks: [{ hash: "e".repeat(64), start: 12, end: 14, tokens: 5 }],
    });
    const id = await store.save(analysis, "Before");
    assert.deepEqual((await store.load(id)).point.facts, analysis.facts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
