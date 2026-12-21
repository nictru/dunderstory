"""Measurements and their completeness are kept together throughout rollup."""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass

from .graph import CALLABLES, MODULES, PACKAGES, Graph, Row, graph_complete, inputs_complete

LOWER_IS_WORSE = {"maintainability", "coverage", "cohesion"}
METRIC_NAMES = {
    "cognitive": "Cognitive complexity",
    "total": "Total cognitive complexity",
    "cyclomatic": "Cyclomatic complexity",
    "lines": "Code lines",
    "nesting": "Nesting depth",
    "parameters": "Parameters",
    "maintainability": "Maintainability estimate",
    "fanIn": "Incoming dependence",
    "fanOut": "Outgoing dependence",
    "cycles": "Import cycles",
    "inheritance": "Inheritance depth",
    "cohesion": "Instance method cohesion",
    "duplication": "Duplicated lines",
    "public": "Public definitions",
    "churn": "File touches",
    "coverage": "Line coverage",
    "findings": "Measured findings",
}
LOCAL_METRICS = {
    "function": ("cognitive", "cyclomatic", "nesting", "parameters", "lines"),
    "method": ("cognitive", "cyclomatic", "nesting", "parameters", "lines"),
    "module": ("maintainability",),
    "class": ("cohesion", "inheritance"),
}


def cutoff(value: float, metric: str, policy: Row) -> str | None:
    limits = policy["thresholds"].get(metric)
    if not limits:
        return None
    sign = -1 if metric in LOWER_IS_WORSE else 1
    if sign * value > sign * limits[1]:
        return "high"
    if sign * value > sign * limits[0]:
        return "elevated"
    return None


def record(
    health: Row, key: str, metric: str, value: float | None, status: str = "complete", **detail: object
) -> None:
    values = health["values"].setdefault(key, {})
    if value is not None:
        values[metric] = value
    health["observations"].setdefault(key, {})[metric] = {"status": status, **detail}


def _status(available: int, expected: int, incomplete: bool) -> str:
    if not expected and not incomplete:
        return "notApplicable"
    if not available:
        return "unknown"
    return "partial" if incomplete or available < expected else "complete"


def _maintainability(fact: Row) -> float | None:
    lines, decisions = fact["lines"], fact["decisions"]
    volume = fact["tokens"] * math.log2(max(1, fact["vocabulary"]))
    if min(lines, decisions, volume) <= 0:
        return None
    score = 171 - 5.2 * math.log(volume) - 0.23 * decisions - 16.2 * math.log(lines)
    return max(0, min(100, 100 * score / 171))


@dataclass
class Rollup:
    measured: int = 0
    eligible: int = 0
    suppressed: int = 0
    total: int = 0
    peak: int = 0
    over: int = 0
    lines: int = 0
    line_files: int = 0
    files: int = 0
    public: int = 0
    coverage_files: int = 0
    coverage: Row | None = None

    def add_coverage(self, coverage: Row | None) -> None:
        if not coverage:
            return
        if not self.coverage:
            self.coverage = coverage.copy()
            return
        self.coverage["covered"] += coverage["covered"]
        self.coverage["total"] += coverage["total"]
        order = ("verified", "unverified", "stale")
        self.coverage["status"] = max(coverage["status"], self.coverage["status"], key=order.index)

    def merge(self, child: Rollup) -> None:
        self.measured += child.measured
        self.eligible += child.eligible
        self.suppressed += child.suppressed
        self.total += child.total
        self.peak = max(self.peak, child.peak)
        self.over += child.over
        self.lines += child.lines
        self.line_files += child.line_files
        self.files += child.files
        self.public += child.public
        self.coverage_files += child.coverage_files
        self.add_coverage(child.coverage)


def _coverage(health: Row, key: str, coverage: Row | None, files: int, mapped: int) -> None:
    if not coverage:
        record(health, key, "coverage", None, "unknown", reason="No mapped line coverage")
        return
    covered, total, provenance = coverage["covered"], coverage["total"], coverage["status"]
    detail: Row = {"provenance": provenance, "numerator": covered, "denominator": total}
    if not total:
        record(health, key, "coverage", None, "notApplicable", reason="No executable lines", **detail)
        return
    status = "partial" if provenance == "unverified" or mapped < files else "complete"
    if provenance == "stale":
        status = "stale"
    if mapped < files:
        detail["reason"] = f"{mapped} of {files} files mapped"
    record(health, key, "coverage", 100 * covered / total, status, **detail)


