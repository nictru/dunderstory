"""Import a coverage.py JSON report without executing any project code."""

from __future__ import annotations

import json
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import UTC, datetime
from itertools import accumulate
from pathlib import Path

from .graph import Row


def _lines(items: object, maximum: int) -> set[int]:
    if not isinstance(items, list) or any(type(v) is not int or not 1 <= v <= maximum for v in items):
        raise ValueError
    return set(items)


def _load(workspace: Path, path: str) -> tuple[Row, float]:
    if Path(path).is_absolute() or ".." in Path(path).parts or ":" in path or path.startswith("\\"):
        raise ValueError
    file = (workspace / path).resolve(strict=True)
    if not file.is_relative_to(workspace) or not file.is_file() or file.stat().st_size > 32 << 20:
        raise ValueError
    data = json.loads(file.read_bytes())
    if not isinstance(data, dict) or not isinstance(data.get("files"), dict):
        raise ValueError
    stamp = file.stat().st_mtime
    meta = data.get("meta", {})
    if isinstance(meta, dict) and isinstance(meta.get("timestamp"), str):
        try:
            stamp = min(stamp, datetime.fromisoformat(meta["timestamp"]).timestamp())
        except (ValueError, OverflowError, OSError):
            pass
    return data["files"], stamp


def _map(files: Row, root: Path, mappings: Row, digests: Row) -> Row:
    mapped: Row = {}
    prefixes = sorted(mappings, key=len, reverse=True)
    for original, entry in files.items():
        name = original.replace("\\", "/")
        for prefix in prefixes:
            if name.startswith(prefix + "/"):
                name = (mappings[prefix] or ".") + name[len(prefix) :]
                break
        if name.startswith("//") or ".." in name.split("/"):
            continue
        candidate = root / name
        if candidate.is_relative_to(root):
            relative = candidate.relative_to(root).as_posix()
            if relative in digests:
                mapped[relative] = None if relative in mapped else entry
    return mapped


def import_coverage(workspace: Path, root: Path, point: Row, options: Row) -> Row:
    gaps: list[str] = []
    coverage: Row = {}
    result = {"coverage": coverage, "gaps": gaps}
    if not options["coveragePath"]:
        return result
    try:
        files, stamp = _load(workspace, options["coveragePath"])
        mapped = _map(files, root, options["coveragePathMappings"], point["digests"])
        date = datetime.fromtimestamp(stamp, UTC).date()
    except (ValueError, OSError, OverflowError, RuntimeError):
        gaps.append("Coverage unavailable. Choose a valid coverage.py JSON report inside the workspace.")
        return result
    owners: dict[str, list[Row]] = defaultdict(list)
    for node in point["snapshot"]["nodes"]:
        if "source" in node:
            owners[node["source"]["path"]].append(node)
    count = 0
    for path, entry in mapped.items():
        try:
            nodes = owners[path]
            if not nodes or not isinstance(entry, dict):
                raise ValueError
            maximum = max(node["source"]["endLine"] for node in nodes)
            executed = _lines(entry.get("executed_lines"), maximum)
            missed = _lines(entry.get("missing_lines"), maximum)
            excluded = _lines(entry.get("excluded_lines", []), maximum)
            if missed & executed:
                raise ValueError
            lines = sorted((executed | missed) - excluded)
            if entry.get("source_sha256") == point["digests"][path]:
                status = "verified"
            elif "source_sha256" in entry or (root / path).stat().st_mtime > stamp:
                status = "stale"
            else:
                status = "unverified"
            prefix = list(accumulate((int(line in executed) for line in lines), initial=0))
            for node in nodes:
                source = node["source"]
                a, b = bisect_left(lines, source["startLine"]), bisect_right(lines, source["endLine"])
                coverage[node["id"]] = {"covered": prefix[b] - prefix[a], "total": b - a, "status": status}
            count += 1
        except (ValueError, OSError):
            gaps.append(f"Ambiguous or invalid coverage for {path}")
    gaps.append(
        f"Coverage · {count} of {len(point['digests'])} files mapped · {date}. Only matching source digests verify freshness."
    )
    return result
