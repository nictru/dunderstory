import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { git as isolatedGit } from "../../src/host/git";
import { history, matches, openScope, read, refs, resolveCommit } from "../../src/host/repository";

const signal = () => new AbortController().signal;

async function directory(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dunderstory-repo-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function init(root: string): void {
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.name", "Dunderstory");
  git(root, "config", "user.email", "dunderstory@example.com");
  git(root, "config", "commit.gpgsign", "false");
}

async function put(root: string, name: string, bytes: string | Buffer): Promise<void> {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, name), bytes);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

test("the isolated Git process discovers a worktree with the user's global config disabled", async (t) => {
  const root = await directory(t);
  init(root);
  const output = await isolatedGit(root, ["rev-parse", "--show-toplevel"], signal());
  assert.equal(await realpath(output.toString("utf8").trimEnd()), root);
  assert.equal((await openScope(root, root)).git, true);
});

test("nested focus sees its siblings while a capped workspace never enrolls them", async (t) => {
  const root = await directory(t);
  init(root);
  await put(root, "src/shop/café.py", "original");
  await put(root, "src/shop/gone.py", "deleted");
  await put(root, "src/admin/main.py", "admin");
  await put(root, "workspace-sibling.py", "outside the cap");
  await put(root, ".gitignore", "ignored.py\n");
  const first = commit(root, "initial");
  await put(root, "src/shop/café.py", "staged");
  git(root, "add", "src/shop/café.py");
  await put(root, "src/shop/café.py", "saved");
  await put(root, "src/shop/new.py", "new");
  await put(root, "src/shop/ignored.py", "ignored");
  await rm(path.join(root, "src/shop/gone.py"));
  const before = git(root, "status", "--porcelain");

  const wide = await openScope(path.join(root, "src/shop"), root);
  assert.equal(wide.root, root);
  assert.equal(wide.focus, "src/shop");
  assert.ok((await read(wide, undefined, [], signal())).files.has("src/admin/main.py"));

  const cap = await openScope(path.join(root, "src/shop"), path.join(root, "src"));
  assert.equal(cap.focus, "shop");
  assert.equal(cap.prefix, "src");
  const live = await read(cap, undefined, [], signal());
  assert.deepEqual(
    [...live.files].map(([file, data]) => [file, data.toString()]),
    [
      ["admin/main.py", "admin"],
      ["shop/café.py", "saved"],
      ["shop/new.py", "new"],
    ],
  );
  assert.deepEqual(live.issues, []);
  const committed = await read(cap, first, ["admin/**"], signal());
  assert.deepEqual(
    [...committed.files].map(([file, data]) => [file, data.toString()]),
    [
      ["shop/café.py", "original"],
      ["shop/gone.py", "deleted"],
    ],
  );
  assert.equal(await resolveCommit(cap, "HEAD", false, signal()), first);
  assert.deepEqual(await refs(cap, signal()), ["refs/heads/main"]);
  await assert.rejects(resolveCommit(cap, "HEAD~1", false, signal()), /known Git ref/);
  await assert.rejects(resolveCommit(cap, "--help", false, signal()), /known Git ref/);
  assert.equal(git(root, "status", "--porcelain"), before);
});

test("reports sparse gaps and leaves linked worktrees and embedded repositories isolated", async (t) => {
  const workspace = await directory(t);
  const root = path.join(workspace, "root");
  const linked = path.join(workspace, "linked");
  await mkdir(root);
  init(root);
  await put(root, "present.py", "old");
  await put(root, "missing/sparse.py", "missing");
  const id = commit(root, "initial");
  git(root, "worktree", "add", "-qb", "linked", linked);
  git(linked, "update-index", "--skip-worktree", "missing/sparse.py");
  await rm(path.join(linked, "missing"), { recursive: true });
  await put(linked, "present.py", "linked");
  const nested = path.join(linked, "nested");
  await mkdir(nested);
  init(nested);
  await put(nested, "foreign.py", "different repository");
  commit(nested, "initial nested");

  const child = await openScope(nested, linked);
  assert.equal(child.root, nested);
  assert.deepEqual([...(await read(child, undefined, [], signal())).files.keys()], ["foreign.py"]);
  const scope = await openScope(linked, linked);
  assert.equal(scope.root, linked);
  assert.equal(scope.focus, "");
  const live = await read(scope, undefined, [], signal());
  assert.deepEqual([...live.files.keys()], ["present.py"]);
  assert.equal(live.files.get("present.py")?.toString(), "linked");
  assert.ok(live.issues.some((issue) => issue.path === "nested" && /outside/.test(issue.message)));
  assert.ok(live.issues.some((issue) => issue.path === "missing/sparse.py" && /sparse/.test(issue.message)));
  assert.deepEqual([...(await read(scope, id, [], signal())).files.keys()], ["missing/sparse.py", "present.py"]);
});

