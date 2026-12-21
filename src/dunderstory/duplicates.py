"""Bounded search for matching bodies, windows and similar statement sequences."""

from __future__ import annotations

from bisect import bisect_right
from collections import Counter, defaultdict

from .graph import CALLABLES, MODULES, Graph, Row, graph_complete
from .measure import record

PAIR_LIMIT = 250_000
BUCKET_LIMIT = 24
SHINGLE_LIMIT = 512
WINDOW_LIMIT = 50_000
Occurrence = tuple[str, Row]
LABELS = {
    "similar": "Similar statement sequences",
    "block": "Matching statement windows",
    "exact": "Exact body matches",
    "normalized": "Structurally matching bodies",
}


class Intervals:
    """Count the union of matching lines in a file, including overlapping windows once."""

    def __init__(self, spans: list[tuple[int, int]]):
        self.starts: list[int] = []
        self.ends: list[int] = []
        self.before: list[int] = []
        self.total = 0
        for start, end in sorted(spans):
            if self.ends and start <= self.ends[-1] + 1:
                self.total += max(0, end - self.ends[-1])
                self.ends[-1] = max(end, self.ends[-1])
            else:
                self.starts.append(start)
                self.ends.append(end)
                self.before.append(self.total)
                self.total += end - start + 1

    def through(self, line: int) -> int:
        i = bisect_right(self.starts, line) - 1
        if i < 0:
            return 0
        return self.before[i] + min(line, self.ends[i]) - self.starts[i] + 1


