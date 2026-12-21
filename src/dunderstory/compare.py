"""Compare measurements under a single policy, preserving unknowns and match evidence."""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import dataclass

from .graph import CALLABLES, Graph, Row, graph_complete
from .matching import match_points
from .measure import LOWER_IS_WORSE
from .policy import DEFAULTS, acceptance
from .quality import evaluate, finding_order

GRAPH_METRICS = {"fanIn", "fanOut", "cycles", "inheritance", "duplication", "public", "findings"}
AGGREGATES = {"cognitive", "total", "lines", "public", "findings", "coverage"}
GROUPS = ("regressions", "improvements", "candidates", "existing", "unknown", "accepted", "addedFindings")


@dataclass(frozen=True)
class Compatibility:
    grammar: bool
    metrics: bool
    population: bool
    graph: bool

    def deltas(self, base: Row, head: Row, before: str, node: Row) -> Row:
        if not self.grammar or not self.metrics:
            return {}
        after = node["id"]
        prior = base["values"].get(before, {})
        old = base.get("observations", {}).get(before, {})
        current = head.get("observations", {}).get(after, {})
        result = {}
        for metric, value in head["values"].get(after, {}).items():
            if metric not in prior or (metric in GRAPH_METRICS and not self.graph):
                continue
            if metric in AGGREGATES and not self.population and node["kind"] not in CALLABLES:
                continue
            a, b = old.get(metric, {}), current.get(metric, {})
            if any(item.get("status", "complete") != "complete" for item in (a, b)):
                continue
            if metric == "coverage" and any(item.get("provenance") != "verified" for item in (a, b)):
                continue
            if metric == "churn" and a.get("denominator") != b.get("denominator"):
                continue
            result[metric] = value - prior[metric]
        return result


def _transition(item: Row, transition: str, explanation: str = "") -> Row:
    evidence = f"{explanation}. {item['evidence']}" if explanation else item["evidence"]
    return {**item, "transition": transition, "evidence": evidence}


def _changed_suppressions(graph: Graph, other: Graph, identities: dict[str, str]) -> set[str]:
    """A changed suppression must not look like a complexity or findings improvement."""
    affected: set[str] = set()
    for key, node in graph.nodes.items():
        if not node.get("complexitySuppression"):
            continue
        if key in identities and other.nodes[identities[key]].get("complexitySuppression"):
            continue
        while key is not None and key not in affected:
            affected.add(key)
            key = graph.nodes[key]["parentId"]
    return affected


def _edges(old: Graph, current: Graph, mapping: dict[str, str]) -> Row:
    prior = {
        (
            mapping.get(e["source"], "before:" + e["source"]),
            mapping.get(e["target"], "before:" + e["target"]),
            e["kind"],
        ): e
        for e in old.edges
    }
    now = {(e["source"], e["target"], e["kind"]): e for e in current.edges}
    return {
        "added": [edge for key, edge in now.items() if key not in prior],
        "removed": [edge for key, edge in prior.items() if key not in now],
    }


def _classify_cycle(changes: Row, finding: Row, extra: int, size: int, compatible: bool) -> None:
    if not compatible:
        changes["unknown"].append(_transition(finding, "unknown", "Full import graph comparison unavailable"))
    elif extra == size:
        changes["regressions"].append(_transition(finding, "new", "New cyclic import component"))
    elif extra:
        message = f"{extra} new internal {'edge' if extra == 1 else 'edges'} in a cyclic component"
        changes["regressions"].append(_transition(finding, "worsened", message))
    else:
        changes["existing"].append(_transition(finding, "unchanged"))


def _cycle_findings(health: Row) -> dict[str, Row]:
    return {f["id"]: f for f in health["findings"] if f["rule"] == "cycle"}


