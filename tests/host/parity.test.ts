import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Finding } from "../../contract/quality";
import { byFile, measured } from "../../packages/vscode/src/host/grouping";
import { testRuntime } from "../engine";
import { Dunderstory } from "../../packages/vscode/src/host/project";

test("the Typer CLI and VSIX agree on measurements, review categories, file anchors and impact", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dunderstory parity ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const python = resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const signal = new AbortController().signal;
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  await writeFile(join(root, "shipping.py"), "def quote_shipping(order): return 0\n");
  await writeFile(
    join(root, "orders.py"),
    "from shipping import quote_shipping\ndef order(obj): return quote_shipping(obj)\n",
  );
  await writeFile(join(root, "pyproject.toml"), "[tool.dunderstory.thresholds]\nlines = [8, 15]\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=dev@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "initial",
  );
  await copyFile("fixtures/shipping.py", join(root, "shipping.py"));
  await writeFile(join(root, "new.py"), "def new(a,b,c,d,e,f,g,h,i): return 1\n");
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(python, ["-I", "-X", "utf8", "-m", "dunderstory", ...args, "--format", "json"], {
        cwd: root,
        encoding: "utf8",
      }),
    );
  const project = await Dunderstory.open(root, testRuntime(root));
  const { health } = await project.analyze({ signal });
  const saved = cli("health");
  assert.deepEqual(saved.metrics, health.values[health.point.snapshot.rootId]);
  for (const subject of saved.subjects) {
    assert.deepEqual(subject.metrics, health.values[subject.id]);
    assert.deepEqual(subject.observations, health.observations![subject.id]);
  }
  const identities = (items: Finding[]) =>
    items.map((f) => [f.rule, f.priority, f.id, f.source, f.transition]);
  assert.deepEqual(identities(saved.findings), identities(health.findings));
  const files = byFile(health);
  assert.equal(files.get("shipping.py")?.length, 6);
  assert.equal(files.get("shipping.py")?.filter(({ finding }) => measured(finding)).length, 4);
  const { changes } = await project.compare({ kind: "head", id: "HEAD" }, { target: health.point, signal });
  const diff = cli("diff");
  assert.deepEqual(diff.matches, changes!.matches);
  assert.deepEqual(diff.delta, changes!.deltas[health.point.snapshot.rootId]);
  assert.deepEqual(
    identities(diff.findings.filter((f: { category: string }) => f.category === "Regressions")),
    identities(changes!.regressions),
  );
  assert.deepEqual(
    identities(diff.findings.filter((f: { category: string }) => f.category === "On new code")),
    identities(changes!.addedFindings!),
  );
  const paths = cli("impact", "quote_shipping", "--kind", "call");
  const editor = await project.impact(health, paths.target, ["call"], 2, true, 0, signal);
  assert.equal(editor.length, 1);
  assert.deepEqual(
    paths.paths.map(({ name, ...row }: { name: string }) => row),
    editor,
  );

  // A single cycle is one finding with a distinct navigation target in each file.
  await writeFile(join(root, "left.py"), "import right\n");
  await writeFile(join(root, "right.py"), "# Second module\nimport left\n");
  const cycleFiles = byFile((await project.analyze({ signal })).health);
  for (const [path, line] of [
    ["left.py", 1],
    ["right.py", 2],
  ] as const) {
    const rows = cycleFiles.get(path)?.filter(({ finding }) => finding.rule === "cycle");
    assert.equal(rows?.length, 1);
    assert.equal(rows?.[0].source.startLine, line);
    const focused = cli("health", "--file", path);
    assert.deepEqual(focused.findings.find((f: Finding) => f.rule === "cycle").source, rows?.[0].source);
  }

  await writeFile(
    join(root, "right.py"),
    [
      "from typing import TYPE_CHECKING",
      "if TYPE_CHECKING:",
      "    import left",
      "def process(x):  # complexipy: ignore",
      "    return x if x else 0",
      "",
    ].join("\n"),
  );
  const revised = (await project.analyze({ signal })).health;
  const left = revised.point.snapshot.nodes.find((n) => n.qualifiedName === "left")!;
  const method = revised.point.snapshot.nodes.find((n) => n.qualifiedName === "right.process")!;
  assert.deepEqual(revised.cycles, []);
  assert.deepEqual(revised.gaps, []);
  assert.equal(revised.observations![method.id].cognitive!.status, "suppressed");
  const imports = await project.impact(revised, left.id, ["import"], 2, true, 0, signal);
  assert.equal(imports[0].via?.[0].importContext, "type-only");
  assert.deepEqual(imports[0].via, cli("impact", "left", "--kind", "import").paths[0].via);
});
