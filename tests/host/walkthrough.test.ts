import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ReviewController, type ReviewUI } from "../../src/host/controller";
import { Points } from "../../src/host/points";
import { defaults } from "../../src/host/quality";
import { openScope } from "../../src/host/repository";
import { settings } from "../../src/host/evidence";
import type { ReviewView, ReviewIntent, EventData } from "../../contract/review";
import { isReviewIntent } from "../../contract/review";

test("Shop and Admin share a saved review, a checkpoint and a read-only Git timeline", async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "quality-review-")));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const root = join(temp, "project");
  const shop = join(root, "shop");
  await mkdir(shop, { recursive: true });
  const cart = join(shop, "cart.py");
  const sentinel = "NO_EXPORT_PRIVATE_LITERAL";
  const original = 'def checkout(x):\n    """' + sentinel + '"""\n    return x\n';
  await writeFile(cart, original);
  await writeFile(join(shop, "__init__.py"), "");
  await writeFile(
    join(root, "admin.py"),
    "from shop.cart import checkout\n\ndef run():\n    return checkout(2)\n",
  );
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Tests");
  git("config", "user.email", "tests@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "First " + sentinel);
  await writeFile(cart, original + "\n# comment\n");
  git("commit", "-qam", "Second");
  const repo = await openScope(shop, root);
  const runtime = {
    workspace: root,
    extension: process.cwd(),
    python:
      process.env.DUNDERSTORY_TEST_PYTHON ||
      resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"),
    storage: join(temp, "storage"),
  };
  const options = settings(
    (k) => (k === "thresholds" ? { cognitive: [1, 2] } : k === "problems.enabled" ? true : undefined),
    defaults,
  );
  let copied = "",
    diagnostics = false,
    chosen = "";
  const ui: ReviewUI = {
    settings: () => options,
    pick: async () => chosen,
    input: async () => "Before",
    confirm: async () => true,
    configure: async () => {},
    copy: async (text) => {
      copied = text;
    },
    problems: (h) => {
      diagnostics = !!h;
    },
  };
  let view: ReviewView | undefined;
  const events: EventData[] = [];
  const setup = async () => {
    const points = new Points(repo, runtime, options);
    const review = new ReviewController(points, ui);
    const snapshot = await review.scan(new AbortController().signal);
    review.connect((e) => {
      events.push(e);
      if (e.type === "view") view = e.view;
    });
    async function act(action: ReviewIntent["action"], id?: string) {
      await review.receive({ v: 2, type: "review", scope: "1", revision: 1, action, id });
      const last = events.at(-1);
      if (
        last?.type === "progress" &&
        last.text &&
        !last.text.includes("copied") &&
        !last.text.startsWith("Saved checkpoint")
      )
        throw Error(last.text);
    }
    return { points, review, snapshot, act };
  };
  const initial = await setup();
  const method = initial.snapshot.nodes.find((n) => n.name === "checkout")!;
  assert.equal(view!.focus, "shop");
  assert.equal(view!.values[method.id].cognitive, 0);
  await initial.act("impact", method.id);
  assert.ok(events.some((e) => e.type === "detail" && e.paths.some((p) => p.id.includes("run"))));
  await initial.act("save");
  chosen = (await initial.points.store!.list())[0].id;
  assert.ok(chosen);
  initial.review.invalidate();
  assert.equal(diagnostics, false);
  const changed = original.replace(
    "    return x",
    "    if x:\n        if x > 1:\n            return 3\n    return 0",
  );
  await writeFile(cart, changed);
  await writeFile(join(root, "extra.py"), "def untracked(): pass\n");
  const changedRun = await setup();
  await changedRun.act("changes");
  assert.ok(view!.changes?.regressions.some((f) => f.rule === "cognitive" && f.id === method.id));
  assert.ok(view!.changes?.matches.some((m) => m.method === "added" && m.after?.includes("untracked")));
  await changedRun.act("baseline");
  assert.equal(view!.changes?.deltas[method.id].cognitive, 3);
  await changedRun.act("copy", method.id);
  assert.ok(copied.length > 10);
  assert.ok(!copied.includes(sentinel) && !copied.includes("return 3"));
  const copyFinding = {
    v: 2,
    type: "review",
    scope: "1",
    revision: 1,
    action: "copy",
    id: method.id,
    finding: 0,
  } as const;
  await changedRun.review.receive({ ...copyFinding, pair: view!.pair });
  assert.match(copied, /## Finding/);
  const brief = copied;
  await changedRun.review.receive({ ...copyFinding, pair: view!.pair + 1, finding: 100 });
  assert.equal(copied, brief);
  await changedRun.act("timeline");
  const timeline = [...events].reverse().find((e) => e.type === "trends");
  assert.ok(
    timeline?.type === "trends" && timeline.samples.length === 2 && timeline.samples.every((s) => s.values),
  );
  await changedRun.act("health");
  await changedRun.act("point", timeline.samples[1].id);
  assert.ok(view!.historical);
  assert.equal(diagnostics, false);
  assert.equal(await readFile(cart, "utf8"), changed);
  await assert.rejects(changedRun.review.validateSource("shop/cart.py"));
  await changedRun.act("live");
  assert.ok(!view!.historical);
  assert.ok(diagnostics);
  await changedRun.act("save");
  chosen = (await changedRun.points.store!.list())[0].id;
  await writeFile(cart, "def broken(:");
  const partial = await setup();
  await partial.act("baseline");
  assert.ok(view!.gaps.length);
  assert.ok(!view!.changes?.improvements.some((f) => f.id === method.id));
});

test("versioned review intents reject untrusted commands and invalid ranges", () => {
  const message = { v: 2, type: "review", scope: "1", revision: 1, action: "impact" };
  assert.ok(isReviewIntent(message));
  for (const invalid of [
    { action: "exec" },
    { path: "../../../outside" },
    { depth: -1 },
    { revision: -1 },
    { value: 0 },
    { v: 1 },
  ]) {
    assert.ok(!isReviewIntent({ ...message, ...invalid }));
  }
});
