"""Build one ranked, evidence-backed health assessment for all clients."""

from __future__ import annotations

import json
import math
from collections import Counter
from collections.abc import Iterator

from .candidates import candidates
from .graph import CALLABLES, Graph, Row, anchor, dependency_findings, graph_complete, policy_layers
from .inventory import matches
from .measure import cutoff, measure, record, threshold_findings
from .policy import DEFAULTS, acceptance

SEVERITY = {"high": 0, "elevated": 1, "candidate": 2}
TRANSITIONS = ("new", "worsened", "unchanged", "improved", "resolved", "unknown")
ISSUE_REASONS = {
    "limit": "File limit",
    "encoding": "Unsupported source encoding",
    "unreadable": "Unreadable source",
    "parse": "Could not parse source",
    "syntax": "Could not parse source",
    "facts": "Static facts unavailable",
    "relationships": "Relationship analysis unavailable",
    "complexity": "Complexity analysis unavailable",
    "changed": "Source changed during analysis",
    "sparse": "Source missing from sparse checkout",
    "conflict": "Unmerged source",
}


def finding_order(item: Row) -> tuple:
    source = item.get("source") or {}
    return (
        bool(item.get("accepted")),
        SEVERITY[item["priority"]],
        TRANSITIONS.index(item.get("transition", "unchanged")),
        -item.get("contextCount", 0),
        -item.get("directProductionDependents", 0),
        source.get("path", ""),
        source.get("startLine", 0),
        item["rule"],
        item["id"],
        item.get("key", ""),
    )


def _cohort(health: Row, metric: str, subjects: list[str]) -> tuple[float, str] | None:
    if any(health["observations"][key].get(metric, {}).get("status") != "complete" for key in subjects):
        return None
    values = (health["values"][key].get(metric, 0) for key in subjects)
    positive = sorted(value for value in values if value > 0)
    if len(positive) < 10:
        return None
    cut = positive[math.ceil(len(positive) * 0.9) - 1]
    if cut == positive[0]:
        return None
    return cut, f"high at {cut}, {len(positive)} positive observations, {positive.count(cut)} tied at cutoff"


def _issues(snapshot: Row) -> list[str]:
    gaps = []
    if snapshot["filesParsed"] < snapshot["filesSeen"]:
        gaps.append(
            f"Parsed {snapshot['filesParsed']} of {snapshot['filesSeen']} eligible files. Graph and repository rollups can be incomplete."
        )
    for issue in snapshot["issues"]:
        reason = ISSUE_REASONS.get(issue["code"], "Input evidence unavailable")
        gaps.append(f"{reason} at {issue['path']}." if issue.get("path") else f"{reason}.")
    if "relationships" not in snapshot:
        gaps.append("Relationship analysis unavailable.")
    return gaps


def _cycles(health: Row, graph: Graph) -> Iterator[Row]:
    complete = graph_complete(graph.point)
    for cycle in health["cycles"]:
        edge = cycle["edges"][0]
        key = edge["source"]
        locations: dict[str, Row] = {}
        for link in cycle["edges"]:
            member = graph.nodes[link["source"]]
            if "source" in member:
                locations.setdefault(member["source"]["path"], anchor(member, link["line"]))
        yield {
            "rule": "cycle",
            "metric": "cycles",
            "id": key,
            "title": "Import cycle",
            "evidence": " → ".join(graph.nodes[member]["qualifiedName"] for member in cycle["witness"]),
            "priority": "high",
            "source": anchor(graph.nodes[key], edge["line"]),
            "related": [member for member in cycle["members"] if member != key],
            "partial": not complete,
            "locations": list(locations.values()),
            "evidenceValues": {"modules": len(cycle["members"]), "edges": len(cycle["edges"])},
            "reasons": ["Resolved import-time dependencies form a directed cycle"],
        }


def _context(
    item: Row, health: Row, policy: Row, fan_in: tuple[float, str] | None, churn: tuple[float, str] | None
) -> None:
    key, rule = item["id"], item["rule"]
    values = health["values"][key]
    reasons = item.setdefault("reasons", [])
    initial = len(reasons)
    if (
        churn
        and values.get("churn", 0) >= churn[0]
        and (rule == "duplication" or cutoff(values.get("cognitive", 0), "cognitive", policy) == "high")
    ):
        reasons.append(f"Frequent file modification ({values['churn']}, {churn[1]})")
    if (
        fan_in
        and values.get("fanIn", 0) >= fan_in[0]
        and values.get("coverage", 100) < 50
        and health["point"]["coverage"].get(key, {}).get("status") == "verified"
    ):
        reasons.append(
            f"High incoming dependence ({values['fanIn']}, {fan_in[1]}) and {values['coverage']:.1f}% verified coverage"
        )
    item["contextCount"] = len(reasons) - initial