class Duplicates:
    def __init__(self, graph: Graph):
        self.graph = graph
        self.facts = graph.point["facts"]
        self.partial = not graph_complete(graph.point)
        self.findings: list[Row] = []
        self.buckets: dict[str, list[Occurrence]] = defaultdict(list)
        self.index: dict[str, list[str]] = defaultdict(list)
        self.shingles: dict[str, set[str]] = {}
        self.spans: dict[str, list[tuple[int, int]]] = defaultdict(list)
        self.omitted = self.checks = self.windows = 0

    def _add(self, digest: str, key: str, source: Row) -> None:
        group = self.buckets[digest]
        if len(group) >= BUCKET_LIMIT:
            self.omitted += 1
        elif all(source != span for _, span in group):
            group.append((key, source))

    def _describe(
        self, group: list[Occurrence], kind: str, tag: str, similarity: float | None = None
    ) -> None:
        group.sort(key=lambda item: (item[1]["path"], item[1]["startLine"], item[0]))
        first, source = group[0]
        for _, span in group:
            self.spans[span["path"]].append((span["startLine"], span["endLine"]))
        values: Row = {"occurrences": len(group)}
        evidence = f"{len(group)} occurrences. Inspect whether they should change together."
        if similarity is not None:
            values["similarity"] = similarity * 100
            evidence = (
                f"{int(similarity * 100 + 0.5)}% shared statement shingles. Inspect meaningful differences."
            )
        self.findings.append(
            {
                "rule": "duplication",
                "id": first,
                "priority": "candidate",
                "title": LABELS[kind],
                "evidence": evidence,
                "key": tag,
                "source": source,
                "partial": self.partial,
                "related": list(dict.fromkeys(key for key, _ in group[1:])),
                "locations": [span for _, span in group],
                "evidenceValues": values,
            }
        )

    def _similar(self, key: str, source: Row, fact: Row) -> None:
        tokens = fact.get("shingles", ())
        if len(tokens) > SHINGLE_LIMIT:
            self.omitted += 1
            return
        distinct = dict.fromkeys(tokens)
        if len(distinct) < 3:
            return
        near: dict[str, None] = {}
        for token in distinct:
            indexed = self.index[token]
            for other in indexed:
                if len(near) >= BUCKET_LIMIT:
                    break
                near[other] = None
            if len(indexed) < BUCKET_LIMIT:
                indexed.append(key)
            else:
                self.omitted += 1
        left = self.shingles[key] = set(distinct)
        for other in near:
            self.checks += 1
            if self.checks > PAIR_LIMIT:
                self.omitted += 1
                break
            if fact.get("cloneHash") and fact["cloneHash"] == self.facts[other].get("cloneHash"):
                continue
            right = self.shingles[other]
            shared = len(left & right)
            similarity = shared / (len(left) + len(right) - shared)
            if similarity >= 0.8:
                self._describe(
                    [(key, source), (other, self.graph.nodes[other]["source"])],
                    "similar",
                    "similar",
                    similarity,
                )

    def _windows(self, key: str, source: Row, blocks: list[Row]) -> None:
        tokens = start = 0
        for i, block in enumerate(blocks):
            if block.get("startsRun"):
                tokens, start = 0, i
            tokens += block.get("tokens", 0)
            if i - start >= 6:
                tokens -= blocks[i - 6].get("tokens", 0)
            if i - start < 5 or tokens < 40:
                continue
            self.windows += 1
            if self.windows > WINDOW_LIMIT:
                self.omitted += 1
                continue
            window = blocks[i - 5 : i + 1]
            digest = "block:" + ":".join(entry["hash"] for entry in window)
            self._add(
                digest,
                key,
                {"path": source["path"], "startLine": window[0]["start"], "endLine": block["end"]},
            )

    def _bodies(self) -> dict[str, str]:
        bodies: dict[str, str] = {}
        for digest, group in self.buckets.items():
            if len(group) < 2 or not digest.startswith("body:"):
                continue
            bodies.update((key, digest) for key, _ in group)
            hashes = {self.facts[key].get("exactCloneHash") for key, _ in group}
            kind = "exact" if len(hashes) == 1 and None not in hashes else "normalized"
            self._describe(group, kind, "body")
        return bodies

    @staticmethod
    def _copies(group: list[Occurrence]) -> list[Occurrence]:
        # Repeating the very same statement can produce overlapping copies
        # within a single occurrence, even before combining different hashes.
        copies: list[Occurrence] = []
        for key, span in sorted(group, key=lambda pair: (pair[0], pair[1]["startLine"])):
            if copies and key == copies[-1][0] and span["startLine"] <= copies[-1][1]["endLine"]:
                copies[-1][1]["endLine"] = max(copies[-1][1]["endLine"], span["endLine"])
            else:
                copies.append((key, span))
        return copies

    def _groups(self) -> None:
        bodies = self._bodies()
        windows: dict[tuple[str, ...], list[tuple[str, list[Occurrence]]]] = defaultdict(list)
        for digest, group in self.buckets.items():
            if len(group) < 2 or not digest.startswith("block:"):
                continue
            enclosing = bodies.get(group[0][0])
            if enclosing is not None and all(bodies.get(key) == enclosing for key, _ in group):
                continue
            copies = self._copies(group)
            if len(copies) >= 2:
                windows[tuple(key for key, _ in copies)].append((digest, copies))
        for matches in windows.values():
            self._regions(matches)

    def _regions(self, matches: list[tuple[str, list[Occurrence]]]) -> None:
        """Merge only when every corresponding occurrence continues the same region."""
        matches.sort(key=lambda match: tuple(span["startLine"] for _, span in match[1]))
        tag, region = matches[0]
        for digest, group in matches[1:]:
            if all(
                prior["startLine"] <= span["startLine"] <= prior["endLine"] + 1
                for (_, prior), (_, span) in zip(region, group, strict=True)
            ):
                for (_, prior), (_, span) in zip(region, group, strict=True):
                    prior["endLine"] = max(prior["endLine"], span["endLine"])
            else:
                self._describe(region, "block", tag)
                tag, region = digest, group
        self._describe(region, "block", tag)

    def _measure(self, health: Row) -> None:
        counts = {path: Intervals(spans) for path, spans in self.spans.items()}
        seen = set()
        totals: Counter[str] = Counter()
        for key, node in reversed(self.graph.nodes.items()):
            kind, source = node["kind"], node.get("source", {})
            path = source.get("path")
            covered = counts.get(path)
            if kind in MODULES and path and path not in seen:
                totals[key] += covered.total if covered else 0
                seen.add(path)
            if node["parentId"] is not None:
                totals[node["parentId"]] += totals[key]
            value = totals[key]
            if source and (kind in CALLABLES or kind == "class"):
                value = (
                    covered.through(source["endLine"]) - covered.through(source["startLine"] - 1)
                    if covered
                    else 0
                )
            if kind in CALLABLES and key not in self.facts:
                record(health, key, "duplication", None, "unknown")
            else:
                record(
                    health,
                    key,
                    "duplication",
                    value,
                    "partial" if self.omitted or self.partial else "complete",
                    provenance="Indexed matching bodies and statement windows",
                )

    def search(self, health: Row) -> list[Row]:
        for key, node in self.graph.nodes.items():
            source, fact = node.get("source"), self.facts.get(key)
            if not source or not fact:
                continue
            blocks = fact.get("blocks", [])
            if node["kind"] in CALLABLES and (len(blocks) if "blocks" in fact else fact["statements"]) >= 3:
                if fact.get("cloneHash"):
                    self._add("body:" + fact["cloneHash"], key, source)
                self._similar(key, source, fact)
            self._windows(key, source, blocks)
        self._groups()
        if self.omitted:
            health["gaps"].append(
                f"Duplication search omitted {self.omitted} repeated index entries or comparisons at its limits."
            )
        self._measure(health)
        return self.findings
