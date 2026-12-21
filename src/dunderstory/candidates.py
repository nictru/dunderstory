"""Heuristics for human review, kept separate from threshold violations."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator
from itertools import chain, combinations, islice

from .duplicates import PAIR_LIMIT, Duplicates
from .graph import CALLABLES, Graph, Row, graph_complete
from .measure import record


def candidate(node: Row, rule: str, title: str, evidence: str, **extra: object) -> Row:
    return {
        "rule": rule,
        "id": node["id"],
        "title": title,
        "evidence": evidence,
        "priority": "candidate",
        "source": node["source"],
        **extra,
    }


def _cohesion(health: Row, graph: Graph, node: Row, coupling: int) -> Iterator[Row]:
    key = node["id"]
    owners: dict[str, list[int]] = defaultdict(list)
    analyzed = 0
    unknown = False
    for method in graph.children.get(key, ()):
        if method["kind"] != "method" or method["name"] in ("__init__", "__new__"):
            continue
        fact = graph.point["facts"].get(method["id"], {})
        if fact.get("instance") is False:
            continue
        if "fields" not in fact or (fact.get("decorated") and not fact.get("instance")):
            unknown = True
            continue
        for field in dict.fromkeys(fact["fields"]):
            owners[field].append(analyzed)
        analyzed += 1
    if analyzed < 2:
        record(
            health,
            key,
            "cohesion",
            None,
            "unknown" if unknown else "notApplicable",
            reason="At least two analyzable instance methods required",
        )
        return
    total = analyzed * (analyzed - 1) // 2
    pairs = chain.from_iterable(combinations(indices, 2) for indices in owners.values())
    overlap = len(set(islice(pairs, PAIR_LIMIT)))
    limited = next(pairs, None) is not None
    detail: Row = {
        "numerator": overlap,
        "denominator": total,
        "provenance": "Observed instance field overlap",
    }
    if unknown or limited:
        reason = (
            "Instance receiver could not be established for every method"
            if unknown
            else "Field pair comparison limit reached"
        )
        record(health, key, "cohesion", None, "unknown", reason=reason, **detail)
        return
    value = 100 * overlap / total
    record(health, key, "cohesion", value, **detail)
    if value < 25 and analyzed >= 3:
        yield candidate(
            node,
            "cohesion",
            "Methods share few instance fields",
            f"{overlap} of {total} method pairs share a field. Consider whether unrelated responsibilities belong together.",
            key="instance-field-overlap",
            evidenceValues={
                "methods": analyzed,
                "fields": len(owners),
                "overlappingPairs": overlap,
                "totalPairs": total,
                "coupling": coupling,
            },
        )


def _forwarders(graph: Graph) -> dict[str, str]:
    forwarders = {}
    for key, node in graph.nodes.items():
        if node["kind"] not in CALLABLES or not graph.point["facts"].get(key, {}).get("forwards"):
            continue
        targets = {edge["target"] for edge in graph.outgoing.get(key, ()) if edge["kind"] == "call"}
        if len(targets) == 1:
            forwarders[key] = targets.pop()
    return forwarders


def _references(
    node: Row, graph: Graph, fact: Row, tests: set[str], complete: bool, forwarders: dict[str, str]
) -> Iterator[Row]:
    key = node["id"]
    if fact.get("forwards"):
        path = [key]
        while len(path) < 12 and (target := forwarders.get(path[-1])) and target not in path:
            path.append(target)
        yield candidate(
            node,
            "indirection",
            "Forwarding chain" if len(path) >= 4 else "Single returned call",
            "Inspect what each wrapper contributes, including decorators and call arguments.",
            related=path[1:],
            evidenceValues={"linkedCalls": len(path) - 1, "decorated": int(bool(fact.get("decorated")))},
        )
    incoming = graph.incoming.get(key, [])
    if (
        not node["public"]
        and not fact.get("decorated")
        and not node["name"].startswith("__")
        and key not in tests
        and complete
        and all(edge["source"] in tests for edge in incoming)
    ):
        yield candidate(
            node,
            "unused",
            "Only test references detected" if incoming else "No internal references detected",
            "Check overrides, registration, dynamic dispatch and external consumers.",
            evidenceValues={"observedReferences": len(incoming)},
        )


def _control_flow(node: Row, fact: Row, incoming: list[Row]) -> Iterator[Row]:
    guards, handlers, compat = (fact.get(name, 0) for name in ("guards", "broadHandlers", "compatibility"))
    if (guards >= 3 and fact["nesting"] >= 3) or handlers >= 2 or compat:
        yield candidate(
            node,
            "defensive",
            "Defensive control flow",
            f"{guards} guards, {handlers} broad handlers, {compat} compatibility branches. Inspect the error and validation paths.",
            evidenceValues={
                "guards": guards,
                "handlers": handlers,
                "compatibility": compat,
                "nesting": fact["nesting"],
            },
        )
    flags, optional, unused = (fact.get(name, 0) for name in ("flags", "optional", "unused"))
    if flags >= 2 or (optional and unused):
        yield candidate(
            node,
            "configuration",
            "Configuration-heavy signature",
            "Inspect which parameters affect behavior and which values callers supply.",
            evidenceValues={
                "flags": flags,
                "unused": unused,
                "optional": optional,
                "observedCalls": sum(edge["kind"] == "call" for edge in incoming),
            },
        )


def _reported_coverage(node: Row, graph: Graph, measures: Row) -> Iterator[Row]:
    key = node["id"]
    coverage, fan_in = measures.get("coverage"), measures.get("fanIn", 0)
    if (
        graph.point["coverage"].get(key, {}).get("status") == "unverified"
        and coverage is not None
        and coverage < 50
        and fan_in >= 3
    ):
        yield candidate(
            node,
            "reported-coverage",
            "Low reported coverage with observed dependents",
            f"{fan_in} observed dependents and {coverage:.1f}% unverified coverage. Verify the report corresponds to the saved sources.",
            partial=True,
            evidenceValues={"coverage": coverage, "fanIn": fan_in},
        )


def candidates(health: Row, policy: Row, graph: Graph) -> Iterator[Row]:
    tests = set(health["testIds"])
    complete = graph_complete(graph.point)
    forwarders = _forwarders(graph)
    for key, node in graph.nodes.items():
        fact, measures = graph.point["facts"].get(key), health["values"][key]
        coupling = measures.get("fanIn", 0) + measures.get("fanOut", 0)
        if node["kind"] == "class":
            yield from _cohesion(health, graph, node, coupling)
        if not fact or "source" not in node:
            continue
        if node["kind"] in ("module", "class"):
            members = health["summaries"][key]["eligible"]
            if (
                members >= 10
                and coupling >= 8
                and (fact["lines"] >= 300 or measures.get("cohesion", 100) < 25)
            ):
                yield candidate(
                    node,
                    "concentration",
                    "Concentrated responsibilities",
                    f"{members} callables, {fact['lines']} code lines and {coupling} incoming plus outgoing dependencies. Check for responsibilities that change independently.",
                    evidenceValues={"methods": members, "coupling": coupling, "lines": fact["lines"]},
                    partial=not complete,
                )
        if node["kind"] not in CALLABLES:
            continue
        yield from _references(node, graph, fact, tests, complete, forwarders)
        yield from _control_flow(node, fact, graph.incoming.get(key, []))
        yield from _reported_coverage(node, graph, measures)
    if policy["enabledRules"].get("duplication") is not False:
        yield from Duplicates(graph).search(health)