def _cycles(
    base: Row, head: Row, current: Graph, mapping: dict[str, str], changes: Row, compatible: bool
) -> None:
    old = base.get("cycles", [])
    prior_edges = {
        (mapping[e["source"]], mapping[e["target"]]): i
        for i, cycle in enumerate(old)
        for e in cycle["edges"]
        if e["source"] in mapping and e["target"] in mapping
    }
    observed: set[int] = set()
    prior, new = _cycle_findings(base), _cycle_findings(head)
    for cycle in head.get("cycles", []):
        finding = new.get(cycle["edges"][0]["source"])
        if not finding:
            continue
        predecessors = [prior_edges.get((e["source"], e["target"])) for e in cycle["edges"]]
        extra = predecessors.count(None)
        observed.update(i for i in predecessors if i is not None)
        if finding.get("accepted"):
            continue
        _classify_cycle(changes, finding, extra, len(predecessors), compatible)
    for i, cycle in enumerate(old):
        finding = prior.get(cycle["edges"][0]["source"])
        if not finding or finding.get("accepted") or i in observed:
            continue
        if not compatible:
            changes["unknown"].append(
                _transition(finding, "unknown", "Cannot establish whether the previous cycle disappeared")
            )
        elif all(key in mapping for key in cycle["members"]):
            key = mapping[finding["id"]]
            mapped = {**finding, "id": key, "source": current.nodes[key].get("source")}
            mapped.pop("locations", None)
            changes["improvements"].append(
                _transition(mapped, "resolved", "Previous internal import cycle is absent")
            )


def _shape(point: Row, key: str) -> object:
    fact = point["facts"].get(key, {})
    return fact.get("parametersShape", fact.get("signatureHash"))


def _signature(base: Row, before: str, current: Graph, attrs: Row) -> Iterator[Row]:
    after = attrs["id"]
    a, b = _shape(base["point"], before), _shape(current.point, after)
    if a is not None and b is not None and a != b:
        calls = sorted({e["source"] for e in current.incoming.get(after, ()) if e["kind"] == "call"})
        yield {
            **attrs,
            "rule": "signature",
            "title": "Public parameter shape changed",
            "evidence": f"{len(calls)} known caller definitions. Inspect defaults, arguments and external callers.",
            "evidenceValues": {"knownCallers": len(calls)},
            "related": calls,
        }


def _surface(current: Graph, changes: Row, attrs: Row, delta: Row) -> Iterator[Row]:
    after = attrs["id"]
    added = [
        child["id"]
        for child in current.children.get(after, ())
        if child["public"] and child["id"] not in changes["before"] and not current.incoming.get(child["id"])
    ]
    if added:
        yield {
            **attrs,
            "rule": "surface",
            "title": "Growing public surface",
            "evidence": f"Public definitions grew by {delta['public']}. {len(added)} new public members have no resolved internal references. Check intended external use.",
            "related": added,
            "evidenceValues": {"publicGrowth": delta["public"], "unused": len(added)},
        }


def _candidates(
    base: Row,
    head: Row,
    changes: Row,
    policy: Row,
    compatible: Compatibility,
    current: Graph,
    mapping: dict[str, str],
) -> Iterator[Row]:
    if not compatible.grammar or not compatible.metrics:
        return
    enabled = policy["enabledRules"]
    for before, after in mapping.items():
        node = current.nodes[after]
        previous, target = base["values"].get(before, {}), head["values"].get(after, {})
        delta = changes["deltas"].get(after, {})
        attrs: Row = {"id": after, "transition": "new", "priority": "candidate"}
        if "source" in node:
            attrs["source"] = node["source"]
        if enabled.get("signature", True) and node["public"] and node["kind"] in CALLABLES:
            yield from _signature(base, before, current, attrs)
        if (
            compatible.graph
            and enabled.get("surface", True)
            and node["kind"] == "module"
            and delta.get("public", 0) > 0
        ):
            yield from _surface(current, changes, attrs, delta)
        old_count = base.get("summaries", {}).get(before, {}).get("measured", 0)
        new_count = head.get("summaries", {}).get(after, {}).get("measured", 0)
        if (
            enabled.get("fragmentation", True)
            and node["kind"] not in CALLABLES
            and delta.get("cognitive", 0) < 0
            and delta.get("total", 0) > 0
            and new_count > old_count
        ):
            yield {
                **attrs,
                "rule": "fragmentation",
                "title": "Lower peak with higher total complexity",
                "evidence": f"Peak {previous['cognitive']} → {target['cognitive']}, summed scores {previous['total']} → {target['total']}, measured callables {old_count} → {new_count}. Inspect the new helpers and forwarding paths.",
                "metric": "total",
                "evidenceValues": {
                    "oldPeak": previous["cognitive"],
                    "newPeak": target["cognitive"],
                    "oldTotal": previous["total"],
                    "newTotal": target["total"],
                    "oldCount": old_count,
                    "newCount": new_count,
                },
            }


