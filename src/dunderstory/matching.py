"""Conservative one-to-one matching between two static analysis points."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Iterable
from typing import Any

from .graph import MODULES, Graph, Row

MISSING = {"input", "parse", "syntax", "encoding", "unreadable", "limit", "changed", "conflict", "sparse"}


class Inventory:
    def __init__(self, graph: Graph):
        self.graph = graph
        self.remaining = dict(graph.nodes)
        self.identity = {}
        self.fingerprint = {}
        self.files = {}
        self.names = {}
        self.paths = set()
        self.issues = {i.get("path") for i in graph.point["snapshot"]["issues"] if i["code"] in MISSING}
        lexical: dict[str, str] = {}
        for key, node in graph.nodes.items():
            kind, parent, source = node["kind"], node["parentId"], node.get("source")
            local = (
                ""
                if parent is None or (kind in MODULES and source)
                else f"{lexical.get(parent, '')}/{kind}:{node['name']}"
            )
            lexical[key] = local
            owner = graph.nodes.get(graph.modules.get(key, ""), {})
            path = (source or owner.get("source", {})).get("path")
            self.identity[key] = (path, kind, local)
            fingerprint = graph.point["facts"].get(key, {}).get("fingerprint")
            if fingerprint:
                self.fingerprint[key] = (kind, fingerprint)
            if kind in MODULES and source:
                self.paths.add(path)
                if digest := graph.point["digests"].get(path):
                    self.files[key] = (kind, digest)
            elif kind != "folder":
                self.names[key] = (kind, node["name"])

    def missing(self, path: str | None) -> bool:
        if None in self.issues or "." in self.issues:
            return True
        if path and path in self.graph.point["digests"] and path not in self.paths:
            return True
        while path:
            if path in self.issues:
                return True
            path = path.rpartition("/")[0]
        return False


def _group(keys: Iterable[str], values: dict) -> dict[Any, list[str]]:
    groups: dict[Any, list[str]] = defaultdict(list)
    for key in keys:
        if key in values:
            groups[values[key]].append(key)
    return groups


def _previous(node: Row) -> Row:
    return {"name": node["qualifiedName"], **({"source": node["source"]} if "source" in node else {})}


class Matcher:
    def __init__(self, old: Graph, current: Graph, grammar: bool):
        self.before, self.after = Inventory(old), Inventory(current)
        self.grammar = grammar
        self.matches: list[Row] = []
        self.ambiguities: list[Row] = []
        self.mapping: dict[str, str] = {}

    def join(
        self,
        left: dict,
        right: dict,
        method: str,
        reason: str,
        admit: Callable[[str, str], bool] | None = None,
    ) -> None:
        for value, sources in left.items():
            targets = right.get(value, [])
            if len(sources) != 1 or len(targets) != 1:
                continue
            b, a = sources[0], targets[0]
            if admit and not admit(b, a):
                continue
            prior, target = self.before.remaining.pop(b), self.after.remaining.pop(a)
            self.mapping[b] = a
            result: Row = {"before": b, "after": a, "method": method, "reason": reason}
            if self.grammar and b in self.before.fingerprint and a in self.after.fingerprint:
                result["edited"] = self.before.fingerprint[b] != self.after.fingerprint[a]
            if method == "move" or prior.get("source") != target.get("source"):
                result["previous"] = _previous(prior)
            self.matches.append(result)

    def identities(self) -> None:
        before, after = self.before, self.after
        left = _group(before.remaining, before.identity)
        right = _group(after.remaining, after.identity)
        self.join(left, right, "identity", "Unique relative path, lexical owner, kind and name")
        if not self.grammar:
            return
        for identity, sources in left.items():
            targets = right.get(identity)
            if targets and (len(sources) != 1 or len(targets) != 1):
                self.join(
                    _group(sources, before.fingerprint),
                    _group(targets, after.fingerprint),
                    "identity",
                    "Repeated identity distinguished by exact syntax facts",
                )

    def moved_bodies(self) -> None:
        before, after = self.before, self.after
        old, current = before.graph, after.graph
        known_before = _group(old.nodes, before.fingerprint)
        known_after = _group(current.nodes, after.fingerprint)

        def substantial(b: str, a: str) -> bool:
            digest = before.fingerprint[b]
            return (
                old.nodes[b]["kind"] not in MODULES
                and len(known_before[digest]) == len(known_after[digest]) == 1
                and min(
                    old.point["facts"][b].get("statements", 0), current.point["facts"][a].get("statements", 0)
                )
                >= 3
            )

        self.join(
            _group(before.remaining, before.fingerprint),
            _group(after.remaining, after.fingerprint),
            "move",
            "Unique substantial exact syntax fingerprint",
            substantial,
        )

    def moves(self) -> None:
        before, after = self.before, self.after
        self.join(
            _group(before.remaining, before.files),
            _group(after.remaining, after.files),
            "move",
            "Unique exact file digest",
        )
        if self.grammar:
            self.moved_bodies()

        def children(inventory: Inventory, key: str) -> dict:
            values = {
                node["id"]: (node["kind"], node["name"])
                for node in inventory.graph.children.get(key, ())
                if node["id"] in inventory.remaining
            }
            return _group(values, values)

        # New matches extend the same queue, so descendants can follow a confirmed owner.
        for match in self.matches:
            if match["method"] == "move":
                self.join(
                    children(before, match["before"]),
                    children(after, match["after"]),
                    "move",
                    "Unique child within a confirmed enclosing move",
                )

    def mark(self, sources: list[str], targets: list[str], reason: str) -> None:
        self.ambiguities.append({"before": sorted(sources), "after": sorted(targets), "reason": reason})
        for key in sources:
            self.matches.append(
                {
                    "before": key,
                    "method": "uncertain",
                    "reason": reason,
                    "previous": _previous(self.before.remaining.pop(key)),
                }
            )
        for key in targets:
            self.after.remaining.pop(key)
            self.matches.append({"after": key, "method": "uncertain", "reason": reason})

    def quarantine(self, left_keys: dict, right_keys: dict, reason: str) -> None:
        targets = _group(self.after.remaining, right_keys)
        for value, sources in _group(self.before.remaining, left_keys).items():
            if value in targets:
                self.mark(sources, targets[value], reason)

    def unmatched(self, population: bool) -> None:
        before, after = self.before, self.after
        self.quarantine(
            before.identity, after.identity, "Repeated lexical identity has no unique supporting evidence"
        )
        self.quarantine(before.files, after.files, "File digest has multiple possible counterparts")
        if self.grammar:
            self.quarantine(
                before.fingerprint,
                after.fingerprint,
                "Exact syntax matches a small body or has multiple possible counterparts",
            )
        self.quarantine(
            before.names, after.names, "Same kind and name in a changed location with no exact move evidence"
        )
        for key, node in list(before.remaining.items()):
            if not population or after.missing(node.get("source", {}).get("path")):
                self.mark(
                    [key],
                    [],
                    "Eligible population changed" if not population else "Target source evidence unavailable",
                )
            else:
                self.matches.append(
                    {
                        "before": key,
                        "method": "removed",
                        "previous": _previous(node),
                        "reason": "No matching subject in the target population",
                    }
                )
        for key, node in list(after.remaining.items()):
            if not population or before.missing(node.get("source", {}).get("path")):
                self.mark(
                    [],
                    [key],
                    "Eligible population changed"
                    if not population
                    else "Baseline source evidence unavailable",
                )
            else:
                self.matches.append(
                    {
                        "after": key,
                        "method": "added",
                        "reason": "No matching subject in the baseline population",
                    }
                )


def match_points(
    old: Graph, current: Graph, grammar: bool, population: bool
) -> tuple[list[Row], list[Row], dict[str, str]]:
    matcher = Matcher(old, current, grammar)
    matcher.identities()
    matcher.moves()
    matcher.unmatched(population)
    return matcher.matches, matcher.ambiguities, matcher.mapping
