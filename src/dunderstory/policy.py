"""Shared defaults, repository configuration and explicit editor overrides."""

from __future__ import annotations

import math
import tomllib
from collections.abc import Callable
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

from .graph import KINDS, Graph, Row, legacy_subject
from .inventory import matches
from .measure import LOCAL_METRICS, LOWER_IS_WORSE

DEFAULTS: Row = {
    "thresholds": {
        "cognitive": [15, 30],
        "cyclomatic": [10, 20],
        "lines": [50, 100],
        "nesting": [3, 5],
        "parameters": [5, 8],
    },
    "testPatterns": ["**/tests/**", "**/test/**", "**/test_*.py", "**/*_test.py"],
    "enabledRules": {},
    "layers": {},
    "dependencyRules": [],
    "exceptions": [],
}
PROJECT_KEYS = {
    "thresholds",
    "layers",
    "dependencies",
    "enabledRules",
    "exceptions",
    "exclude",
    "testPatterns",
    "coveragePath",
    "coveragePathMappings",
}
THRESHOLDS = {"coverage", "fanIn", "fanOut"}.union(*LOCAL_METRICS.values())


def _project(root: Path, gaps: list[str]) -> Row:
    file = root / "pyproject.toml"
    try:
        if file.lstat().st_size > 1 << 20 or file.is_symlink() or not file.is_file():
            raise ValueError
        with file.open("rb") as stream:
            tool = tomllib.load(stream).get("tool", {})
        if not isinstance(tool, dict) or "dunderstory" not in tool:
            return {}
        values = tool["dunderstory"]
        if not isinstance(values, dict):
            raise ValueError
        if values.keys() - PROJECT_KEYS:
            gaps.append("Unknown setting in [tool.dunderstory] in pyproject.toml.")
        project = {key: value for key, value in values.items() if key in PROJECT_KEYS}
        if "dependencies" in project:
            project["dependencyRules"] = project.pop("dependencies")
        return project
    except FileNotFoundError:
        return {}
    except (ValueError, OSError, RecursionError):
        gaps.append(
            "Cannot read [tool.dunderstory]. Check pyproject.toml syntax, file type and size (1 MiB limit)."
        )
        return {}


def _strings(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) and 0 < len(item) < 1024 for item in value)


def _threshold(value: Any) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 2
        and all(
            type(item) in (int, float) and 0 <= item <= 2**53 - 1 and math.isfinite(item) for item in value
        )
    )


def _expiry(value: str) -> datetime:
    stamp = datetime.fromisoformat(value)
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)


def _exception(entry: Row) -> bool:
    if not all(isinstance(entry.get(key), str) and entry[key] for key in ("rule", "subject", "reason")):
        return False
    if "expiry" not in entry:
        return True
    if isinstance(entry["expiry"], date):
        entry["expiry"] = entry["expiry"].isoformat()
    try:
        _expiry(entry["expiry"])
    except (TypeError, ValueError):
        return False
    return True


def acceptance(policy: Row, rule: str, node: Row, graph: Graph) -> str | None:
    for entry in policy["exceptions"]:
        if entry["rule"] != rule:
            continue
        if entry.get("expiry") and _expiry(entry["expiry"]) <= datetime.now(UTC):
            continue
        subject = entry["subject"]
        if (
            subject in (node["id"], node["qualifiedName"])
            or ("source" in node and matches(node["source"]["path"], [subject]))
            or (subject not in graph.qualified_names and legacy_subject(node, graph.nodes, subject))
        ):
            return entry["reason"]
    return None


class SettingsReader:
    def __init__(self, values: Row):
        self.values = values
        self.gaps: list[str] = []

    def invalid(self, key: str) -> None:
        self.gaps.append(
            f"Invalid entries for {key} were skipped. Check project settings and editor overrides."
        )

    def entries(self, key: str, validate: Callable[[Any], bool]) -> Row:
        table = self.values.get(key, {})
        if not isinstance(table, dict):
            self.invalid(key)
            return {}
        result = {}
        for name, value in table.items():
            if name and validate(value):
                result[name] = value
            else:
                self.invalid(f"{key}.{name}")
        return result

    def array(self, key: str, fields: set[str], validate: Callable[[Row], bool]) -> list[Row]:
        items = self.values.get(key, [])
        if not isinstance(items, list):
            self.invalid(key)
            return []
        result = []
        for item in items:
            if isinstance(item, dict) and not item.keys() - fields and validate(item):
                result.append(item)
            else:
                self.invalid(key)
        return result

    def patterns(self, key: str, fallback: list[str]) -> list[str]:
        value = self.values.get(key, fallback)
        if _strings(value):
            return value
        self.invalid(key)
        return fallback

    def limit(self, key: str, fallback: int, maximum: int) -> int:
        value = self.values.get(key, fallback)
        if type(value) is int and 0 < value <= maximum:
            return value
        self.invalid(key)
        return fallback


def settings(values: Row, defaults: Row = DEFAULTS) -> Row:
    reader = SettingsReader(values)
    thresholds = defaults["thresholds"].copy()
    for metric, (warning, high) in reader.entries("thresholds", _threshold).items():
        if metric not in THRESHOLDS or (warning < high if metric in LOWER_IS_WORSE else warning > high):
            reader.invalid("thresholds." + metric)
        else:
            thresholds[metric] = [warning, high]
    layers = reader.entries("layers", _strings)

    def dependency(rule: Row) -> bool:
        kinds = rule.setdefault("kinds", [])
        return (
            all(isinstance(rule.get(k), str) and rule[k] in layers for k in ("from", "to"))
            and isinstance(rule.get("allow"), bool)
            and _strings(kinds)
            and not set(kinds).difference(KINDS)
        )

    policy = {
        "thresholds": thresholds,
        "layers": layers,
        "dependencyRules": reader.array("dependencyRules", {"from", "to", "allow", "kinds"}, dependency),
        "exceptions": reader.array("exceptions", {"rule", "subject", "reason", "expiry"}, _exception),
        "testPatterns": reader.patterns("testPatterns", defaults["testPatterns"]),
        "enabledRules": {
            **defaults["enabledRules"],
            **reader.entries("enabledRules", lambda v: isinstance(v, bool)),
        },
    }
    path = values.get("coveragePath", "")
    if not isinstance(path, str):
        reader.invalid("coveragePath")
        path = ""
    return {
        "policy": policy,
        "exclude": reader.patterns("exclude", []),
        "coveragePath": path,
        "coveragePathMappings": reader.entries("coveragePathMappings", lambda v: isinstance(v, str)),
        "maxPoints": reader.limit("history.maxPoints", 100, 1000),
        "maxMiB": reader.limit("history.maxMiB", 128, 2048),
        "gaps": reader.gaps,
    }


def project_settings(root: Path, overrides: Row | None = None) -> Row:
    gaps: list[str] = []
    values = _project(root, gaps)
    for key, value in (overrides or {}).items():
        if isinstance(value, dict) and isinstance(values.get(key), dict):
            values[key].update(value)
        else:
            values[key] = value
    result = settings(values)
    if "coveragePath" not in (overrides or {}):
        result["coverageRoot"] = str(root)
    result["gaps"][:0] = gaps
    return result