test("non-Git workspaces share path exclusions, file limits, and canonical containment", async (t) => {
  const workspace = await directory(t);
  const root = path.join(workspace, "project");
  await put(root, "main.py", "");
  await put(root, "other/tests/test_a.py", "excluded");
  await put(root, ".tox/work.py", "excluded");
  await put(root, "local-environment/pyvenv.cfg", "");
  await put(root, "local-environment/lib/work.py", "excluded");
  await put(root, "large.py", Buffer.alloc(2 * 1024 * 1024 + 1));
  const outside = path.join(workspace, "outside");
  await put(outside, "private.py", "outside");

  let symlinks = true;
  try {
    await symlink(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
    await symlink(path.join(outside, "private.py"), path.join(root, "escape.py"), "file");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    symlinks = false;
  }
  const scope = await openScope(root, root);
  assert.equal(scope.git, false);
  assert.equal(scope.focus, "");
  const result = await read(scope, undefined, ["**/tests/**"], signal());
  assert.deepEqual([...result.files.keys()], ["main.py"]);
  assert.equal(result.files.get("main.py")?.length, 0);
  assert.deepEqual(
    result.issues.map((issue) => issue.path),
    ["large.py"],
  );
  await assert.rejects(openScope(outside, root), /inside/);
  if (symlinks) await assert.rejects(openScope(path.join(root, "escape"), root), /inside/);
  await assert.rejects(read(scope, undefined, [], AbortSignal.abort()), { name: "AbortError" });
  assert.ok(matches("base.py", ["**/*.py"]));
  assert.ok(matches("src/a/test1.py", ["src/**/test?.py"]));
  assert.ok(!matches("docs/test12.py", ["**/test?.py"]));
  assert.ok(!matches("docs/src/a.py", ["src/**"]));
});

test("history counts scoped first-parent changes including merges, renames and deletions", async (t) => {
  const root = await directory(t);
  init(root);
  await put(root, "src/a.py", "initial");
  await put(root, "src/virtual/pyvenv.cfg", "");
  await put(root, "src/virtual/ignored.py", "initial");
  const initial = commit(root, "initial");
  git(root, "branch", "topic");
  await put(root, "unrelated.py", "outside scope");
  commit(root, "outside scope");
  await put(root, "src/virtual/ignored.py", "updated");
  commit(root, "outside population");
  git(root, "checkout", "-q", "topic");
  git(root, "mv", "src/a.py", "src/b.py");
  const topic = commit(root, "rename");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", "merged topic", "topic");
  const merge = git(root, "rev-parse", "HEAD");
  await rm(path.join(root, "src/b.py"));
  const deletion = commit(root, "delete");

  const repo = await openScope(path.join(root, "src"), path.join(root, "src"));
  const entries = await history(repo, 30, undefined, undefined, [], signal());
  assert.deepEqual(
    entries.map(({ id, paths }) => [id, paths]),
    [
      [deletion, ["b.py"]],
      [merge, ["a.py", "b.py"]],
      [initial, ["a.py"]],
    ],
  );
  assert.deepEqual(
    (await history(repo, 1, undefined, undefined, [], signal())).map((entry) => entry.id),
    [deletion],
  );
  assert.deepEqual(
    (await history(repo, 30, undefined, undefined, [], signal(), topic)).map((entry) => entry.id),
    [topic, initial],
  );
  assert.deepEqual(await history(repo, 30, "2999-01-01", undefined, [], signal()), []);
  assert.equal(await resolveCommit(repo, "refs/heads/topic", true, signal()), topic);
});

test("the shallow boundary is a history gap and missing committed objects are path gaps", async (t) => {
  const workspace = await directory(t);
  const root = path.join(workspace, "origin");
  await mkdir(root);
  init(root);
  await put(root, "a.py", "one");
  commit(root, "initial");
  await put(root, "a.py", "two");
  const second = commit(root, "second");
  await put(root, "a.py", "three");
  const third = commit(root, "third");
  const clone = path.join(workspace, "clone");
  git(workspace, "clone", "-q", "--depth=2", "--no-local", root, clone);
  const shallow = await openScope(clone, clone);
  const entries = await history(shallow, 30, undefined, undefined, [], signal());
  assert.deepEqual(
    entries.map((entry) => entry.id),
    [third],
  );
  assert.equal(entries.shallow, true);

  const blob = git(root, "rev-parse", `${second}:a.py`);
  const remote = path.join(workspace, "promisor");
  await cp(root, remote, { recursive: true });
  git(root, "config", "core.repositoryformatversion", "1");
  git(root, "config", "extensions.partialClone", "origin");
  git(root, "config", "remote.origin.url", remote);
  git(root, "config", "remote.origin.promisor", "true");
  git(root, "config", "protocol.file.allow", "always");
  const object = path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  await rm(object);
  const original = await openScope(root, root);
  const gap = await read(original, second, [], signal());
  assert.equal(gap.files.size, 0);
  assert.deepEqual(
    gap.issues.map((issue) => issue.path),
    ["a.py"],
  );
  assert.equal(git(remote, "cat-file", "-t", blob), "blob");
  await assert.rejects(realpath(object), { code: "ENOENT" });
});

test("Git overrides, checkout filters and fsmonitor do not affect reads", async (t) => {
  const workspace = await directory(t);
  const root = path.join(workspace, "root");
  const foreign = path.join(workspace, "foreign");
  await mkdir(root);
  await mkdir(foreign);
  init(root);
  init(foreign);
  await put(root, "subject.py", "content");
  const commitId = commit(root, "initial");
  await put(foreign, "outside.py", "outside");
  commit(foreign, "initial");
  await put(root, ".gitattributes", "*.py filter=marker\n");
  git(root, "config", "filter.marker.smudge", "exit 1");
  git(root, "config", "filter.marker.required", "true");
  git(root, "config", "core.fsmonitor", "unexpected-monitor");

  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(foreign, ".git");
  try {
    const repo = await openScope(root, root);
    const live = await read(repo, undefined, [], signal());
    const historical = await read(repo, commitId, [], signal());
    assert.deepEqual([...live.files.keys()], ["subject.py"]);
    assert.equal(historical.files.get("subject.py")?.toString(), "content");
    assert.equal(await resolveCommit(repo, "HEAD", false, signal()), commitId);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test("unmerged index entries leave an explicit gap in the saved comparison", async (t) => {
  const root = await directory(t);
  init(root);
  await put(root, "conflict.py", "first");
  const id = commit(root, "initial");
  const blob = git(root, "rev-parse", "HEAD:conflict.py");
  git(root, "update-index", "--force-remove", "conflict.py");
  execFileSync("git", ["-C", root, "update-index", "--index-info"], {
    input: `100644 ${blob} 1\tconflict.py\n100644 ${blob} 2\tconflict.py\n`,
  });
  const repo = await openScope(root, root);
  assert.ok((await read(repo, id, [], signal())).files.has("conflict.py"));
  const live = await read(repo, undefined, [], signal());
  assert.equal(live.files.has("conflict.py"), false);
  assert.deepEqual(
    live.issues.map((issue) => issue.path),
    ["conflict.py"],
  );
  assert.match(live.issues[0].message, /unresolved/);
});

test("timeline starts at thirty relevant commits and date expansion includes older points", async (t) => {
  const root = await directory(t);
  init(root);
  for (let i = 0; i < 31; i++) {
    await put(root, "change.py", "x = " + i + "\n");
    commit(root, "change " + i);
  }
  await put(root, "README.md", "docs");
  commit(root, "docs only");
  const repo = await openScope(root, root);
  const recent = await history(repo, 30, undefined, undefined, [], signal());
  assert.equal(recent.length, 30);
  assert.equal(recent[0].id, git(root, "rev-parse", "HEAD~1"));
  const expanded = await history(repo, 300, "2000-01-01", "2100-01-01", [], signal());
  assert.equal(expanded.length, 31);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(history(repo, 30, undefined, undefined, [], cancel.signal));
});