def _cycle_counts(graph: Graph, cycles: list[Row]) -> Counter[str]:
    counts: Counter[str] = Counter()
    for cycle in cycles:
        seen = set()
        for key in cycle["members"]:
            while key in graph.nodes and key not in seen:
                seen.add(key)
                key = graph.nodes[key]["parentId"]
        counts.update(seen)
    return counts


def _local(node: Row, fact: Row, policy: Row, coverage: Row | None) -> Rollup:
    kind = node["kind"]
    score = node.get("complexity", {}).get("score") if kind in CALLABLES else None
    roll = Rollup(
        eligible=int(kind in CALLABLES and not node.get("complexitySuppression")),
        suppressed=int(bool(node.get("complexitySuppression"))),
        measured=int(score is not None),
        total=score or 0,
        peak=score or 0,
        over=int(score is not None and cutoff(score, "cognitive", policy) is not None),
        public=int(node["public"] and kind != "folder"),
    )
    if "source" in node and kind in MODULES:
        roll.files = 1
        roll.line_files = int(bool(fact))
        roll.lines = fact.get("lines", 0)
        roll.add_coverage(coverage)
        roll.coverage_files = int(bool(coverage))
    return roll


def _complexity(health: Row, node: Row, roll: Rollup, incomplete: bool) -> None:
    key = node["id"]
    measured, eligible = roll.measured, roll.eligible
    peak = roll.peak if measured else None
    suppressed = node.get("complexitySuppression")
    if node["kind"] in CALLABLES and not suppressed:
        peak = node.get("complexity", {}).get("score")
        measured, eligible = int(peak is not None), 1
    detail = {"reason": "Explicit Complexipy ignore directive"} if suppressed else {}
    record(
        health,
        key,
        "cognitive",
        peak,
        "suppressed" if suppressed else _status(measured, eligible, incomplete),
        numerator=measured,
        denominator=eligible,
        provenance="Complexipy",
        **detail,
    )
    record(
        health,
        key,
        "total",
        roll.total if roll.measured else None,
        "suppressed" if suppressed else _status(roll.measured, roll.eligible, incomplete),
        numerator=roll.measured,
        denominator=roll.eligible,
        provenance="Complexipy",
        **detail,
    )
    health["summaries"][key] = {
        "eligible": roll.eligible,
        "measured": roll.measured,
        "suppressed": roll.suppressed,
        "over": roll.over,
        "files": roll.files,
        "lineFiles": roll.line_files,
    }


def _syntax(health: Row, node: Row, fact: Row, roll: Rollup, files: int, incomplete: bool) -> None:
    key, kind = node["id"], node["kind"]
    if "source" in node and kind in MODULES:
        estimate = _maintainability(fact) if fact else None
        if estimate is None:
            record(
                health,
                key,
                "maintainability",
                None,
                "unknown",
                reason="Code lines, decisions or token volume unavailable",
            )
        else:
            record(
                health,
                key,
                "maintainability",
                estimate,
                provenance="Code lines, decision count and token volume",
            )
    if kind in PACKAGES:
        record(
            health,
            key,
            "lines",
            roll.lines if roll.line_files else None,
            _status(roll.line_files, files, incomplete),
            numerator=roll.line_files,
            denominator=files,
            provenance="Unique code lines across files",
        )
        return
    syntax = {"lines": "lines"}
    if kind in CALLABLES:
        syntax.update(cyclomatic="decisions", nesting="nesting", parameters="parameters")
    for metric, name in syntax.items():
        if name in fact:
            record(health, key, metric, fact[name], provenance="Python syntax tree")
        else:
            record(health, key, metric, None, "unknown", reason="No matching syntax tree facts")


