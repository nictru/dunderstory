import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { relativeFile, sourceFile, sourceLine } from "../../packages/vscode/src/host/source";

test("relative paths require a child of the exact root", () => {
  const base = path.resolve("project");
  const root = path.join(base, "shop");
  assert.equal(relativeFile(root, path.join(root, "fólder", "my module.py")), "fólder/my module.py");
  assert.equal(relativeFile(root, root), undefined);
  assert.equal(relativeFile(root, path.join(base, "shop-other", "orders.py")), undefined);
  assert.equal(relativeFile(root, path.join(base, "orders.py")), undefined);
});

test("source navigation rejects changed, outside and symlinked targets", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "dunderstory-sources-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "shop");
  await mkdir(root);
  const name = "fólder and spaces.py";
  const file = path.join(root, name);
  const outside = path.join(directory, "other.py");
  await Promise.all([writeFile(file, "def run():\n    return 1\n"), writeFile(outside, "print('outside')\n")]);
  assert.equal((await sourceFile(root, name)).canonical, file);
  await assert.rejects(sourceFile(root, "../other.py"), /outside/);
  await assert.rejects(sourceFile(root, "removed.py"), /missing/);
  await assert.rejects(sourceFile(root, "."), /outside/);

  try {
    await symlink(outside, path.join(root, "outside.py"), "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.diagnostic("Windows denied creation of a file symlink.");
      return;
    }
    throw error;
  }
  await symlink(file, path.join(root, "alias.py"), "file");
  await assert.rejects(sourceFile(root, "outside.py"), /changed/);
  await assert.rejects(sourceFile(root, "alias.py"), /changed/);
});

test("one-based saved lines map to exact editor lines and a short document fails visibly", () => {
  assert.equal(sourceLine({ path: "a.py", startLine: 1, endLine: 10 }, 10), 0);
  assert.equal(sourceLine({ path: "a.py", startLine: 7, endLine: 8 }, 8), 6);
  assert.throws(() => sourceLine({ path: "a.py", startLine: 7, endLine: 8 }, 7), /changed/);
});
