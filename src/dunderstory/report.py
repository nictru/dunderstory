"""Source-free Markdown for the CLI, editor reports, and copyable review briefs."""

from __future__ import annotations

import html
import math
import re
import unicodedata
from collections.abc import Iterable
from datetime import UTC, datetime

from .graph import Row, graph_complete
from .measure import METRIC_NAMES

SECTION_LIMIT = 60
LABELS = {
    "concentration": (
        "Concentrated responsibilities",
        "Review how callers and responsibilities are distributed across this region.",
    ),
    "surface": ("Growing public surface", "Check whether new public members are intended for external use."),
    "cycle": ("Import cycle", "Inspect the imports along the witness path."),
    "dependency": (
        "Dependency rule violation",
        "Inspect the resolved dependency at the marked import or reference.",
    ),
    "duplication": ("Duplication candidate", "Check whether the matching regions need to change together."),
    "cohesion": (
        "Instance method cohesion",
        "Inspect groups of methods disconnected from one another by both field access and calls.",
    ),
    "unused": (
        "Few internal references",
        "Check registrations, overrides, external entry points and dynamic callers.",
    ),
    "stale-ignore": (
        "Review Complexipy ignore directive",
        "The score without this directive is within the configured limit.",
    ),
    "indirection": ("Forwarded call", "Inspect the wrapper's arguments, decorators and callers."),
    "defensive": ("Defensive control flow", "Inspect the indicated validation and recovery paths."),
    "configuration": (
        "Configuration-heavy signature",
        "Inspect which optional parameters and flags change behavior.",
    ),
    "reported-coverage": (
        "Unverified coverage with observed dependents",
        "Verify the report corresponds to these saved source files.",
    ),
    "signature": ("Public parameter shape changed", "Inspect known call sites and the public signature."),
    "fragmentation": (
        "Lower peak with higher total complexity",
        "Inspect the new helpers and forwarding paths.",
    ),
}
EVIDENCE_LABELS = {
    "scoreWithoutIgnore": "points without the ignore directive",
    "lines": "code lines",
    "publicGrowth": "new public definitions",
    "occurrences": "occurrences",
    "similarity": "similarity percent",
    "methods": "methods",
    "fields": "instance fields",
    "connectedPairs": "connected pairs",
    "components": "groups",
    "totalPairs": "method pairs",
    "coupling": "observed coupling",
    "linkedCalls": "linked calls",
    "decorated": "decorated",
    "observedReferences": "observed references",
    "guards": "guards",
    "handlers": "broad handlers",
    "compatibility": "compatibility paths",
    "nesting": "nesting depth",
    "flags": "flags",
    "unused": "unused",
    "optional": "optional parameters",
    "observedCalls": "observed calls",
    "coverage": "reported coverage percent",
    "fanIn": "incoming dependents",
    "modules": "modules",
    "edges": "edges",
    "knownCallers": "known callers",
    "oldPeak": "previous peak",
    "newPeak": "target peak",
    "oldTotal": "previous total",
    "newTotal": "target total",
    "oldCount": "previous measured count",
    "newCount": "target measured count",
    "warning": "warning threshold",
    "high": "high threshold",
}
TRANSITIONS = {
    "new": "new",
    "worsened": "worsened",
    "unchanged": "unchanged",
    "improved": "improved and still over the threshold",
    "resolved": "resolved",
    "unknown": "comparison unavailable",
}