def _dependencies(health: Row, graph: Graph) -> None:
    available = "relationships" in graph.point["snapshot"]
    status = "complete" if graph_complete(graph.point) else "partial"
    dependencies, inheritance = graph.coupling(), graph.inheritances()
    cycles = _cycle_counts(graph, health["cycles"])
    for key, node in graph.nodes.items():
        if available:
            for metric in ("fanIn", "fanOut"):
                counts = dependencies.get(key, {}).get(metric, {})
                by_kind = {name: len(ids) for name, ids in counts.items() if name != "all"}
                record(
                    health,
                    key,
                    metric,
                    len(counts.get("all", ())),
                    status,
                    byKind=by_kind,
                    provenance="Resolved internal relationships",
                )
            if node["kind"] == "folder" or node["kind"] in MODULES:
                record(
                    health,
                    key,
                    "cycles",
                    cycles[key],
                    status,
                    provenance="Resolved import-time dependencies",
                )
        else:
            for metric in ("fanIn", "fanOut", "cycles"):
                record(health, key, metric, None, "unknown", reason="Relationship analysis unavailable")
        if key in inheritance:
            entry = inheritance[key]
            details = (
                {"reason": "External or cyclic inheritance may extend the observed depth"}
                if entry["partial"]
                else {}
            )
            record(
                health,
                key,
                "inheritance",
                entry["depth"],
                "partial" if entry["partial"] else status,
                provenance="Resolved internal bases",
                **details,
            )


def _churn(health: Row, node: Row, churn: Row) -> None:
    path = node.get("source", {}).get("path")
    if not path:
        return
    if churn.get("commits"):
        count = churn["counts"].get(path, 0)
        record(
            health,
            node["id"],
            "churn",
            count,
            numerator=count,
            denominator=churn["commits"],
            provenance="File history",
        )
    else:
        record(health, node["id"], "churn", None, "unknown", reason="File history not loaded")


def measure(health: Row, policy: Row, graph: Graph) -> None:
    point = graph.point
    snapshot = point["snapshot"]
    complete = inputs_complete(point)
    rollups: dict[str, Rollup] = {}
    # Parents precede children in the snapshot. Consume each child's totals exactly once.
    for key, node in reversed(graph.nodes.items()):
        kind = node["kind"]
        fact = point["facts"].get(key, {})
        coverage = point["coverage"].get(key)
        roll = _local(node, fact, policy, coverage)
        for child in graph.children.get(key, ()):
            roll.merge(rollups.pop(child["id"]))
        rollups[key] = roll
        root = key == snapshot["rootId"]
        incomplete = not complete and (kind in PACKAGES or (root and kind not in CALLABLES))
        files = max(snapshot["filesSeen"], roll.files) if root else roll.files
        _complexity(health, node, roll, incomplete)
        _syntax(health, node, fact, roll, files, incomplete)
        record(
            health,
            key,
            "public",
            roll.public,
            "partial" if incomplete else "complete",
            provenance="Static definition visibility",
        )
        _churn(health, node, point.get("churn", {}))
        if kind in PACKAGES:
            _coverage(health, key, roll.coverage, files, roll.coverage_files)
        else:
            _coverage(health, key, coverage, files, int(bool(coverage)))
    _dependencies(health, graph)


def threshold_findings(health: Row, policy: Row) -> Iterator[Row]:
    for node in health["point"]["snapshot"]["nodes"]:
        key = node["id"]
        metrics = LOCAL_METRICS.get(node["kind"], ())
        if "source" in node:
            metrics = (*metrics, "coverage", "fanIn", "fanOut")
        for metric in metrics:
            value = health["values"][key].get(metric)
            if value is None or health["observations"][key][metric]["status"] != "complete":
                continue
            priority = cutoff(value, metric, policy)
            if not priority:
                continue
            warning, high = policy["thresholds"][metric]
            limit = high if priority == "high" else warning
            reason = f"{value:g} {'below' if metric in LOWER_IS_WORSE else 'above'} {limit:g}"
            yield {
                "rule": metric,
                "id": key,
                "title": METRIC_NAMES[metric],
                "evidence": reason,
                "priority": priority,
                "source": node["source"],
                "metric": metric,
                "value": value,
                "reasons": [reason],
                "evidenceValues": {"warning": warning, "high": high},
            }
