import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { blobSizes, decode, git, GitError, objectId, readBlobs, records, regularMode } from "./git";

const fileLimit = 2 * 1024 * 1024;
const snapshotLimit = 32 * 1024 * 1024;
const inventoryLimit = 50_000;
const operationTimeout = 30_000;
const noDirectories = new Set<string>();
const skipped = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".tox",
  ".nox",
  "node_modules",
  "build",
  "dist",
]);

export type Repo = {
  readonly root: string;
  readonly focus: string;
  readonly git: boolean;
  readonly gitRoot?: string;
  readonly prefix: string;
};

type Issue = { path: string; message: string };
type FileSet = { files: Map<string, Buffer>; issues: Issue[] };
type Commit = { id: string; date: string; paths: string[] };
export type History = Commit[] & { readonly shallow?: boolean };

function operationSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(operationTimeout)]);
}

function relative(root: string, selected: string): string | undefined {
  const result = path.relative(root, selected);
  return path.isAbsolute(result) || result.split(path.sep)[0] === ".."
    ? undefined
    : result.split(path.sep).join("/");
}

function safePath(name: string): boolean {
  return name
    .split("/")
    .every(
      (part) =>
        part &&
        part !== "." &&
        part !== ".." &&
        !/[\\\0]/.test(part) &&
        !/^[a-z]:/i.test(part) &&
        (process.platform !== "win32" || !part.includes(":")),
    );
}

function wildcardMatch<T>(
  value: readonly T[],
  pattern: readonly T[],
  star: T,
  equal: (value: T, pattern: T) => boolean,
): boolean {
  let i = 0;
  let j = 0;
  let lastStar = -1;
  let endOfStar = 0;
  while (i < value.length) {
    if (pattern[j] === star) {
      lastStar = j++;
      endOfStar = i;
    } else if (j < pattern.length && equal(value[i], pattern[j])) {
      i++;
      j++;
    } else if (lastStar >= 0) {
      i = ++endOfStar;
      j = lastStar + 1;
    } else {
      return false;
    }
  }
  while (pattern[j] === star) j++;
  return j === pattern.length;
}

export function matches(name: string, patterns: string[]): boolean {
  const parts = name.split("/");
  return patterns.some((pattern) => {
    const segments = (pattern.endsWith("/") ? `${pattern}**` : pattern).replace(/^\//, "").split("/");
    return wildcardMatch(
      parts,
      segments,
      "**",
      (part, segment) =>
        part === segment ||
        wildcardMatch([...part], [...segment], "*", (character, token) => token === "?" || character === token),
    );
  });
}

function excluded(name: string, patterns: string[], directories: ReadonlySet<string> = noDirectories): boolean {
  if (directories.has("")) return true;
  const parts = name.split("/");
  let parent = "";
  for (const part of parts.slice(0, -1)) {
    parent = parent ? `${parent}/${part}` : part;
    if (skipped.has(part) || directories.has(parent) || matches(parent, patterns)) return true;
  }
  return matches(name, patterns);
}

async function worktree(folder: string): Promise<string | undefined> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const answer = await git(folder, ["rev-parse", "--show-toplevel"], signal);
    const decoded = decode(answer.subarray(0, answer.length - 1));
    const root = process.platform === "win32" ? decoded?.replace(/\r$/, "") : decoded;
    return root && path.isAbsolute(root) ? await realpath(root) : undefined;
  } catch {
    return undefined;
  }
}

