"""Resolved internal dependencies. All traversals are iterative, including cycle detection."""

from __future__ import annotations

import json
from collections import defaultdict, deque
from collections.abc import Iterable, Iterator
from functools import cached_property
from typing import Any

from .inventory import matches

Row = dict[str, Any]
CALLABLES = {"function", "method"}
MODULES = {"package", "module"}
PACKAGES = {"folder", "package"}
KINDS = ("import", "inherit", "call", "type", "use")


def legacy_subject(node: Row, nodes: dict[str, Row], query: str) -> bool:
    """Allow 0.4.0 exceptions and saved queries using the old physical tree prefix."""
    names = [node["name"]]
    parent = node["parentId"]
    while parent is not None:
        names.append(nodes[parent]["name"])
        parent = nodes[parent]["parentId"]
    names.reverse()
    if query == ".".join(names):
        return True
    if not query.startswith("[") or "source" not in node:
        return False
    path = node["source"]["path"]
    if node["kind"] == "package":
        path = path.rpartition("/")[0] or "."
    return query == json.dumps([path, node["kind"], names], ensure_ascii=False, separators=(",", ":"))


def inputs_complete(point: Row) -> bool:
    snapshot = point["snapshot"]
    return snapshot["filesSeen"] == snapshot["filesParsed"] and not any(
        issue["code"] == "input" for issue in snapshot["issues"]
    )


def graph_complete(point: Row) -> bool:
    snapshot = point["snapshot"]
    return (
        "relationships" in snapshot
        and inputs_complete(point)
        and not any(issue["code"] == "relationships" for issue in snapshot["issues"])
    )


def edge_order(edge: Row) -> tuple[str, str, str, int]:
    return edge["source"], edge["target"], edge["kind"], edge["line"]


def components(adjacency: dict[str, set[str]]) -> Iterator[list[str]]:
    """Kosaraju in two passes. Track DFS iterators instead of recursing on large graphs."""
    reverse: dict[str, set[str]] = defaultdict(set)
    for source, targets in adjacency.items():
        for target in targets:
            reverse[target].add(source)

    visited: set[str] = set()
    order: list[str] = []
    for start in adjacency:
        if start in visited:
            continue
        visited.add(start)
        stack = [(start, iter(adjacency[start]))]
        while stack:
            node, children = stack[-1]
            for child in children:
                if child not in visited:
                    visited.add(child)
                    stack.append((child, iter(adjacency.get(child, set()))))
                    break
            else:
                order.append(node)
                stack.pop()

    while order:
        start = order.pop()
        if start not in visited:
            continue
        visited.remove(start)
        group = [start]
        for node in group:
            for child in reverse.get(node, ()):
                if child in visited:
                    visited.remove(child)
                    group.append(child)
        yield sorted(group)


def anchor(node: Row, line: int) -> Row:
    source = node.get("source", {})
    if not source or not source["startLine"] <= line <= source["endLine"]:
        return source
    return {"path": source["path"], "startLine": line, "endLine": line}