def _key(item: Row, mapping: dict[str, str] | None = None) -> tuple:
    def mapped(key: str) -> str:
        return key if mapping is None else mapping.get(key, "before:" + key)

    return (
        item["rule"],
        mapped(item["id"]),
        item.get("key", ""),
        tuple(sorted(map(mapped, item.get("related", [])))),
    )


def _ambiguous_layers(item: Row, other: Row, identities: dict[str, str]) -> bool:
    return item["rule"] == "dependency" and any(
        other["layers"].get(identities.get(key)) == "(ambiguous)"
        for key in (item["id"], *item.get("related", []))
    )


class FindingComparison:
    def __init__(self, base: Row, head: Row, changes: Row, mapping: dict[str, str], graph: bool):
        self.base, self.head = base, head
        self.changes, self.graph = changes, graph
        self.mapping = mapping
        self.reverse = {a: b for b, a in mapping.items()}
        self.uncertain_before = {key for group in changes["ambiguities"] for key in group["before"]}
        self.uncertain_after = {key for group in changes["ambiguities"] for key in group["after"]}
        self.suppressed: set[tuple[str, str]] = set()

    def measurements(self, old: Graph, current: Graph, compatible: Compatibility) -> None:
        old_suppressions = _changed_suppressions(old, current, self.mapping)
        new_suppressions = _changed_suppressions(current, old, self.reverse)
        for before, after in self.mapping.items():
            self.changes["before"][after] = self.base["values"].get(before, {})
            delta = compatible.deltas(self.base, self.head, before, current.nodes[after])
            if before in old_suppressions or after in new_suppressions:
                for metric in ("cognitive", "total", "findings"):
                    delta.pop(metric, None)
            if delta:
                self.changes["deltas"][after] = delta

    def prior(self) -> dict[tuple, Row]:
        prior = {}
        for item in self.base["findings"]:
            if item["rule"] == "cycle" or item["priority"] == "candidate":
                continue
            if item["id"] in self.mapping:
                prior[_key(item, self.mapping)] = item
            elif item["id"] in self.uncertain_before and not item.get("accepted"):
                self.changes["unknown"].append(
                    _transition(item, "unknown", "Baseline subject has no unambiguous current match")
                )
        return prior

    def can_compare(self, item: Row, before: str) -> bool:
        if item.get("partial") or _ambiguous_layers(item, self.base, self.reverse):
            return False
        metric = item.get("metric")
        if not metric:
            return self.graph and self.uncertain_after.isdisjoint(item.get("related", ()))
        if metric == "cognitive" and self.base["observations"][before][metric]["status"] == "suppressed":
            # An unsuppressed violation is newly visible to the gate.
            return True
        return metric in self.changes["deltas"].get(item["id"], {})

    def compare_item(self, item: Row, previous: Row | None) -> None:
        key = item["id"]
        before = self.reverse.get(key)
        if before is None:
            if key in self.uncertain_after or item.get("partial"):
                self.changes["unknown"].append(
                    _transition(item, "unknown", "Target subject has no unambiguous baseline match")
                )
            else:
                self.changes["addedFindings"].append(_transition(item, "new", "Finding on an added subject"))
            return
        if previous and previous.get("accepted"):
            self.changes["unknown"].append(_transition(item, "unknown", "Previous finding was accepted"))
            return
        if not self.can_compare(item, before):
            self.changes["unknown"].append(_transition(item, "unknown", "Comparable evidence unavailable"))
            return
        metric = item.get("metric")
        delta = self.changes["deltas"].get(key, {}).get(metric, 0)
        worse = delta < 0 if metric in LOWER_IS_WORSE else delta > 0
        explanation = ""
        if delta:
            explanation = (
                f"{self.base['values'][before][metric]:g} → {self.head['values'][key][metric]:g} ({delta:+g})"
            )
        if not previous or worse:
            self.changes["regressions"].append(
                _transition(item, "worsened" if previous else "new", explanation)
            )
        elif delta:
            self.changes["improvements"].append(_transition(item, "improved", explanation))
        else:
            self.changes["existing"].append(_transition(item, "unchanged"))

    def untracked(self, item: Row, current: Graph) -> bool:
        key = self.mapping[item["id"]]
        if item.get("metric") == "cognitive" and current.nodes[key].get("complexitySuppression"):
            return True
        return item.get("accepted", False) or any(
            k not in self.mapping and k not in self.uncertain_before for k in item.get("related", [])
        )

    def absent(self, item: Row, current: Graph) -> None:
        if self.untracked(item, current):
            return
        related = item.get("related", [])
        before, metric = item["id"], item.get("metric")
        key = self.mapping[before]
        mapped = {**item, "id": key, "source": current.nodes[key].get("source")}
        comparable = (
            metric in self.changes["deltas"].get(key, {})
            if metric
            else self.graph and all(k in self.mapping for k in related)
        )
        if (
            not comparable
            or _ambiguous_layers(item, self.head, self.mapping)
            or (key, item["rule"]) in self.suppressed
            or item.get("partial")
        ):
            self.changes["unknown"].append(
                _transition(mapped, "unknown", "Cannot establish that the old violation was resolved")
            )
        else:
            explanation = (
                f"{self.base['values'][before][metric]:g} → {self.head['values'][key][metric]:g}"
                if metric
                else "Previous relationship no longer violates the current rule"
            )
            self.changes["improvements"].append(_transition(mapped, "resolved", explanation))

    def classify(self, current: Graph) -> None:
        prior = self.prior()
        for item in self.head["findings"]:
            if item.get("accepted"):
                self.changes["accepted"].append(item)
                self.suppressed.add((item["id"], item["rule"]))
            elif item["priority"] == "candidate":
                self.changes["candidates"].append(item)
            elif item["rule"] != "cycle":
                self.compare_item(item, prior.pop(_key(item), None))
        for item in prior.values():
            self.absent(item, current)