def plain(value: str) -> str:
    return "".join(" " if unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") else c for c in value)


def markdown(value: str) -> str:
    return re.sub(r"([\\\x60*_{}\[\]()#+!|~$])", r"\\\1", html.escape(plain(value), quote=False))


def _path(path: str) -> str:
    if (
        not path
        or len(path) > 2048
        or re.search(r"[\\:]", path)
        or any(p in ("", ".", "..") for p in path.split("/"))
    ):
        return ""
    return markdown(path)


def _location(source: Row | None) -> str:
    if not source or not (path := _path(source.get("path", ""))):
        return ""
    a, b = source.get("startLine"), source.get("endLine")
    if type(a) is not int or type(b) is not int or not 1 <= a <= b:
        return ""
    return f"{path} line {a}" if a == b else f"{path} lines {a}–{b}"


def _name(value: str) -> str:
    return markdown(value) if len(value) <= 512 and not re.search(r"[/:\\]", value) else ""


def _number(value: object) -> str:
    return (
        f"{value:.2f}".rstrip("0").rstrip(".")
        if isinstance(value, (float, int)) and math.isfinite(value)
        else "unavailable"
    )


def _summary(key: str, date: str, snapshot: Row) -> str:
    identifier = markdown(key) if re.fullmatch(r"[\w-]{1,128}", key) else "unavailable"
    try:
        date = (
            datetime.fromisoformat(date)
            .astimezone(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, OverflowError):
        date = "date unavailable"
    return f"{identifier} · {date} · {_number(snapshot.get('filesParsed'))} of {_number(snapshot.get('filesSeen'))} eligible files parsed"


def _join(*values: str) -> str:
    return " · ".join(filter(None, values))


def focus_findings(
    file: str | None, groups: dict[str, Iterable[Row]], include_accepted: bool = False
) -> dict[str, list[Row]]:
    def collect(items: Iterable[Row]) -> Iterable[Row]:
        for item in items:
            if not include_accepted and item.get("accepted"):
                continue
            if not file or (item.get("source") or {}).get("path") == file:
                yield item
                continue
            for source in item.get("locations", ()):
                if source["path"] == file:
                    yield {**item, "source": source}
                    break

    return {label: list(collect(items)) for label, items in groups.items()}


class Review:
    def __init__(self, health: Row, changes: Row | None = None):
        self.health = health
        self.changes = changes or {}
        self.snapshot = health["point"]["snapshot"]
        self.nodes = {n["id"]: n for n in self.snapshot["nodes"]}
        self.matches = {m["after"]: m for m in self.changes.get("matches", []) if "after" in m}
        self.cycles = {c["edges"][0]["source"]: c["witness"] for c in health.get("cycles", [])}

    def name(self, key: str) -> str:
        return _name(self.nodes.get(key, {}).get("qualifiedName", ""))

    def measurement(self, key: str, metric: str, fallback: float | None = None) -> str:
        old = self.changes.get("before", {}).get(key, {}).get(metric)
        value = self.health["values"].get(key, {}).get(metric)
        delta = self.changes.get("deltas", {}).get(key, {}).get(metric)
        if old is not None and delta is not None and value is not None:
            return f"{_number(old)} → {_number(value)} ({'+' if delta > 0 else ''}{_number(delta)})"
        return _number(fallback) if fallback is not None else ""

    def finding(self, item: Row) -> str:
        key, metric = item["id"], item.get("metric", "")
        label, hint = LABELS.get(
            item["rule"],
            (METRIC_NAMES.get(metric, "Recorded finding"), "Inspect the evidence at the marked definition."),
        )
        observation = self.health.get("observations", {}).get(key, {}).get(metric, {})
        parts = [
            label,
            self.name(key),
            _location(item.get("source")),
            TRANSITIONS.get(item.get("transition", ""), ""),
            self.measurement(key, metric, item.get("value")),
        ]
        if "numerator" in observation and "denominator" in observation:
            parts.append(f"{_number(observation['numerator'])} / {_number(observation['denominator'])}")
        if item.get("partial") or observation.get("status", "complete") != "complete":
            parts.append(observation.get("status", "partial evidence"))
        if observation.get("provenance") in ("verified", "unverified", "stale"):
            parts.append(f"{observation['provenance']} coverage")
        parts.extend(
            f"{_number(value)} {EVIDENCE_LABELS[field]}"
            for field, value in item.get("evidenceValues", {}).items()
            if field in EVIDENCE_LABELS
        )
        if "directProductionDependents" in item:
            parts.append(f"{_number(item['directProductionDependents'])} direct production dependents")
        if item["rule"] != "cycle" and len(item.get("locations", [])) > 1:
            parts.append(", ".join(_location(s) for s in item["locations"][:8]))
        if item["rule"] == "cycle" and key in self.cycles:
            witness = self.cycles[key]
            parts.append(
                " → ".join(self.name(k) or "unknown module" for k in witness[:16])
                + (" → …" if len(witness) > 16 else "")
            )
        method = self.matches.get(key, {}).get("method")
        parts.extend([{"identity": "exact identity", "move": "confirmed move"}.get(method, ""), hint])
        return _join(*parts)

    def subject(self, match: Row) -> str:
        previous = match.get("previous", {})
        before = _join(_name(previous.get("name", "")), _location(previous.get("source")))
        key = match.get("after", "")
        after = _join(self.name(key), _location(self.nodes.get(key, {}).get("source")))
        return " → ".join(filter(None, [before, after])) or "Definition location unavailable"

    def header(self, selected: Row | None, removed: Row | None) -> list[str]:
        point = self.health["point"]
        previous = (removed or {}).get("previous", {})
        label = (
            self.name(selected["id"])
            if selected
            else _name(previous.get("name", ""))
            if removed
            else "Repository"
        )
        lines = ["# Static quality review", "", f"- Scope · {label or 'Selected definition'}"]
        if location := _location((selected or previous).get("source")):
            lines.append("- Location · " + location)
        lines.append("- Target · " + _summary(point["id"], point["date"], self.snapshot))
        if self.changes:
            summary = self.changes.get("baseSummary", {})
            lines.append(
                "- Baseline · " + _summary(self.changes.get("baseId", ""), summary.get("date", ""), summary)
            )
        thresholds = [
            f"{METRIC_NAMES[k]} {_number(a)} / {_number(b)}"
            for k, (a, b) in self.health.get("thresholds", {}).items()
            if k in METRIC_NAMES
        ]
        if thresholds:
            lines.append("- Warning / high thresholds · " + _join(*thresholds))
        return lines

    def scope(self, selection: str | None) -> set[str]:
        if not selection:
            return set()
        scope = {selection}
        for key, node in self.nodes.items():
            if node["parentId"] in scope:
                scope.add(key)
        return scope

    def findings(self, scope: set[str], file: str | None) -> Iterable[str]:
        def group(title: str, entries: Iterable[Row]) -> Iterable[str]:
            if file:
                entries = focus_findings(file, {title: entries}, include_accepted=True)[title]
            elif scope:
                entries = (
                    item
                    for item in entries
                    if item["id"] in scope or scope.intersection(item.get("related", ()))
                )
            return _section(title, (self.finding(item) for item in entries))

        if self.changes:
            for key, title in (
                ("regressions", "New and worsened findings"),
                ("improvements", "Improvements"),
                ("existing", "Existing findings"),
                ("addedFindings", "Findings on added subjects"),
                ("unknown", "Uncertain findings"),
            ):
                yield from group(title, self.changes.get(key, []))
            yield from self.definitions(scope)
            yield from group("Review candidates", self.changes["candidates"])
            yield from group("Accepted findings", self.changes.get("accepted", []))
        else:
            entries = self.health["findings"]
            for flag, title in ((False, "Measured findings"), (True, "Review candidates")):
                yield from group(
                    title,
                    (
                        item
                        for item in entries
                        if not item.get("accepted") and (item["priority"] == "candidate") == flag
                    ),
                )
            yield from group("Accepted findings", (item for item in entries if item.get("accepted")))
        yield from _section("Suppressed cognitive complexity", self.suppressions(scope, file))

    def suppressions(self, scope: set[str], file: str | None) -> Iterable[str]:
        for key, node in self.nodes.items():
            if not node.get("complexitySuppression") or (scope and key not in scope):
                continue
            if not file or node.get("source", {}).get("path") == file:
                yield _join(self.name(key), _location(node.get("source")), "Complexipy ignore directive")

    def definitions(self, scope: set[str]) -> Iterable[str]:
        for method, title in (("added", "Added"), ("removed", "Removed"), ("move", "Moved")):
            yield from _section(
                title + " definitions",
                (
                    self.subject(m)
                    for m in self.changes["matches"]
                    if m["method"] == method and (not scope or m.get("after", m.get("before")) in scope)
                ),
            )
        yield from _section(
            "Uncertain matches",
            (
                f"{len(g['before'])} baseline and {len(g['after'])} target definitions · "
                + (", ".join(self.name(k) for k in g["after"][:8]) or "identity unavailable")
                for g in self.changes.get("ambiguities", [])
                if not scope or scope.intersection(g["after"] + g["before"])
            ),
        )

    def measures(self, subject: str, observations: Row) -> Iterable[str]:
        for metric, name in METRIC_NAMES.items():
            value = self.health["values"][subject].get(metric)
            if value is None or metric == "findings":
                continue
            status = observations.get(metric, {}).get("status", "complete")
            yield _join(
                name, self.measurement(subject, metric, value), status if status != "complete" else ""
            )

    def unscored(self) -> Iterable[str]:
        for key, node in self.nodes.items():
            status = self.health.get("observations", {}).get(key, {}).get("cognitive", {}).get("status")
            if status == "unknown" and node["kind"] in ("function", "method"):
                yield _join("Unscored cognitive complexity", self.name(key), _location(node.get("source")))

    def gaps(self, observations: Row) -> Iterable[str]:
        if not graph_complete(self.health["point"]):
            yield "The import and reference graph is incomplete."
        issues = self.snapshot["issues"]
        paths = sorted({_path(issue.get("path", "")) for issue in issues} - {""})
        for path in paths:
            yield f"Input or analysis evidence unavailable at {path}."
        if issues and not paths:
            yield f"{len(issues)} input or analysis issues affect this point."
        if observations.get("coverage", {}).get("status") == "unknown":
            yield "No mapped line coverage for this scope."
        if self.health["gaps"]:
            yield f"{len(self.health['gaps'])} recorded quality evidence gaps."
            yield from self.unscored()
        if self.changes.get("gaps"):
            yield f"{len(self.changes['gaps'])} recorded comparison notices or evidence gaps."


def _section(title: str, entries: Iterable[str]) -> Iterable[str]:
    total = 0
    for total, line in enumerate(entries, 1):
        if total == 1:
            yield from ("", "## " + title, "")
        if total <= SECTION_LIMIT:
            yield "- " + line
    if total > SECTION_LIMIT:
        yield f"- {total - SECTION_LIMIT} additional entries in this section."


def report(
    health: Row,
    changes: Row | None = None,
    selection: str | None = None,
    finding: Row | None = None,
    *,
    file: str | None = None,
) -> str:
    review = Review(health, changes)
    selected = review.nodes.get(selection or "")
    removed = next(
        (
            m
            for m in review.changes.get("matches", [])
            if selection and m.get("before") == selection and "after" not in m
        ),
        None,
    )
    if selection and not selected and not removed:
        return "# Static quality review\n\nThe selected subject is unavailable.\n"
    lines = review.header(selected, removed)
    if finding:
        lines.extend(["", "## Finding", "", review.finding(finding)])
        if health["gaps"] or review.changes.get("gaps"):
            lines.extend(["", "Some evidence is incomplete. Check the review before drawing conclusions."])
        return "\n".join(lines) + "\n"

    lines.extend(review.findings(review.scope(selection), file))
    subject = selection or review.snapshot["rootId"]
    observations = health.get("observations", {}).get(subject, {})
    if not removed:
        lines.extend(_section("Measurements", review.measures(subject, observations)))
    lines.extend(_section("Evidence gaps", review.gaps(observations)))
    if selection:
        lines.extend(
            [
                "",
                "Finding and measurement sections are scoped to the selected definition and its descendants.",
            ]
        )
    return "\n".join(lines) + "\n"
