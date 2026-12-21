"""Discover and capture eligible source files without following links or mixing saves."""

from __future__ import annotations

import fnmatch
import os
import re
import stat
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from time import monotonic
from typing import Any

from .limits import MAX_FILE, MAX_RESPONSE, SKIP

LIMIT = 50_000
Issues = list[dict[str, str]]


def matches(name: str, patterns: Iterable[str]) -> bool:
    """Match path components. Only ** may cross directory boundaries."""
    parts = name.split("/")
    for pattern in patterns:
        segments = (pattern + ("**" if pattern.endswith("/") else "")).lstrip("/").split("/")
        i = j = 0
        star = -1
        taken = 0
        while i < len(parts):
            if j < len(segments) and segments[j] == "**":
                star, taken = j, i
                j += 1
            elif j < len(segments) and fnmatch.fnmatchcase(parts[i], segments[j].replace("[", "[[]")):
                i += 1
                j += 1
            elif star >= 0:
                taken += 1
                i, j = taken, star + 1
            else:
                break
        if i == len(parts) and all(x == "**" for x in segments[j:]):
            return True
    return False


def safe(name: str) -> bool:
    return (
        bool(name)
        and "\\" not in name
        and ":" not in name
        and "\0" not in name
        and all(x not in ("", ".", "..") for x in name.split("/"))
        and not re.search("[\ud800-\udfff]", name)
    )


def excluded(name: str, patterns: list[str], environments: set[str] | None = None) -> bool:
    dirs = environments or set()
    parts = name.split("/")
    if "" in dirs or any(part in SKIP for part in parts[:-1]):
        return True
    for i in range(1, len(parts)):
        parent = "/".join(parts[:i])
        if parent in dirs or matches(parent, patterns):
            return True
    return matches(name, patterns)


def bounded(items: Iterable[Any]) -> Iterable[Any]:
    for i, item in enumerate(items):
        if i >= LIMIT:
            raise ValueError("Inventory exceeded 50000 entries. Narrow the analysis scope.")
        yield item


def _signature(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns


class Changed(Exception):
    pass


def _capture(file: Path) -> tuple[bytes, tuple[int, ...]] | None:
    info = file.lstat()
    if not stat.S_ISREG(info.st_mode) or file.resolve() != file:
        return None
    if info.st_size > MAX_FILE:
        raise OverflowError("Saved file exceeds the 2 MiB file limit.")
    flags = (
        os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    )
    with os.fdopen(os.open(file, flags), "rb") as source:
        opened = os.fstat(source.fileno())
        # On Windows lstat can report creation time as ctime while fstat reports
        # change time. Compare each timestamp only with later reads of the same kind.
        if (
            not os.path.samestat(info, opened)
            or info.st_size != opened.st_size
            or info.st_mtime_ns != opened.st_mtime_ns
            or file.resolve() != file
        ):
            raise Changed()
        content = source.read(info.st_size + 1)
        if len(content) != info.st_size or _signature(os.fstat(source.fileno())) != _signature(opened):
            raise Changed()
    return content, _signature(info)


@dataclass(frozen=True)
class Entry:
    sparse: bool = False
    conflict: bool = False


@dataclass
class Inventory:
    root: Path
    patterns: list[str]
    issues: Issues = field(default_factory=list)
    files: dict[str, Entry] = field(default_factory=dict)
    _directories: dict[str, str] = field(default_factory=dict)

    def warn(self, name: str, message: str) -> None:
        self.issues.append({"path": name or ".", "message": message})

    def _directory_status(self, name: str) -> str:
        folder = self.root / name
        try:
            if not stat.S_ISDIR(folder.lstat().st_mode) or folder.resolve() != folder:
                return "skip"
            if name and (folder / ".git").exists():
                self.warn(name, "Nested Git repository is outside the analysis scope.")
                return "skip"
            return "skip" if (folder / "pyvenv.cfg").is_file() else "ok"
        except FileNotFoundError:
            return "missing"
        except OSError:
            self.warn(name, "Directory is unreadable.")
            return "skip"

    def _directory(self, name: str, sparse: bool = False) -> bool:
        if name not in self._directories:
            self._directories[name] = self._directory_status(name)
        status = self._directories[name]
        return status == "ok" or (sparse and status == "missing")

    def _admit(self, name: str) -> bool:
        if not safe(name):
            self.warn(".", "Directory contains an unsafe filename.")
            return False
        return not excluded(name, self.patterns)

    def from_git(self, entries: bytes) -> None:
        if not self._directory(""):
            return
        for record in bounded(entries.rstrip(b"\0").split(b"\0")):
            if not record:
                continue
            if record.startswith(b"? "):
                raw, entry = record[2:], Entry()
            else:
                header, raw = record.split(b"\t", 1)
                flag, mode, _, stage = header.split()
                if mode == b"160000":
                    continue
                entry = Entry(sparse=flag == b"S", conflict=stage != b"0")
            name = raw.decode(errors="surrogateescape").removesuffix("/")
            if not self._admit(name):
                continue
            if raw.endswith(b"/"):
                self._directory(name)
                continue
            if not name.endswith(".py"):
                continue
            parts = name.split("/")
            if all(self._directory("/".join(parts[:i]), entry.sparse) for i in range(1, len(parts))):
                self.files[name] = entry

    def walk(self) -> None:
        count = 0
        folders = [self.root] if self._directory("") else []
        while folders:
            parent = folders.pop()
            try:
                for child in parent.iterdir():
                    count += 1
                    if count > LIMIT:
                        raise ValueError("Inventory exceeded 50000 entries. Narrow the analysis scope.")
                    name = child.relative_to(self.root).as_posix()
                    if child.name in SKIP or not self._admit(name) or child.is_symlink():
                        continue
                    if child.is_dir() and self._directory(name):
                        folders.append(child)
                    elif name.endswith(".py") and child.is_file():
                        self.files[name] = Entry()
            except OSError:
                self.warn(parent.relative_to(self.root).as_posix(), "Directory is unreadable.")


def _read(inventory: Inventory, name: str, entry: Entry) -> tuple[bytes, tuple[int, ...]] | None:
    if entry.conflict:
        inventory.warn(name, "Git index has unresolved entries for this file.")
        return None
    try:
        return _capture(inventory.root / name)
    except FileNotFoundError:
        if entry.sparse:
            inventory.warn(name, "Tracked file is missing from the sparse working tree.")
    except OverflowError as exc:
        inventory.warn(name, str(exc))
    except OSError:
        inventory.warn(name, "Saved file is unreadable.")
    return None


def _unchanged(file: Path, stamp: tuple[int, ...]) -> bool:
    try:
        return _signature(file.lstat()) == stamp
    except OSError:
        return False


def saved_files(inventory: Inventory, deadline: float) -> tuple[dict[str, bytes], set[str]]:
    files: dict[str, bytes] = {}
    stamps: dict[str, tuple[int, ...]] = {}
    total = 0
    changed: set[str] = set()
    for name, entry in sorted(inventory.files.items()):
        if monotonic() > deadline:
            raise TimeoutError("Repository scan exceeded 30 seconds.")
        try:
            capture = _read(inventory, name, entry)
        except Changed:
            changed.add(name)
            continue
        if capture is None:
            continue
        files[name], stamps[name] = capture
        total += len(files[name])
        if total > MAX_RESPONSE:
            raise ValueError("Eligible Python files exceed the 32 MiB snapshot limit.")
    changed.update(name for name, stamp in stamps.items() if not _unchanged(inventory.root / name, stamp))
    return files, changed
