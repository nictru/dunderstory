import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, writeFile, rm, utimes, realpath } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Point, Policy } from "../../contract/quality";
import { settings, importCoverage } from "../../src/host/evidence";

const defaults: Policy = {
  thresholds: { cognitive: [15, 30] },
  testPatterns: ["tests/**"],
  enabledRules: {},
  layers: {},
  dependencyRules: [],
  exceptions: [],
};
const options = (values: Record<string, unknown> = {}) => settings((key) => values[key], defaults);
function point(): Point {
  return {
    id: "head",
    date: "2026-01-01T00:00:00Z",
    grammar: "3.11",
    population: "all",
    snapshot: JSON.parse(readFileSync("fixtures/snapshot.json", "utf8")),
    facts: {},
    digests: { "orders.py": "a".repeat(64), "missing.py": "b".repeat(64) },
    coverage: {},
  };
}
async function report(dir: string, files: Record<string, unknown>) {
  await writeFile(
    join(dir, "coverage.json"),
    JSON.stringify({ meta: { timestamp: "2025-01-01T00:00:00Z" }, files }),
  );
}

test("settings retain valid values and report invalid entries", () => {
  const value = options({
    thresholds: { cognitive: [10, 20], cyclomatic: [-1, 5] },
    layers: { app: ["app/**"], bad: [12] },
    dependencyRules: [{ from: "app", to: "missing", allow: true, kinds: ["call"] }],
    enabledRules: { x: false, y: "yes" },
    exclude: [12],
    "history.maxPoints": -1,
  });
  assert.deepEqual(value.policy.thresholds, { cognitive: [10, 20] });
  assert.deepEqual(value.policy.layers, { app: ["app/**"] });
  assert.deepEqual(value.policy.dependencyRules, []);
  assert.deepEqual(value.policy.enabledRules, { x: false });
  assert.deepEqual(value.exclude, []);
  assert.equal(value.maxPoints, 100);
  assert.ok(value.gaps.length >= 4);
});

test("coverage maps paths, excludes lines and verifies matching digests", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "quality-coverage-")));
  try {
    await writeFile(join(dir, "orders.py"), "pass\n");
    await report(dir, {
      "/build/app/orders.py": {
        source_sha256: "a".repeat(64),
        executed_lines: [7, 12, 13],
        missing_lines: [14, 17],
        excluded_lines: [13, 17],
      },
      "/outside/unknown.py": { executed_lines: [1], missing_lines: [] },
    });
    const result = await importCoverage(
      dir,
      dir,
      point(),
      options({ coveragePath: "coverage.json", coveragePathMappings: { "/build/app": "." } }),
    );
    assert.deepEqual(result.coverage["shop.orders.Order.total"], { covered: 1, total: 2, status: "verified" });
    assert.deepEqual(result.coverage["shop.orders"], { covered: 2, total: 3, status: "verified" });
    assert.ok(result.gaps.some((g) => g.includes("1 of 2 files mapped")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("coverage distinguishes stale and unverified input and reports collisions", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "quality-coverage-")));
  try {
    await writeFile(join(dir, "orders.py"), "pass\n");
    await report(dir, {
      "orders.py": { source_sha256: "c".repeat(64), executed_lines: [12], missing_lines: [14] },
    });
    const setting = options({ coveragePath: "coverage.json" });
    assert.equal((await importCoverage(dir, dir, point(), setting)).coverage["shop.orders"].status, "stale");
    await utimes(join(dir, "orders.py"), new Date("2024-01-01"), new Date("2024-01-01"));
    await report(dir, { "orders.py": { executed_lines: [12], missing_lines: [14] } });
    assert.equal((await importCoverage(dir, dir, point(), setting)).coverage["shop.orders"].status, "unverified");
    await report(dir, {
      "orders.py": { executed_lines: [12], missing_lines: [] },
      "/build/orders.py": { executed_lines: [12], missing_lines: [] },
    });
    const collision = await importCoverage(
      dir,
      dir,
      point(),
      options({ coveragePath: "coverage.json", coveragePathMappings: { "/build": "." } }),
    );
    assert.equal(collision.coverage["shop.orders"], undefined);
    assert.ok(collision.gaps.some((g) => g.includes("Ambiguous or invalid coverage")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid or escaping reports produce gaps, and disabled coverage stays empty", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "quality-coverage-")));
  try {
    assert.deepEqual(await importCoverage(dir, dir, point(), options()), { coverage: {}, gaps: [] });
    assert.ok(
      (await importCoverage(dir, dir, point(), options({ coveragePath: "../outside.json" }))).gaps[0].includes(
        "unavailable",
      ),
    );
    await report(dir, { "orders.py": { executed_lines: [12], missing_lines: [12] } });
    assert.ok(
      (await importCoverage(dir, dir, point(), options({ coveragePath: "coverage.json" }))).gaps.some((g) =>
        g.includes("invalid coverage"),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