class Graph:
    def __init__(self, point: Row):
        self.point = point
        self.nodes: dict[str, Row] = {n["id"]: n for n in point["snapshot"]["nodes"]}
        self.children: dict[str, list[Row]] = defaultdict(list)
        self.modules: dict[str, str] = {}
        self.classes: dict[str, str] = {}
        self.packages: dict[str, str] = {}
        self.incoming: dict[str, list[Row]] = defaultdict(list)
        self.outgoing: dict[str, list[Row]] = defaultdict(list)
        self.edges: list[Row] = []
        self.imports: dict[str, set[str]] = defaultdict(set)
        self.import_evidence: dict[tuple[str, str], int] = {}
        for key, node in self.nodes.items():
            parent = node["parentId"]
            if parent is not None:
                self.children[parent].append(node)
            for index, kinds in (
                (self.modules, MODULES),
                (self.classes, {"class"}),
                (self.packages, PACKAGES),
            ):
                if node["kind"] in kinds:
                    index[key] = key
                elif parent in index:
                    index[key] = index[parent]
        self._index_edges(point["snapshot"].get("relationships", []))

    def _index_edges(self, edges: list[Row]) -> None:
        previous = None
        for edge in sorted(edges, key=edge_order):
            identity = edge_order(edge)
            source, target, kind, line = identity
            if previous == identity or source not in self.nodes or target not in self.nodes:
                continue
            previous = identity
            self.edges.append(edge)
            self.incoming[target].append(edge)
            self.outgoing[source].append(edge)
            if (
                kind == "import"
                and "importContext" not in edge
                and source in self.modules
                and target in self.modules
            ):
                a, b = self.modules[source], self.modules[target]
                self.imports[a].add(b)
                self.import_evidence.setdefault((a, b), line)

    @cached_property
    def qualified_names(self) -> set[str]:
        return {n["qualifiedName"] for n in self.nodes.values() if n["kind"] != "folder"}

    def coupling(self) -> dict[str, dict[str, dict[str, set[str]]]]:
        totals: dict[str, dict[str, dict[str, set[str]]]] = defaultdict(
            lambda: defaultdict(lambda: defaultdict(set))
        )
        levels: tuple[tuple[dict[str, str], set[str]], ...] = (
            ({}, CALLABLES),
            (self.classes, {"class"}),
            (self.modules, {"module"}),
            (self.packages, PACKAGES),
        )
        for edge in self.edges:
            source, target, kind, _ = edge_order(edge)
            for index, kinds in levels:
                a, b = index.get(source, source), index.get(target, target)
                if a == b:
                    continue
                for key, neighbor, direction in ((a, b, "fanOut"), (b, a, "fanIn")):
                    if self.nodes[key]["kind"] in kinds:
                        row = totals[key][direction]
                        row[kind].add(neighbor)
                        row["all"].add(neighbor)
        return totals

    def _path(self, allowed: set[str], start: str, end: str) -> list[str]:
        parents = {start: start}
        queue = deque([start])
        while queue and end not in parents:
            current = queue.popleft()
            for target in sorted(self.imports.get(current, ())):
                if target in allowed and target not in parents:
                    parents[target] = current
                    queue.append(target)
        path = [end]
        while path[-1] != start:
            path.append(parents[path[-1]])
        return path[::-1]

    def cycles(self) -> list[Row]:
        result: list[Row] = []
        for members in components(self.imports):
            if len(members) == 1 and members[0] not in self.imports.get(members[0], ()):
                continue
            allowed = set(members)
            edges: list[Row] = [
                {"source": a, "target": b, "line": self.import_evidence[a, b]}
                for a in members
                for b in sorted(self.imports[a])
                if b in allowed
            ]
            first = edges[0]
            witness = [first["source"], *self._path(allowed, first["target"], first["source"])]
            result.append({"members": members, "edges": edges, "witness": witness})
        return sorted(result, key=lambda cycle: cycle["members"][0])

    def inheritances(self) -> dict[str, Row]:
        bases: dict[str, set[str]] = defaultdict(set)
        children: dict[str, set[str]] = defaultdict(set)
        classes = {key for key, node in self.nodes.items() if node["kind"] == "class"}
        for edge in self.edges:
            source, target, kind, _ = edge_order(edge)
            if kind == "inherit" and source in classes and target in classes:
                bases[source].add(target)
                children[target].add(source)
        remaining = {key: len(bases[key]) for key in classes}
        result: dict[str, Row] = {}
        for key in classes:
            count = self.point.get("baseCounts", {}).get(key, len(self.nodes[key]["bases"]))
            result[key] = {"depth": 0, "partial": count > remaining[key]}
        queue = [key for key, size in remaining.items() if not size]
        for key in queue:
            parent = result[key]
            for child in children.get(key, ()):
                row = result[child]
                row["depth"] = max(row["depth"], parent["depth"] + 1)
                row["partial"] |= parent["partial"]
                remaining[child] -= 1
                if not remaining[child]:
                    queue.append(child)
        for key, count in remaining.items():
            if count:
                result[key]["partial"] = True
        return result


def policy_layers(graph: Graph, policy: Row, gaps: list[str]) -> dict[str, str]:
    labels: dict[str, str] = {}
    paths: dict[str, str] = {}
    if not policy["layers"]:
        return labels
    for key, node in graph.nodes.items():
        path = node.get("source", {}).get("path")
        if not path:
            continue
        if path not in paths:
            names = [name for name, patterns in policy["layers"].items() if matches(path, patterns)]
            paths[path] = names[0] if names else "(unassigned)"
            if len(names) > 1:
                paths[path] = "(ambiguous)"
                gaps.append(f"Layer assignment overlaps for {path}.")
        labels[key] = paths[path]
    return labels