export async function openScope(selection: string, workspace: string): Promise<Repo> {
  if (!path.isAbsolute(selection) || !path.isAbsolute(workspace))
    throw new Error("Open the selected folder in a workspace first.");
  const [selected, workspaceRoot] = await Promise.all([realpath(selection), realpath(workspace)]);
  if (relative(workspaceRoot, selected) === undefined || !(await stat(selected)).isDirectory()) {
    throw new Error("The selected directory must be inside the workspace.");
  }
  const gitRoot =
    (await worktree(selected)) ?? (selected !== workspaceRoot ? await worktree(workspaceRoot) : undefined);
  const root = gitRoot && relative(workspaceRoot, gitRoot) !== undefined ? gitRoot : workspaceRoot;
  const focus = relative(root, selected);
  if (focus === undefined || (focus && !safePath(focus)))
    throw new Error("The selected directory is outside the analysis scope.");
  return {
    root,
    focus,
    git: gitRoot !== undefined,
    gitRoot,
    prefix: gitRoot ? (relative(gitRoot, root) ?? "") : "",
  };
}

function inventoryBound(count: number): void {
  if (count > inventoryLimit)
    throw new Error(
      `Inventory exceeded ${inventoryLimit} entries. Open a smaller workspace or narrow the analysis exclusions.`,
    );
}

