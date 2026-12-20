import assert from "node:assert/strict";
import { test } from "node:test";
import type { Relationship, TreeNode } from "../../contract/protocol";
import type { Facts, Point } from "../../contract/quality";
import { compare, defaults, evaluate, report } from "../../src/host/quality";

function definition(
  id: string,
  parentId: string,
  path: string,
  score: number,
  startLine = 1,
  name = id,
): TreeNode {
  return {
    id,
    parentId,
    kind: "function",
    name,
    qualifiedName: `${parentId}.${name}`,
    public: true,
    attributes: [],
    imports: [],
    bases: [],
    source: { path, startLine, endLine: startLine + 8 },
    complexity: { score, lines: [] },
  };
}

function module(id: string, path: string): TreeNode {
  return {
    id,
    parentId: "root",
    kind: "module",
    name: id,
    qualifiedName: id,
    public: true,
    attributes: [],
    imports: [],
    bases: [],
    source: { path, startLine: 1, endLine: 100 },
  };
}

function facts(fingerprint: string, options: Partial<Facts> = {}): Facts {
  return {
    fingerprint,
    lines: 9,
    decisions: 3,
    nesting: 2,
    statements: 4,
    tokens: 72,
    vocabulary: 15,
    ...options,
  };
}

function point(id: string, nodes: TreeNode[], facts: Point["facts"], edges: Relationship[] = []): Point {
  const root: TreeNode = {
    id: "root",
    parentId: null,
    kind: "folder",
    name: "root",
    qualifiedName: "root",
    public: true,
    attributes: [],
    imports: [],
    bases: [],
  };
  const files = nodes.filter((node) => node.kind === "module");
  const digests = Object.fromEntries(files.map((node) => [node.source!.path, `${id}-${node.id}`]));
  return {
    id,
    date: "2026-01-01T00:00:00.000Z",
    grammar: "3.13",
    population: "all",
    snapshot: {
      v: 1,
      rootId: "root",
      nodes: [root, ...nodes],
      issues: [],
      filesSeen: files.length,
      filesParsed: files.length,
      relationships: edges,
    },
    digests,
    facts,
    coverage: {},
  };
}

const imported = (source: string, target: string): Relationship => ({ source, target, kind: "import", line: 1 });
const shop = module("shop", "shop/cart.py");
const admin = module("admin", "admin/jobs.py");

test("review distinguishes threshold crossings, existing debt, improvement, moves, copies and new cyclic imports", () => {
  const before = point(
    "before",
    [
      shop,
      definition("checkout", "shop", "shop/cart.py", 9),
      definition("stable", "shop", "shop/cart.py", 24, 15),
      definition("better", "shop", "shop/cart.py", 35, 25),
      definition("helper-old", "shop", "shop/cart.py", 3, 35),
      admin,
    ],
    {
      checkout: facts("old"),
      stable: facts("stable"),
      better: facts("better-old"),
      "helper-old": facts("moved"),
    },
    [imported("admin", "shop")],
  );
  const after = point(
    "after",
    [
      shop,
      definition("checkout", "shop", "shop/cart.py", 21, 2),
      definition("stable", "shop", "shop/cart.py", 24, 16),
      definition("better", "shop", "shop/cart.py", 23, 26),
      admin,
      definition("helper-new", "admin", "admin/jobs.py", 3),
      definition("copy", "admin", "admin/jobs.py", 21, 20),
    ],
    {
      checkout: facts("new", { cloneHash: "clone" }),
      stable: facts("stable"),
      better: facts("better-new"),
      "helper-new": facts("moved"),
      copy: facts("copied", { cloneHash: "clone" }),
    },
    [imported("admin", "shop"), imported("shop", "admin")],
  );
  const changes = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.equal(changes.deltas.checkout.cognitive, 12);
  assert.equal(changes.deltas.stable.cognitive, 0);
  assert.equal(changes.regressions.find((finding) => finding.id === "checkout")?.transition, "new");
  assert.equal(changes.existing.find((finding) => finding.id === "stable")?.transition, "unchanged");
  assert.equal(changes.improvements.find((finding) => finding.id === "better")?.transition, "improved");
  assert.equal(changes.deltas.better.cognitive, -12);
  assert.equal(changes.regressions.find((finding) => finding.rule === "cycle")?.transition, "new");
  assert.equal(changes.matches.find((match) => match.before === "helper-old")?.method, "move");
  assert.equal(changes.matches.find((match) => match.after === "copy")?.method, "added");
  assert.equal(
    changes.addedFindings?.some((finding) => finding.id === "copy"),
    true,
  );
  assert.equal(changes.candidates.find((finding) => finding.rule === "duplication")?.locations?.length, 2);
  assert.deepEqual(changes.edgeChanges?.added, [imported("shop", "admin")]);
});