def _compatibility(old: Graph, current: Graph, gaps: list[str]) -> Compatibility:
    def same(key: str) -> bool:
        return old.point.get(key) == current.point.get(key)

    grammar, metrics, population = (
        same("grammar") and same("analyzer"),
        same("metricVersion"),
        same("population"),
    )
    full_graph = (
        grammar
        and same("resolution")
        and population
        and graph_complete(old.point)
        and graph_complete(current.point)
    )
    if not grammar:
        gaps.append(
            "Analyzer or Python grammar changed. Syntax-based matching and measure deltas are unavailable."
        )
    if not metrics:
        gaps.append("Metric definitions changed. Measure deltas are unavailable.")
    if not population:
        gaps.append("Eligible population changed. Unmatched subjects and graph changes are uncertain.")
    if not same("resolution"):
        gaps.append("Relationship resolution version changed.")
    if not full_graph:
        gaps.append("Complete graph evidence is required to establish graph changes.")
    return Compatibility(grammar, metrics, population, full_graph)


def compare(base: Row, head: Row, policy: Row = DEFAULTS) -> Row:
    active = json.dumps(policy, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    old, current = Graph(base["point"]), Graph(head["point"])
    gaps = []
    if any(h.get("policyKey", active) != active for h in (base, head)):
        base, head = evaluate(old.point, policy, old), evaluate(current.point, policy, current)
        gaps.append("Both points were evaluated using the current policy.")

    compatible = _compatibility(old, current, gaps)
    full_graph = compatible.graph
    matches, ambiguities, mapping = match_points(old, current, compatible.grammar, compatible.population)
    snapshot = old.point["snapshot"]
    changes: Row = {
        **{key: [] for key in GROUPS},
        "matches": matches,
        "ambiguities": ambiguities,
        "before": {},
        "deltas": {},
        "baseId": old.point["id"],
        "headId": current.point["id"],
        "baseSummary": {
            "date": old.point["date"],
            "filesSeen": snapshot["filesSeen"],
            "filesParsed": snapshot["filesParsed"],
        },
    }
    if ambiguities:
        gaps.append(f"{len(ambiguities)} unresolved matching groups.")
    gaps.extend(f"Baseline · {gap}" for gap in base["gaps"])
    gaps.extend(f"Target · {gap}" for gap in head["gaps"])
    changes["gaps"] = sorted(set(gaps))
    if full_graph and not ambiguities:
        changes["edgeChanges"] = _edges(old, current, mapping)
    comparison = FindingComparison(base, head, changes, mapping, full_graph)
    comparison.measurements(old, current, compatible)
    comparison.classify(current)
    _cycles(base, head, current, mapping, changes, full_graph and not ambiguities)
    for item in _candidates(base, head, changes, policy, compatible, current, mapping):
        if reason := acceptance(policy, item["rule"], current.nodes[item["id"]], current):
            changes["accepted"].append({**item, "accepted": True, "acceptanceReason": reason})
        else:
            changes["candidates"].append(item)
    for group in GROUPS:
        changes[group].sort(key=finding_order)
    return changes
