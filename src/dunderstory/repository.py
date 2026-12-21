"""Read bounded saved snapshots and local Git objects, without a checkout."""

from __future__ import annotations

import io
import os
import re
import subprocess
import tempfile
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from time import monotonic
from typing import Any

from .inventory import LIMIT, Inventory, Issues, bounded, excluded, safe, saved_files
from .limits import MAX_FILE, MAX_RESPONSE

OBJECT = re.compile(r"([a-f0-9]{40}|[a-f0-9]{64})")
REGULAR = {"100644", "100755"}


class GitError(RuntimeError):
    pass


def git(root: Path, *args: str, data: bytes = b"", limit: int = 16 << 20, timeout: float = 30) -> bytes:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(
        GIT_ALLOW_PROTOCOL="",
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_CONFIG_NOSYSTEM="1",
        GIT_LITERAL_PATHSPECS="1",
        GIT_NO_LAZY_FETCH="1",
        GIT_NO_REPLACE_OBJECTS="1",
        GIT_OPTIONAL_LOCKS="0",
        GIT_TERMINAL_PROMPT="0",
        LC_ALL="C",
    )
    cmd = [
        "git",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.allow=never",
        "-c",
        "submodule.recurse=false",
        "-c",
        "diff.external=",
        "--no-pager",
        "-C",
        str(root),
        *args,
    ]
    try:
        with tempfile.TemporaryFile() as out:
            subprocess.run(
                cmd,
                env=env,
                input=data,
                stdout=out,
                stderr=subprocess.DEVNULL,
                check=True,
                timeout=max(timeout, 0),
            )
            if out.tell() > limit:
                raise ValueError("Git inventory exceeded the output limit. Narrow the analysis scope.")
            out.seek(0)
            return out.read()
    except (OSError, subprocess.SubprocessError) as exc:
        raise GitError("Git data is unavailable for this workspace.") from exc


def _worktree(folder: Path) -> Path | None:
    try:
        return Path(git(folder, "rev-parse", "--show-toplevel", timeout=5).decode().rstrip("\r\n")).resolve(
            strict=True
        )
    except (GitError, OSError, UnicodeError):
        return None


def _stamp(value: str) -> float:
    date = datetime.fromisoformat(value)
    return (date if date.tzinfo else date.replace(tzinfo=UTC)).timestamp()