function snapshotBound(bytes: number): void {
  if (bytes > snapshotLimit)
    throw new Error("Eligible Python files exceed the 32 MiB snapshot limit. Narrow the analysis exclusions.");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function fileMetadata(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

type LivePath = { name: string; sparse?: boolean; conflict?: boolean };

function addIssue(issues: Issue[], name: string, message: string): void {
  issues.push({ path: name || ".", message });
}

function localPath(repo: Repo, name: string): string {
  return path.join(repo.root, ...name.split("/"));
}

function directoryInspector(repo: Repo) {
  const checks = new Map<string, Promise<"include" | "nested" | "skip" | "missing" | "unreadable">>();
  return (name: string) => {
    let check = checks.get(name);
    if (!check) {
      check = (async () => {
        const directory = localPath(repo, name);
        try {
          const metadata = await fileMetadata(directory);
          if (!metadata) return "missing";
          if (!metadata.isDirectory() || (await realpath(directory)) !== directory) return "skip";
          if (name && (await fileMetadata(path.join(directory, ".git")))) return "nested";
          if ((await fileMetadata(path.join(directory, "pyvenv.cfg")))?.isFile()) return "skip";
          return "include";
        } catch {
          return "unreadable";
        }
      })();
      checks.set(name, check);
    }
    return check;
  };
}

async function livePaths(
  repo: Repo,
  exclude: string[],
  issues: Issue[],
  signal: AbortSignal,
): Promise<LivePath[]> {
  const inspectDirectory = directoryInspector(repo);
  const reported = new Set<string>();
  async function includeDirectory(name: string, allowMissing = false): Promise<boolean> {
    const disposition = await inspectDirectory(name);
    if (!reported.has(name)) {
      if (disposition === "nested") addIssue(issues, name, "Nested Git repository is outside the analysis scope.");
      if (disposition === "unreadable") addIssue(issues, name, "Directory is unreadable.");
      reported.add(name);
    }
    return disposition === "include" || (allowMissing && disposition === "missing");
  }
  const found = new Map<string, LivePath>();
  let count = 0;
  if (!(await includeDirectory(""))) return [];
  if (repo.git) {
    let focus = "";
    for (const part of repo.focus.split("/").filter(Boolean)) {
      focus = focus ? `${focus}/${part}` : part;
      if (!(await includeDirectory(focus))) break;
    }
    const output = await git(
      repo.root,
      ["ls-files", "-t", "--stage", "--cached", "--others", "--exclude-standard", "-z", "--", "."],
      signal,
    );
    for (const entry of records(output)) {
      signal.throwIfAborted();
      inventoryBound(++count);
      const untracked = entry[0] === 63;
      const tab = untracked ? 1 : entry.indexOf(9);
      const header = untracked ? [] : entry.toString("ascii", 0, tab).split(" ");
      const raw = decode(entry.subarray(tab + 1));
      const name = untracked ? raw?.replace(/\/$/, "") : raw;
      if (!name || !safePath(name)) {
        if (raw === undefined || raw.endsWith(".py"))
          addIssue(issues, ".", "Git contains a filename that cannot be represented safely.");
        continue;
      }
      // Git reports an embedded, untracked worktree as a single directory entry.
      if (untracked && raw?.endsWith("/")) {
        if (!excluded(name, exclude)) await includeDirectory(name);
        continue;
      }
      if (!name.endsWith(".py") || excluded(name, exclude) || header[1] === "160000") continue;
      const parents = name.split("/").slice(0, -1);
      let directory = "";
      let admitted = true;
      for (const part of parents) {
        directory = directory ? `${directory}/${part}` : part;
        if (!(await includeDirectory(directory, header[0] === "S"))) {
          admitted = false;
          break;
        }
      }
      if (!admitted) continue;
      const previous = found.get(name);
      found.set(name, {
        name,
        sparse: header[0] === "S",
        conflict: previous?.conflict || (!untracked && header[3] !== "0"),
      });
    }
  } else {
    const directories = [""];
    while (directories.length > 0) {
      signal.throwIfAborted();
      const parent = directories.pop()!;
      let entries;
      try {
        entries = await opendir(localPath(repo, parent));
      } catch {
        addIssue(issues, parent, "Directory is unreadable.");
        continue;
      }
      for await (const entry of entries) {
        signal.throwIfAborted();
        inventoryBound(++count);
        const name = parent ? `${parent}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink() || excluded(name, exclude)) continue;
        if (!safePath(name) || entry.name.includes("\ufffd")) {
          addIssue(issues, parent, "Directory contains a filename that cannot be represented safely.");
        } else if (entry.isDirectory() && !skipped.has(entry.name) && (await includeDirectory(name))) {
          directories.push(name);
        } else if (entry.isFile() && name.endsWith(".py")) {
          found.set(name, { name });
        }
      }
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs
  );
}

type Capture =
  | { kind: "file"; bytes: Buffer; metadata: BigIntStats }
  | { kind: "missing" | "skipped" | "unstable" | "oversized" };

async function capture(repo: Repo, name: string, signal: AbortSignal): Promise<Capture> {
  const file = localPath(repo, name);
  const before = await fileMetadata(file);
  if (!before) return { kind: "missing" };
  if (!before.isFile() || (await realpath(file)) !== file) return { kind: "skipped" };
  if (before.size > fileLimit) return { kind: "oversized" };
  const source = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await source.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(before, opened) || (await realpath(file)) !== file)
      return { kind: "unstable" };
    const bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await source.read(bytes, offset, bytes.length - offset);
      if (bytesRead === 0) return { kind: "unstable" };
      offset += bytesRead;
    }
    const after = await source.stat({ bigint: true });
    const current = await fileMetadata(file);
    return current && sameFile(before, after) && sameFile(before, current) && (await realpath(file)) === file
      ? { kind: "file", bytes, metadata: current }
      : { kind: "unstable" };
  } finally {
    await source.close();
  }
}

async function readLive(repo: Repo, exclude: string[], signal: AbortSignal, retry = true): Promise<FileSet> {
  const issues: Issue[] = [];
  const files = new Map<string, Buffer>();
  const candidates = await livePaths(repo, exclude, issues, signal);
  const metadata = new Map<string, BigIntStats>();
  let total = 0;
  for (const { name, sparse, conflict } of candidates) {
    signal.throwIfAborted();
    if (conflict) {
      addIssue(issues, name, "Git index has unresolved entries for this file.");
      continue;
    }
    let result: Capture;
    try {
      result = await capture(repo, name, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (missing(error) && !sparse) continue;
      addIssue(issues, name, "Saved file is unreadable.");
      continue;
    }
    if (result.kind === "file") {
      total += result.bytes.length;
      snapshotBound(total);
      files.set(name, result.bytes);
      metadata.set(name, result.metadata);
    } else if (result.kind === "missing" && sparse) {
      addIssue(issues, name, "Tracked file is missing from the sparse working tree.");
    } else if (result.kind === "unstable") {
      if (retry) {
        files.clear();
        return readLive(repo, exclude, signal, false);
      }
      addIssue(issues, name, "Saved file changed during capture.");
    } else if (result.kind === "oversized") {
      addIssue(issues, name, "Saved file exceeds the 2 MiB file limit.");
    }
  }
  for (const [name, before] of metadata) {
    signal.throwIfAborted();
    const after = await fileMetadata(localPath(repo, name)).catch(() => undefined);
    if (after?.isFile() && sameFile(before, after)) continue;
    if (retry) {
      files.clear();
      return readLive(repo, exclude, signal, false);
    }
    files.delete(name);
    addIssue(issues, name, "Saved file changed during capture.");
  }
  return { files, issues };
}

function repositoryPath(repo: Repo, name: string): string | undefined {
  if (!repo.prefix) return name;
  return name.startsWith(`${repo.prefix}/`) ? name.slice(repo.prefix.length + 1) : undefined;
}

function virtualEnvironment(name: string): string | undefined {
  if (name === "pyvenv.cfg") return "";
  if (name.endsWith("/pyvenv.cfg")) return name.slice(0, -"/pyvenv.cfg".length);
}

async function tree(
  repo: Repo,
  revision: string,
  signal: AbortSignal,
): Promise<{
  entries: Map<string, string>;
  environments: Set<string>;
  issues: Issue[];
}> {
  const output = await git(repo.root, ["ls-tree", "-r", "-z", revision, "--", "."], signal);
  const entries = new Map<string, string>();
  const environments = new Set<string>();
  const issues: Issue[] = [];
  let count = 0;
  for (const entry of records(output)) {
    signal.throwIfAborted();
    inventoryBound(++count);
    const tab = entry.indexOf(9);
    const [mode, type, id] = entry.toString("ascii", 0, tab).split(" ");
    const name = decode(entry.subarray(tab + 1));
    if (!name || !safePath(name)) {
      if (name === undefined || name.endsWith(".py"))
        addIssue(issues, ".", "Git contains a filename that cannot be represented safely.");
      continue;
    }
    if (type !== "blob" || !regularMode.test(mode)) continue;
    if (!objectId.test(id)) throw new GitError(undefined);
    const environment = virtualEnvironment(name);
    if (environment !== undefined) environments.add(environment);
    if (name.endsWith(".py")) entries.set(name, id);
  }
  return { entries, environments, issues };
}

async function readRevision(
  repo: Repo,
  revision: string,
  exclude: string[],
  signal: AbortSignal,
): Promise<FileSet> {
  const files = new Map<string, Buffer>();
  let listing: Awaited<ReturnType<typeof tree>>;
  try {
    listing = await tree(repo, revision, signal);
  } catch (error) {
    if (!(error instanceof GitError) || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
    return {
      files,
      issues: [{ path: ".", message: "The commit tree is missing or unavailable in local Git data." }],
    };
  }
  const { entries, environments, issues } = listing;
  const admitted = [...entries].filter(([name]) => !excluded(name, exclude, environments));
  const ids = [...new Set(admitted.map(([, id]) => id))];
  if (ids.length === 0) return { files, issues };
  const sizes = await blobSizes(repo.root, ids, signal);
  let total = 0;
  const needed = new Set<string>();
  for (const [name, id] of admitted) {
    const blob = sizes.get(id);
    if (!blob) {
      addIssue(issues, name, "The file object is missing or unavailable in local Git data.");
    } else if (blob.size > fileLimit) {
      addIssue(issues, name, "Committed file exceeds the 2 MiB file limit.");
    } else {
      total += blob.size;
      snapshotBound(total);
      needed.add(id);
    }
  }
  const contents = new Map<string, Buffer>();
  let batch: { id: string; size: number }[] = [];
  let size = 0;
  async function flush(): Promise<void> {
    if (batch.length === 0) return;
    for (const [id, bytes] of await readBlobs(repo.root, batch, signal)) contents.set(id, bytes);
    batch = [];
    size = 0;
  }
  for (const id of needed) {
    const blob = sizes.get(id)!;
    if (size + blob.size > fileLimit || batch.length >= 256) await flush();
    batch.push(blob);
    size += blob.size;
  }
  await flush();
  for (const [name, id] of admitted.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!needed.has(id)) continue;
    const bytes = contents.get(id);
    if (bytes) files.set(name, bytes);
    else addIssue(issues, name, "The file object is missing or unavailable in local Git data.");
  }
  return { files, issues };
}

async function verifyRoot(repo: Repo): Promise<void> {
  if ((await realpath(repo.root)) !== repo.root) throw new Error("The analysis root changed since it was opened.");
}

export async function read(
  repo: Repo,
  revision: string | undefined,
  exclude: string[],
  signal: AbortSignal,
): Promise<FileSet> {
  const deadline = operationSignal(signal);
  deadline.throwIfAborted();
  await verifyRoot(repo);
  if (revision === undefined) return readLive(repo, exclude, deadline);
  if (!repo.git || !objectId.test(revision)) throw new Error("A resolved local Git commit is required.");
  return readRevision(repo, revision, exclude, deadline);
}

export async function refs(repo: Repo, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  if (!repo.git) return [];
  await verifyRoot(repo);
  const output = await git(
    repo.root,
    ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"],
    operationSignal(signal),
  );
  return output.toString("utf8").split("\n").filter(Boolean);
}

async function commitId(repo: Repo, ref: string, signal: AbortSignal): Promise<string> {
  const output = await git(repo.root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], signal);
  const id = output.toString("ascii").trim();
  if (!objectId.test(id)) throw new Error("Git did not resolve a local commit.");
  return id;
}

export async function resolveCommit(
  repo: Repo,
  ref: string,
  mergeBase: boolean,
  signal: AbortSignal,
): Promise<string> {
  const deadline = operationSignal(signal);
  deadline.throwIfAborted();
  if (!repo.git) throw new Error("This workspace has no available Git worktree.");
  await verifyRoot(repo);
  if (ref !== "HEAD" && !/^[0-9a-f]{7,64}$/i.test(ref) && !(await refs(repo, deadline)).includes(ref)) {
    throw new Error("Choose a known Git ref or a commit ID.");
  }
  const id = await commitId(repo, ref, deadline);
  if (!mergeBase) return id;
  const head = await commitId(repo, "HEAD", deadline);
  let bases: string[];
  try {
    bases = (await git(repo.root, ["merge-base", "--all", "--", head, id], deadline))
      .toString("ascii")
      .trim()
      .split("\n");
  } catch (error) {
    if (error instanceof GitError && error.code === 1)
      throw new Error("A common ancestor is unavailable in local Git history.");
    throw error;
  }
  if (bases.length !== 1 || !objectId.test(bases[0])) {
    throw new Error("Git found multiple merge bases. Choose an explicit commit.");
  }
  return bases[0];
}

type Change = { name: string; before: string; after: string };
type HistoryEntry = { id: string; parent: string | undefined; date: string; changes: Change[] };

function logEntries(repo: Repo, output: Buffer): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const iterator = records(output);
  const next = () => iterator.next().value;
  let entry: HistoryEntry | undefined;
  for (const token of iterator) {
    if (token.length === 0) continue;
    const text = token.toString("ascii").trimStart();
    if (objectId.test(text)) {
      const parent = next()?.toString("ascii").split(" ")[0] || undefined;
      const date = next()?.toString("ascii");
      if ((parent && !objectId.test(parent)) || !date || !Number.isFinite(Date.parse(date)))
        throw new GitError(undefined);
      entry = { id: text, parent, date, changes: [] };
      entries.push(entry);
      continue;
    }
    const modes = /^:(\d{6}) (\d{6}) /.exec(text);
    if (!modes || !entry) throw new GitError(undefined);
    const bytes = next();
    if (!bytes) throw new GitError(undefined);
    const name = decode(bytes);
    const local = name && repositoryPath(repo, name);
    if (local && safePath(local)) entry.changes.push({ name: local, before: modes[1], after: modes[2] });
  }
  return entries;
}

export async function history(
  repo: Repo,
  limit: number,
  since: string | undefined,
  until: string | undefined,
  exclude: string[],
  signal: AbortSignal,
  revision?: string,
): Promise<History> {
  const deadline = operationSignal(signal);
  deadline.throwIfAborted();
  if (!repo.git || limit === 0) return [];
  await verifyRoot(repo);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > inventoryLimit)
    throw new Error("Invalid Git history limit.");
  const from = since ? Date.parse(since) : -Infinity;
  const to = until ? Date.parse(until) : Infinity;
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw new Error("Invalid Git history date range.");
  if (revision !== undefined && !objectId.test(revision))
    throw new Error("A resolved local Git commit is required.");
  let tip: string | undefined = revision ?? (await commitId(repo, "HEAD", deadline));
  const root = repo.gitRoot ?? repo.root;
  const shallow =
    (await git(root, ["rev-parse", "--is-shallow-repository"], deadline)).toString("ascii").trim() === "true";
  const { environments: afterEnvironments } = await tree(repo, tip, deadline);
  const result: History = [];
  let inspected = 0;
  while (tip && result.length < limit) {
    const output = await git(
      root,
      [
        "log",
        "--first-parent",
        "--diff-merges=first-parent",
        "--full-history",
        "--root",
        "--raw",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
        "--max-count=128",
        "--format=%x00%H%x00%P%x00%cI%x00",
        tip,
        "--",
        repo.prefix || ".",
      ],
      deadline,
    );
    const entries = logEntries(repo, output);
    tip = entries.at(-1)?.parent;
    for (const entry of entries) {
      deadline.throwIfAborted();
      inventoryBound(++inspected);
      // A shallow boundary appears as a root to log. It has no observed first
      // parent, so its apparent additions cannot be counted as file touches.
      if (!entry.parent && shallow) break;
      const beforeEnvironments = new Set(afterEnvironments);
      for (const { name, before } of entry.changes) {
        const environment = virtualEnvironment(name);
        if (environment === undefined) continue;
        if (regularMode.test(before)) beforeEnvironments.add(environment);
        else beforeEnvironments.delete(environment);
      }
      const date = Date.parse(entry.date);
      if (date >= from && date <= to) {
        const paths = entry.changes
          .filter(
            ({ name, before, after }) =>
              name.endsWith(".py") &&
              ((regularMode.test(before) && !excluded(name, exclude, beforeEnvironments)) ||
                (regularMode.test(after) && !excluded(name, exclude, afterEnvironments))),
          )
          .map(({ name }) => name)
          .sort();
        if (paths.length > 0) {
          result.push({ id: entry.id, date: entry.date, paths });
          if (result.length === limit) break;
        }
      }
      afterEnvironments.clear();
      for (const name of beforeEnvironments) afterEnvironments.add(name);
    }
  }
  if (shallow && result.length < limit) Object.defineProperty(result, "shallow", { value: true });
  return result;
}

export async function commitDate(repo: Repo, id: string, signal: AbortSignal): Promise<string> {
  if (!objectId.test(id)) throw Error("Select a resolved Git commit.");
  await verifyRoot(repo);
  const value = (
    await git(
      repo.root,
      ["show", "--no-patch", "--no-show-signature", "--format=%cI", id, "--"],
      operationSignal(signal),
    )
  )
    .toString("ascii")
    .trim();
  if (!Number.isFinite(Date.parse(value))) throw Error("Commit timestamp unavailable.");
  return value;
}
