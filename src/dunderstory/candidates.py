"""Heuristics for human review, kept separate from threshold violations."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator

from .duplicates import Duplicates
from .graph import CALLABLES, Graph, Row, components, graph_complete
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


def _instance_fields(graph: Graph, key: str) -> tuple[dict[str, list[str]], bool]:
    fields = {}
    unknown = False
    for method in graph.children.get(key, ()):
        if method["kind"] != "method" or method["name"] in ("__init__", "__new__"):
            continue
        method_id = method["id"]
        fact = graph.point["facts"].get(method_id, {})
        if fact.get("instance") is False:
            continue
        if "fields" not in fact or (fact.get("decorated") and not fact.get("instance")):
            unknown = True
            continue
        fields[method_id] = fact["fields"]
    return fields, unknown


def _method_groups(graph: Graph, fields: dict[str, list[str]]) -> tuple[list[int], int]:
    owners: dict[str, str] = {}
    neighbors: dict[str, set[str]] = {key: set() for key in fields}
    for method, names in fields.items():
        for field in names:
            # A star connects every reader/writer without building all pairs.
            first = owners.setdefault(field, method)
            if first != method:
                neighbors[method].add(first)
                neighbors[first].add(method)
    for source in neighbors:
        for edge in graph.outgoing.get(source, ()):
            target = edge["target"]
            if edge["kind"] == "call" and target in neighbors:
                neighbors[source].add(target)
                neighbors[target].add(source)

    return [len(group) for group in components(neighbors)], len(owners)


def _cohesion(health: Row, graph: Graph, node: Row, coupling: int) -> Iterator[Row]:
    key = node["id"]
    fields, unknown = _instance_fields(graph, key)
    analyzed = len(fields)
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
    snapshot = graph.point["snapshot"]
    missing_calls = "relationships" not in snapshot or any(
        issue["code"] == "relationships" for issue in snapshot["issues"]
    )
    if unknown or missing_calls:
        reason = (
            "Instance receiver could not be established for every method"
            if unknown
            else "Method call evidence unavailable"
        )
        record(health, key, "cohesion", None, "unknown", reason=reason)
        return
    sizes, field_count = _method_groups(graph, fields)
    connected = sum(size * (size - 1) // 2 for size in sizes)
    total = analyzed * (analyzed - 1) // 2
    value = 100 * connected / total
    record(
        health,
        key,
        "cohesion",
        value,
        numerator=connected,
        denominator=total,
        provenance="Method connectivity through fields and calls",
    )
    if value < 25 and analyzed >= 3:
        yield candidate(
            node,
            "cohesion",
            "Disconnected instance methods",
            f"{connected} of {total} method pairs connect through shared fields or calls. "
            f"Inspect the {len(sizes)} separate groups for unrelated responsibilities.",
            key="method-connectivity",
            evidenceValues={
                "methods": analyzed,
                "fields": field_count,
                "components": len(sizes),
                "connectedPairs": connected,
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


def _overrides_hook(graph: Graph, method: Row, owners: set[str]) -> bool:
    """Consider possible override dispatch without inventing concrete calls."""
    if not owners or method["kind"] != "method":
        return False
    pending = [method["parentId"]]
    seen = set(pending)
    for key in pending:
        for edge in graph.outgoing.get(key, ()):
            if edge["kind"] != "inherit" or edge["target"] in seen:
                continue
            if edge["target"] in owners:
                return True
            seen.add(edge["target"])
            pending.append(edge["target"])
    return False


def _unused_eligible(node: Row, fact: Row | None) -> bool:
    return bool(
        fact
        and node["kind"] in CALLABLES
        and "source" in node
        and not node["public"]
        and not fact.get("decorated")
        and not node["name"].startswith("__")
    )


def _referenced_hooks(graph: Graph, referenced: set[str]) -> dict[str, set[str]]:
    hooks: dict[str, set[str]] = defaultdict(set)
    for key in referenced:
        target = graph.nodes[key]
        if target["kind"] == "method":
            hooks[target["name"]].add(target["parentId"])
    return hooks


def _unused_helpers(graph: Graph, tests: set[str]) -> Iterator[Row]:
    referenced = {e["target"] for e in graph.edges if e["source"] not in tests}
    hooks = _referenced_hooks(graph, referenced)
    for key, node in graph.nodes.items():
        if key in referenced or key in tests:
            continue
        if not _unused_eligible(node, graph.point["facts"].get(key)):
            continue
        if _overrides_hook(graph, node, hooks[node["name"]]):
            continue
        incoming = graph.incoming.get(key, [])
        yield candidate(
            node,
            "unused",
            "Only test references detected" if incoming else "No internal references detected",
            "Check overrides, registration, dynamic dispatch and external consumers.",
            evidenceValues={"observedReferences": len(incoming)},
        )


def _forwarding(node: Row, fact: Row, forwarders: dict[str, str]) -> Iterator[Row]:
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


def _stale_ignores(graph: Graph, policy: Row) -> Iterator[Row]:
    limit = policy["thresholds"]["cognitive"][0]
    for node in graph.nodes.values():
        suppression = node.get("complexitySuppression")
        if suppression and suppression["scoreWithoutIgnore"] <= limit:
            score = suppression["scoreWithoutIgnore"]
            yield candidate(
                node,
                "stale-ignore",
                "Review Complexipy ignore directive",
                f"Without this directive the score would be {score}, within the current limit of {limit}.",
                evidenceValues={"scoreWithoutIgnore": score, "warning": limit},
            )


def _concentration(health: Row, node: Row, fact: Row, coupling: int, complete: bool) -> Iterator[Row]:
    key = node["id"]
    measures = health["values"][key]
    summary = health["summaries"][key]
    members = summary["eligible"] + summary["suppressed"]
    if members >= 10 and coupling >= 8 and (fact["lines"] >= 300 or measures.get("cohesion", 100) < 25):
        yield candidate(
            node,
            "concentration",
            "Concentrated responsibilities",
            f"{members} callables, {fact['lines']} code lines and {coupling} incoming plus outgoing dependencies. Check for responsibilities that change independently.",
            evidenceValues={"methods": members, "coupling": coupling, "lines": fact["lines"]},
            partial=not complete,
        )


def candidates(health: Row, policy: Row, graph: Graph) -> Iterator[Row]:
    tests = set(health["testIds"])
    complete = graph_complete(graph.point)
    forwarders = _forwarders(graph)
    if complete:
        yield from _unused_helpers(graph, tests)
    if policy["enabledRules"].get("stale-ignore"):
        yield from _stale_ignores(graph, policy)
    for key, node in graph.nodes.items():
        fact, measures = graph.point["facts"].get(key), health["values"][key]
        coupling = measures.get("fanIn", 0) + measures.get("fanOut", 0)
        if node["kind"] == "class":
            yield from _cohesion(health, graph, node, coupling)
        if not fact or "source" not in node:
            continue
        if node["kind"] in ("module", "class"):
            yield from _concentration(health, node, fact, coupling, complete)
        if node["kind"] not in CALLABLES:
            continue
        yield from _forwarding(node, fact, forwarders)
        yield from _control_flow(node, fact, graph.incoming.get(key, []))
        yield from _reported_coverage(node, graph, measures)
    if policy["enabledRules"].get("duplication") is not False:
        yield from Duplicates(graph).search(health)
