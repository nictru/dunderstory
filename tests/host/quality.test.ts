import assert from "node:assert/strict";
import { test } from "node:test";
import type { Relationship, TreeNode } from "../../contract/protocol";
import type { Facts, Point, Policy } from "../../contract/quality";
import { architecture, defaults, evaluate, impact } from "../../src/host/quality";

function node(
  id: string,
  kind: TreeNode["kind"],
  parentId: string | null,
  path?: string,
  startLine = 1,
  endLine = 30,
): TreeNode {
  return {
    id,
    parentId,
    kind,
    name: id,
    qualifiedName: id,
    public: true,
    attributes: [],
    imports: [],
    bases: [],
    source: (path && { path, startLine, endLine }) || undefined,
  };
}

const fact = (id: string, data: Partial<Facts> = {}): Facts => ({
  fingerprint: id,
  lines: 10,
  decisions: 3,
  nesting: 2,
  statements: 4,
  tokens: 80,
  vocabulary: 15,
  ...data,
});

function point(nodes: TreeNode[], facts: Point["facts"], relationships: Relationship[] = []): Point {
  const paths = nodes.filter((node) => node.kind === "module" && node.source).map((node) => node.source!.path);
  return {
    id: "fixture",
    date: "2026-01-01T00:00:00.000Z",
    grammar: "3.13",
    population: "all",
    facts,
    coverage: {},
    digests: Object.fromEntries(paths.map((path) => [path, path])),
    snapshot: {
      v: 1,
      rootId: "root",
      nodes,
      relationships,
      filesSeen: paths.length,
      filesParsed: paths.length,
      issues: [],
    },
  };
}

const edge = (source: string, target: string, kind: Relationship["kind"] = "call", line = 2): Relationship => ({
  source,
  target,
  kind,
  line,
});

test("measurements preserve zero, source-file lines and threshold boundaries", () => {
  const p = point(
    [
      node("root", "folder", null),
      node("main", "module", "root", "shop/main.py"),
      { ...node("checkout", "function", "main", "shop/main.py", 1, 20), complexity: { score: 15, lines: [] } },
      { ...node("helper", "function", "checkout", "shop/main.py", 3, 9), complexity: { score: 0, lines: [] } },
      node("unknown", "function", "main", "shop/main.py", 23, 24),
    ],
    {
      main: fact("main", { lines: 20 }),
      checkout: fact("checkout", { nesting: 6, parameters: 8 }),
      helper: fact("helper", { decisions: 1, nesting: 0 }),
    },
  );
  p.coverage.main = { covered: 0, total: 20, status: "verified" };
  p.churn = { counts: { "shop/main.py": 5 }, commits: 10 };
  const health = evaluate(p, defaults);
  assert.equal(health.values.checkout.cognitive, 15);
  assert.equal(health.values.helper.cognitive, 0);
  assert.equal(health.values.unknown.cognitive, undefined);
  assert.equal(health.values.root.total, 15);
  assert.equal(health.values.root.lines, 20);
  assert.equal(health.values.root.coverage, 0);
  assert.equal(
    health.values.main.maintainability,
    (100 * (171 - 5.2 * Math.log(80 * Math.log2(15)) - 0.23 * 3 - 16.2 * Math.log(20))) / 171,
  );
  assert.deepEqual(health.observations?.root.cognitive, {
    status: "partial",
    provenance: "Complexipy",
    numerator: 2,
    denominator: 3,
  });
  assert.equal(health.observations?.checkout.churn?.denominator, 10);
  assert.deepEqual(
    health.findings.map(({ rule, priority }) => [rule, priority]),
    [
      ["nesting", "high"],
      ["parameters", "elevated"],
    ],
  );
});