test("path failures quarantine removals and fixes while independent callable deltas remain comparable", () => {
  const before = point(
    "before",
    [
      shop,
      definition("checkout", "shop", "shop/cart.py", 9),
      admin,
      definition("big", "admin", "admin/jobs.py", 35),
    ],
    { checkout: facts("old"), big: facts("big") },
    [imported("admin", "shop"), imported("shop", "admin")],
  );
  const after = point("after", [shop, definition("checkout", "shop", "shop/cart.py", 21)], {
    checkout: facts("new"),
  });
  after.snapshot.issues.push({ code: "input", path: "admin", message: "bad input from the file adapter" });
  const changes = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.equal(changes.deltas.checkout.cognitive, 12);
  assert.equal(changes.deltas.checkout.fanIn, undefined);
  assert.equal(changes.matches.find((match) => match.before === "big")?.method, "uncertain");
  assert.equal(changes.improvements.length, 0);
  assert.equal(
    changes.unknown?.some((finding) => finding.id === "big"),
    true,
  );
  assert.equal(
    changes.unknown?.some((finding) => finding.rule === "cycle"),
    true,
  );
  assert.equal(changes.edgeChanges, undefined);
});

test("tiny moves and altered populations stay uncertain, while exact enclosing file moves retain children", () => {
  const before = point("before", [shop, definition("tiny-old", "shop", "shop/cart.py", 1)], {
    "tiny-old": facts("tiny", { statements: 1 }),
  });
  const after = point("after", [admin, definition("tiny-new", "admin", "admin/jobs.py", 1)], {
    "tiny-new": facts("tiny", { statements: 1 }),
  });
  const changed = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.deepEqual(changed.ambiguities?.[0].before, ["tiny-old"]);
  assert.equal(changed.matches.find((match) => match.after === "tiny-new")?.method, "uncertain");
  after.digests["admin/jobs.py"] = before.digests["shop/cart.py"];
  after.snapshot.nodes.at(-1)!.name = before.snapshot.nodes.at(-1)!.name;
  const moved = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.equal(moved.matches.find((match) => match.after === "tiny-new")?.method, "move");
  after.digests["admin/jobs.py"] = "different";
  after.population = "changed";
  const population = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.equal(
    population.matches.some((match) => match.method === "removed" || match.method === "added"),
    false,
  );
});

test("current policy applies to both points and unverified coverage has no delta", () => {
  const before = point("before", [shop, definition("checkout", "shop", "shop/cart.py", 21)], {
    checkout: facts("old"),
  });
  const after = point("after", [shop, definition("checkout", "shop", "shop/cart.py", 9)], {
    checkout: facts("new"),
  });
  before.coverage.checkout = { covered: 1, total: 10, status: "verified" };
  after.coverage.checkout = { covered: 9, total: 10, status: "unverified" };
  const accepted = {
    ...defaults,
    exceptions: [{ rule: "cognitive", subject: "checkout", reason: "accepted text" }],
  };
  const changes = compare(evaluate(before, defaults), evaluate(after, defaults), accepted);
  assert.equal(changes.improvements.length, 0);
  assert.equal(changes.deltas.checkout.coverage, undefined);
  assert.equal(changes.deltas.checkout.cognitive, -12);
  after.coverage.checkout.status = "verified";
  const verified = compare(evaluate(before, defaults), evaluate(after, defaults), defaults);
  assert.equal(verified.deltas.checkout.coverage, 80);
  assert.equal(verified.improvements[0].transition, "resolved");
});

test("reports use source-free evidence, escaped anchors, explicit gaps and deterministic sections", () => {
  const symbol = {
    ...definition("checkout", "shop", "shop/cart[1].py", 21),
    signature: "SECRET_SIGNATURE",
    doc: "SECRET_DOC",
    imports: ["SECRET_IMPORT"],
  };
  const p = point("saved-abc", [shop, symbol], { checkout: facts("SECRET_HASH") });
  p.snapshot.issues.push({ code: "parse", path: "missing.py", message: "SECRET_ERROR" });
  p.coverage.checkout = { covered: 1, total: 5, status: "unverified" };
  const health = evaluate(p, {
    ...defaults,
    exceptions: [{ rule: "cognitive", subject: "checkout", reason: "SECRET_EXCEPTION" }],
  });
  const text = report(health, undefined, "checkout");
  assert.equal(text, report(health, undefined, "checkout"));
  assert.match(text, /shop\/cart\\\[1\\\]\.py lines 1–9/);
  assert.match(text, /Accepted findings/);
  assert.match(text, /Line coverage · 20 · partial/);
  assert.match(text, /Evidence gaps/);
  assert.match(text, /missing\.py/);
  assert.doesNotMatch(text, /SECRET_|undefined/);
});