def dependency_findings(graph: Graph, policy: Row, layers: dict[str, str], gaps: list[str]) -> Iterator[Row]:
    allowed: dict[tuple[str, str], set[str]] = defaultdict(set)
    denied: dict[tuple[str, str], set[str]] = defaultdict(set)
    for rule in policy["dependencyRules"]:
        a, b = rule["from"], rule["to"]
        if a not in policy["layers"] or b not in policy["layers"] or set(rule["kinds"]).difference(KINDS):
            gaps.append("A dependency rule refers to an unknown layer or edge kind.")
            continue
        for kind in rule["kinds"] or KINDS:
            (allowed if rule["allow"] else denied)[a, kind].add(b)
    for (a, kind), destinations in allowed.items():
        for b in destinations.intersection(denied[a, kind]):
            gaps.append(f"Contradictory dependency rules for {a} → {b} ({kind}).")
    complete = graph_complete(graph.point)
    seen = set()
    for edge in graph.edges:
        source, target, kind, line = edge_order(edge)
        a, b = layers.get(source), layers.get(target)
        if not a or not b or "(ambiguous)" in (a, b):
            continue
        permitted = allowed[a, kind]
        if b in permitted or (not permitted and b not in denied[a, kind]):
            continue
        if (source, target, kind) in seen:
            continue
        seen.add((source, target, kind))
        yield {
            "rule": "dependency",
            "id": source,
            "key": kind,
            "title": "Dependency rule violation",
            "priority": "high",
            "source": anchor(graph.nodes[source], line),
            "related": [target],
            "partial": not complete,
            "evidence": f"{a} → {b} ({kind})",
            "reasons": ["Resolved dependency crosses a configured boundary"],
        }


def architecture(health: Row, graph: Graph | None = None) -> list[Row]:
    index = graph or Graph(health["point"])

    def label(key: str) -> str:
        if key in health["layers"]:
            return health["layers"][key]
        folder = index.nodes[key].get("source", {}).get("path", "").rpartition("/")[0]
        package = index.nodes.get(index.packages.get(key, ""), {})
        return folder or package.get("source", {}).get("path", "(root)")

    matrix: dict[tuple[str, str], list[str]] = defaultdict(list)
    for edge in index.edges:
        matrix[label(edge["source"]), label(edge["target"])].append(edge["source"])
    return [
        {"from": a, "to": b, "count": len(ids), "ids": sorted(set(ids))}
        for (a, b), ids in sorted(matrix.items())
    ]


def _targets(index: Graph, subject: str) -> set[str]:
    targets = {subject}
    if index.nodes[subject]["kind"] not in CALLABLES:
        queue = [subject]
        for key in queue:
            for child in index.children.get(key, ()):
                targets.add(child["id"])
                queue.append(child["id"])
    return targets


def _impact_path(source: str, subject: str, parents: dict[str, tuple[str, Row]]) -> Row:
    path, via = [source], []
    while path[-1] != subject:
        parent, relation = parents[path[-1]]
        path.append(parent)
        via.append(relation)
    return {"id": source, "path": path, "distance": len(via), "via": via}


def impact(
    health: Row,
    subject: str,
    kinds: Iterable[str] = (),
    depth: int = 2,
    include_tests: bool = True,
    offset: int = 0,
    limit: int | None = None,
) -> list[Row]:
    index = Graph(health["point"])
    if subject not in index.nodes or depth <= 0 or (limit is not None and limit <= 0):
        return []
    targets = _targets(index, subject)
    selected = set(kinds)
    if "all" in selected:
        selected.clear()
    ignored = targets if include_tests else targets.union(health.get("testIds", ()))
    pending = [(subject, 0)]
    parents: dict[str, tuple[str, Row]] = {}
    results: list[Row] = []
    for endpoint, distance in pending:
        if distance >= depth:
            break
        entries = (
            sorted((e for k in targets for e in index.incoming.get(k, ())), key=edge_order)
            if not distance
            else index.incoming.get(endpoint, [])
        )
        for edge in entries:
            source = edge["source"]
            if source in ignored or source in parents:
                continue
            if selected and edge["kind"] not in selected:
                continue
            parents[source] = endpoint, edge
            pending.append((source, distance + 1))
            if len(parents) <= offset:
                continue
            results.append(_impact_path(source, subject, parents))
            if limit is not None and len(results) >= limit:
                return results
    return results