def _rank(health: Row, policy: Row, graph: Graph, findings: list[Row]) -> None:
    tests = set(health["testIds"])
    subjects = [key for key, node in graph.nodes.items() if node["kind"] in CALLABLES and key not in tests]
    fan_in = _cohort(health, "fanIn", subjects)
    churn = _cohort(health, "churn", subjects)
    counts: Counter[str] = Counter()
    for item in findings:
        key, rule = item["id"], item["rule"]
        if policy["enabledRules"].get(rule) is False:
            continue
        reason = acceptance(policy, rule, graph.nodes[key], graph)
        if reason:
            item.update(accepted=True, acceptanceReason=reason)
        _context(item, health, policy, fan_in, churn)
        item["directProductionDependents"] = len(
            {
                edge["source"]
                for edge in graph.incoming.get(key, ())
                if edge["source"] != key and edge["source"] not in tests
            }
        )
        health["findings"].append(item)
        if item["priority"] != "candidate" and not item.get("accepted") and not item.get("partial"):
            counts[key] += 1
    health["findings"].sort(key=finding_order)
    status = "complete" if graph_complete(graph.point) else "partial"
    for key, node in reversed(graph.nodes.items()):
        record(health, key, "findings", counts[key], status, provenance="Unsuppressed measured findings")
        if node["parentId"] is not None:
            counts[node["parentId"]] += counts[key]


def _complexity_gap(health: Row, graph: Graph) -> str | None:
    summary = health["summaries"][graph.point["snapshot"]["rootId"]]
    if summary["measured"] >= summary["eligible"]:
        return None
    unscored = [
        n
        for n in graph.nodes.values()
        if n["kind"] in CALLABLES and health["observations"][n["id"]]["cognitive"]["status"] == "unknown"
    ]
    examples = []
    for node in unscored[:5]:
        source = node.get("source")
        location = f"{source['path']}:{source['startLine']} " if source else ""
        examples.append(location + node["qualifiedName"])
    if len(unscored) > len(examples):
        examples.append(f"and {len(unscored) - len(examples)} more")
    return (
        f"Cognitive complexity available for {summary['measured']} of {summary['eligible']} eligible callables. "
        + "Unscored · "
        + ", ".join(examples)
    )


def evaluate(point: Row, policy: Row = DEFAULTS, graph: Graph | None = None) -> Row:
    graph = graph or Graph(point)
    snapshot = point["snapshot"]
    gaps = _issues(snapshot)
    layers = policy_layers(graph, policy, gaps)
    test_ids = [
        key
        for key, node in graph.nodes.items()
        if "source" in node and matches(node["source"]["path"], policy["testPatterns"])
    ]
    health: Row = {
        "point": point,
        "values": {},
        "observations": {},
        "summaries": {},
        "findings": [],
        "gaps": gaps,
        "layers": layers,
        "policyKey": json.dumps(policy, sort_keys=True, separators=(",", ":"), ensure_ascii=False),
        "thresholds": policy["thresholds"],
        "cycles": graph.cycles(),
        "testIds": test_ids,
    }
    measure(health, policy, graph)
    # Candidate analysis supplies cohesion and duplicated line measurements for the other rules.
    reviews = list(candidates(health, policy, graph))
    _rank(
        health,
        policy,
        graph,
        [
            *threshold_findings(health, policy),
            *_cycles(health, graph),
            *dependency_findings(graph, policy, layers, gaps),
            *reviews,
        ],
    )
    if gap := _complexity_gap(health, graph):
        gaps.append(gap)
    if "coverage" in policy["thresholds"] and policy["enabledRules"].get("coverage", True):
        missing = sum(
            point["coverage"].get(key, {}).get("status") != "verified"
            for key, node in graph.nodes.items()
            if "source" in node and node["kind"] in ("module", "package")
        )
        if missing:
            gaps.append(
                f"Coverage threshold requires verified coverage. Missing or unverified files: {missing}."
            )
    health["gaps"] = sorted(set(gaps))
    return health