test("cycles, matrix, dependency rules and closest impact witnesses use the resolved graph", () => {
  const nodes = [
    node("root", "folder", null),
    node("admin", "module", "root", "admin/jobs.py"),
    node("job", "function", "admin", "admin/jobs.py"),
    node("shop", "module", "root", "shop/cart.py"),
    node("checkout", "function", "shop", "shop/cart.py"),
    node("audit", "module", "root", "audit/log.py"),
    node("callback", "function", "audit", "audit/log.py"),
    node("test", "module", "root", "tests/test_cart.py"),
    node("testCheckout", "function", "test", "tests/test_cart.py"),
  ];
  const p = point(nodes, {}, [
    edge("job", "checkout"),
    edge("job", "checkout"),
    edge("callback", "checkout"),
    edge("testCheckout", "checkout"),
    edge("audit", "job"),
    edge("audit", "callback"),
    edge("shop", "admin", "import"),
    edge("admin", "shop", "import"),
    edge("audit", "audit", "import"),
  ]);
  const policy: Policy = {
    ...defaults,
    layers: { Admin: ["admin/**"], Shop: ["shop/**"] },
    dependencyRules: [{ from: "Admin", to: "Shop", allow: false, kinds: ["import"] }],
  };
  const health = evaluate(p, policy);
  assert.deepEqual(
    health.cycles?.map((cycle) => cycle.witness),
    [
      ["admin", "shop", "admin"],
      ["audit", "audit"],
    ],
  );
  assert.equal(health.values.audit.fanOut, 2);
  assert.equal(health.values.checkout.fanIn, 3);
  assert.equal(health.values.shop.fanIn, 3);
  assert.equal(health.findings.find((finding) => finding.rule === "dependency")?.source?.startLine, 2);
  assert.equal(architecture(health).find((entry) => entry.from === "Admin" && entry.to === "Shop")?.count, 2);
  assert.equal(health.layers.test, "(unassigned)");
  assert.deepEqual(
    impact(health, "checkout", ["call"], 2, false).map(({ id, path, distance }) => [id, path, distance]),
    [
      ["callback", ["callback", "checkout"], 1],
      ["job", ["job", "checkout"], 1],
      ["audit", ["audit", "callback", "checkout"], 2],
    ],
  );
  assert.equal(impact(health, "shop", ["call"], 1, false, 1, 1)[0].via?.[0].target, "checkout");
  const overlap = evaluate(p, { ...policy, layers: { ...policy.layers, Both: ["**/*.py"] } });
  assert.ok(overlap.gaps.some((gap) => gap.includes("Layer assignment overlaps")));
  assert.equal(
    overlap.findings.some((finding) => finding.rule === "dependency"),
    false,
  );
  const contradiction = evaluate(p, {
    ...policy,
    dependencyRules: [...policy.dependencyRules, { from: "Admin", to: "Shop", allow: true, kinds: ["import"] }],
  });
  assert.ok(contradiction.gaps.some((gap) => gap.includes("Contradictory")));
  assert.equal(
    contradiction.findings.some((finding) => finding.rule === "dependency"),
    false,
  );
});

test("cohesion, inheritance and clone measures keep evidence and accepted findings separate", () => {
  const p = point(
    [
      node("root", "folder", null),
      node("main", "module", "root", "main.py", 1, 70),
      node("Base", "class", "main", "main.py", 1, 4),
      { ...node("Sub", "class", "main", "main.py", 6, 22), bases: ["Base", "External"] },
      node("one", "method", "Sub", "main.py", 8, 10),
      node("two", "method", "Sub", "main.py", 11, 13),
      node("three", "method", "Sub", "main.py", 15, 18),
      node("copy1", "function", "main", "main.py", 30, 36),
      node("copy2", "function", "main", "main.py", 38, 44),
    ],
    {
      one: fact("one", { fields: ["shared"] }),
      two: fact("two", { fields: ["shared"] }),
      three: fact("three", { fields: ["other"] }),
      copy1: fact("copy1", { cloneHash: "clone", lines: 7, nesting: 8 }),
      copy2: fact("copy2", { cloneHash: "clone", lines: 7 }),
    },
    [edge("Sub", "Base", "inherit")],
  );
  const health = evaluate(p, {
    ...defaults,
    exceptions: [{ rule: "nesting", subject: "copy1", reason: "tracked" }],
  });
  assert.equal(health.values.Sub.cohesion, 100 / 3);
  assert.equal(health.values.Sub.inheritance, 1);
  assert.equal(health.observations?.Sub.inheritance?.status, "partial");
  assert.equal(health.values.main.duplication, 14);
  assert.deepEqual(health.findings.find((finding) => finding.rule === "duplication")?.related, ["copy2"]);
  assert.equal(health.findings.find((finding) => finding.rule === "nesting")?.accepted, true);
  assert.equal(health.values.root.findings, 0);
});

test("unavailable input leaves local positive witnesses and measured symbols visible", () => {
  const p = point(
    [
      node("root", "folder", null),
      node("main", "module", "root", "main.py"),
      { ...node("work", "function", "main", "main.py"), complexity: { score: 18, lines: [] } },
    ],
    { work: fact("work") },
    [edge("main", "main", "import")],
  );
  p.snapshot.issues.push({ code: "input", path: "missing.py", message: "arbitrary text" });
  const health = evaluate(p, defaults);
  assert.equal(health.observations?.work.cognitive?.status, "complete");
  assert.equal(health.observations?.root.cognitive?.status, "partial");
  assert.equal(health.observations?.work.fanIn?.status, "partial");
  assert.equal(health.findings.find((finding) => finding.rule === "cycle")?.partial, true);
  assert.ok(health.gaps.some((gap) => gap.includes("missing.py")));
});