@dataclass(frozen=True)
class Repository:
    root: Path
    focus: str
    git_root: Path | None
    prefix: str

    @classmethod
    def open(cls, selection: Path, workspace: Path | None = None) -> Repository:
        selected = selection.resolve(strict=True)
        workspace = (workspace or selection).resolve(strict=True)
        if not selected.is_dir() or not selected.is_relative_to(workspace):
            raise ValueError("The selected directory must be inside the workspace.")
        git_root = _worktree(selected)
        if git_root is None and selected != workspace:
            git_root = _worktree(workspace)
        root = git_root if git_root and git_root.is_relative_to(workspace) else workspace
        focus = selected.relative_to(root).as_posix() if selected != root else ""
        if focus and not safe(focus):
            raise ValueError("The selected directory is outside the analysis scope.")
        prefix = root.relative_to(git_root).as_posix() if git_root and git_root != root else ""
        return cls(root, focus, git_root, prefix)

    def describe(self) -> dict[str, Any]:
        return {
            "root": str(self.root),
            "focus": self.focus,
            "git": bool(self.git_root),
            "gitRoot": str(self.git_root) if self.git_root else None,
            "prefix": self.prefix,
        }

    def _verify(self) -> None:
        if self.root.resolve(strict=True) != self.root or _worktree(self.root) != self.git_root:
            raise ValueError("The workspace or Git root changed. Reopen this folder.")

    def read(self, patterns: list[str], commit: str | None = None) -> tuple[dict[str, bytes], Issues]:
        self._verify()
        if commit is not None:
            if not self.git_root or not OBJECT.fullmatch(commit):
                raise ValueError("A resolved local Git commit is required.")
            return self._revision(patterns, commit)
        deadline = monotonic() + 30
        for attempt in range(2):
            inventory = Inventory(self.root, patterns)
            if self.git_root:
                entries = git(
                    self.root,
                    "ls-files",
                    "-t",
                    "--stage",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                    "-z",
                    "--",
                    ".",
                )
                inventory.from_git(entries)
            else:
                inventory.walk()
            files, changed = saved_files(inventory, deadline)
            if not changed or attempt:
                for name in sorted(changed):
                    files.pop(name, None)
                    inventory.warn(name, "Saved file changed during capture.")
                return files, inventory.issues
        raise AssertionError("unreachable")

    def _tree(self, commit: str) -> tuple[dict[str, str], set[str], Issues]:
        entries = {}
        envs: set[str] = set()
        issues = []
        for row in bounded(git(self.root, "ls-tree", "-r", "-z", commit, "--", ".").split(b"\0")):
            if not row:
                continue
            info, raw = row.split(b"\t", 1)
            mode, kind, oid = info.decode("ascii").split()
            name = raw.decode(errors="surrogateescape")
            if not safe(name):
                issues.append({"path": ".", "message": "Git contains an unsafe filename."})
                continue
            if mode in REGULAR and kind == "blob" and OBJECT.fullmatch(oid):
                if name.split("/")[-1] == "pyvenv.cfg":
                    envs.add(name.rpartition("/")[0])
                if name.endswith(".py"):
                    entries[name] = oid
        return entries, envs, issues

    def _revision(self, patterns: list[str], commit: str) -> tuple[dict[str, bytes], Issues]:
        try:
            tree, envs, issues = self._tree(commit)
        except GitError:
            return {}, [
                {"path": ".", "message": "The commit tree is missing or unavailable in local Git data."}
            ]
        entries = {k: v for k, v in sorted(tree.items()) if not excluded(k, patterns, envs)}
        if not entries:
            return {}, issues
        ids = dict.fromkeys(entries.values())
        check = git(self.root, "cat-file", "--batch-check", data="".join(i + "\n" for i in ids).encode())
        sizes = {}
        for line in check.splitlines():
            parts = line.decode("ascii").split()
            if len(parts) == 3 and parts[1] == "blob":
                sizes[parts[0]] = int(parts[2])
        needed: dict[str, bytes] = {}
        total = 0
        for name, oid in entries.items():
            if oid not in sizes:
                issues.append(
                    {"path": name, "message": "The file object is missing or unavailable in local Git data."}
                )
            elif sizes[oid] > MAX_FILE:
                issues.append({"path": name, "message": "Committed file exceeds the 2 MiB file limit."})
            else:
                total += sizes[oid]
                if total > MAX_RESPONSE:
                    raise ValueError("Eligible Python files exceed the 32 MiB snapshot limit.")
                needed[oid] = b""
        if needed:
            stream = io.BytesIO(
                git(
                    self.root,
                    "cat-file",
                    "--batch",
                    limit=MAX_RESPONSE + (8 << 20),
                    data="".join(i + "\n" for i in needed).encode(),
                )
            )
            for oid in needed:
                header = stream.readline().decode("ascii").split()
                if header != [oid, "blob", str(sizes[oid])]:
                    raise GitError("Git blob changed while scanning.")
                needed[oid] = stream.read(sizes[oid])
                if stream.read(1) != b"\n":
                    raise GitError("Incomplete Git blob.")
        return {k: needed[v] for k, v in entries.items() if v in needed}, issues

    def refs(self) -> list[str]:
        if not self.git_root:
            return []
        self._verify()
        return (
            git(self.root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags")
            .decode()
            .splitlines()
        )

    def resolve(self, ref: str = "HEAD", merge_base: bool = False) -> str:
        if not self.git_root:
            raise ValueError("This workspace has no available Git worktree.")
        self._verify()
        if ref != "HEAD" and not re.fullmatch("[a-fA-F0-9]{7,64}", ref):
            available = self.refs()
            if ref not in available:
                options = [name for name in available if name.split("/", 2)[-1] == ref]
                if not options:
                    raise ValueError("Choose a known Git ref or a commit ID.")
                if len(options) != 1:
                    raise ValueError("Ambiguous Git ref. Specify its full name.")
                ref = options[0]
        oid = git(self.root, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()
        if not OBJECT.fullmatch(oid):
            raise GitError("Git did not resolve a commit.")
        if not merge_base:
            return oid
        bases = git(self.root, "merge-base", "--all", "--", self.resolve(), oid).decode().splitlines()
        if len(bases) != 1 or not OBJECT.fullmatch(bases[0]):
            raise GitError("A unique common ancestor is unavailable in local Git history.")
        return bases[0]

    def date(self, oid: str) -> str:
        if not OBJECT.fullmatch(oid):
            raise ValueError("Select a resolved Git commit.")
        return (
            git(self.root, "show", "--no-patch", "--no-show-signature", "--format=%cI", oid, "--")
            .decode()
            .strip()
        )

    def history(
        self,
        patterns: list[str],
        limit: int = 30,
        since: str | None = None,
        until: str | None = None,
        revision: str | None = None,
    ) -> dict[str, Any]:
        rows: list[dict[str, Any]] = []
        if not self.git_root or limit == 0:
            return {"rows": rows, "shallow": False}
        if limit < 0 or limit > LIMIT:
            raise ValueError("Invalid Git history limit.")
        self._verify()
        low = _stamp(since) if since else float("-inf")
        high = _stamp(until) if until else float("inf")
        if low > high:
            raise ValueError("Invalid Git history date range.")
        tip = revision or self.resolve()
        if not OBJECT.fullmatch(tip):
            raise ValueError("A resolved local Git commit is required.")
        root = self.git_root
        shallow = git(root, "rev-parse", "--is-shallow-repository").strip() == b"true"
        after = self._tree(tip)[1]
        for entry in _log(root, self.prefix, tip, shallow):
            before = entry.previous_environments(after)
            if low <= _stamp(entry.date) <= high:
                paths = entry.eligible_paths(patterns, before, after)
                if paths:
                    rows.append({"id": entry.oid, "date": entry.date, "paths": paths})
                    if len(rows) == limit:
                        break
            after = before
        return {"rows": rows, "shallow": shallow and len(rows) < limit}


@dataclass(frozen=True)
class HistoryEntry:
    oid: str
    parent: str
    date: str
    changes: list[tuple[str, str, str]]

    def previous_environments(self, after: set[str]) -> set[str]:
        before = after.copy()
        for path, previous, _ in self.changes:
            if path.rpartition("/")[2] == "pyvenv.cfg":
                (before.add if previous in REGULAR else before.discard)(path.rpartition("/")[0])
        return before

    def eligible_paths(self, patterns: list[str], before: set[str], after: set[str]) -> list[str]:
        return sorted(
            path
            for path, prev, curr in self.changes
            if path.endswith(".py")
            and (
                (prev in REGULAR and not excluded(path, patterns, before))
                or (curr in REGULAR and not excluded(path, patterns, after))
            )
        )


def _log(root: Path, prefix: str, tip: str, shallow: bool) -> Iterable[HistoryEntry]:
    deadline = monotonic() + 30
    inspected = 0
    while tip:
        output = git(
            root,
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
            prefix or ".",
            timeout=deadline - monotonic(),
        )
        tip = ""
        for entry in _log_entries(output, prefix):
            inspected += 1
            if inspected > LIMIT:
                raise ValueError("Git history inventory exceeds 50000 commits.")
            tip = entry.parent
            if shallow and not tip:
                return
            yield entry


def _log_entries(output: bytes, prefix: str) -> Iterable[HistoryEntry]:
    parts = iter(output.split(b"\0"))
    oid = parent = date = ""
    changes: list[tuple[str, str, str]] = []
    for token in parts:
        if not token:
            continue
        field = token.lstrip().decode("ascii")
        if OBJECT.fullmatch(field):
            if oid:
                yield HistoryEntry(oid, parent, date, changes)
            oid = field
            parent = next(parts).decode("ascii").split(" ")[0]
            date = next(parts).decode("ascii")
            changes = []
        else:
            match = re.match(r":(\d{6}) (\d{6}) ", field)
            if not match or not oid:
                raise GitError("Malformed Git history.")
            name = next(parts).decode(errors="surrogateescape")
            if prefix:
                if not name.startswith(prefix + "/"):
                    continue
                name = name[len(prefix) + 1 :]
            if safe(name):
                changes.append((name, match[1], match[2]))
    if oid:
        yield HistoryEntry(oid, parent, date, changes)
