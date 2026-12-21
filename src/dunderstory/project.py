"""The shared Python API for saved snapshots, revision snapshots and quality reviews."""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from .compare import compare
from .coverage import import_coverage
from .graph import Graph, Row, architecture
from .policy import project_settings
from .quality import evaluate
from .repository import GitError, Repository


class Unchanged(Exception):
    """A saved snapshot can be reused without reparsing."""


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def churn(rows: list[Row]) -> Row:
    recent = rows[:30]
    counts = Counter(path for row in recent for path in set(row["paths"]))
    return {"counts": dict(counts), "commits": len(recent)}


def _redact(point: Row) -> None:
    """Keep historical points free of documentation, attribute values and source expressions."""
    snapshot = point["snapshot"]
    point["baseCounts"] = {n["id"]: len(n["bases"]) for n in snapshot["nodes"] if n["kind"] == "class"}
    fields = {
        "id",
        "parentId",
        "kind",
        "name",
        "qualifiedName",
        "public",
        "source",
        "complexity",
        "complexitySuppression",
    }
    snapshot["nodes"] = [
        {**{k: v for k, v in node.items() if k in fields}, "imports": [], "bases": [], "attributes": []}
        for node in snapshot["nodes"]
    ]
    for issue in snapshot["issues"]:
        issue["message"] = "Incomplete saved evidence."


def score(point: Row, policy: Row, base: Row | None = None) -> Row:
    graph = Graph(point)
    health = evaluate(point, policy, graph)
    result: Row = {"health": health, "architecture": architecture(health, graph)}
    if base:
        result["changes"] = compare(evaluate(base, policy), health, policy)
    return result


@dataclass
class Project:
    repo: Repository
    workspace: Path
    options: Row
    warnings: list[str] = field(default_factory=list)

    @classmethod
    def open(cls, selection: Path, workspace: Path | None = None, overrides: Row | None = None) -> Project:
        repo = Repository.open(selection, workspace)
        options = project_settings(repo.root, overrides)
        return cls(repo, (workspace or selection).resolve(), options, list(options["gaps"]))

    @property
    def population(self) -> str:
        return _digest([self.repo.prefix, sorted(self.options["exclude"])])

    def capture(
        self,
        commit: str | None = None,
        *,
        date: str | None = None,
        with_churn: bool = False,
        prior_id: str | None = None,
    ) -> Row:
        from .scanner import analyze_files

        files, issues = self.repo.read(self.options["exclude"], commit)
        digests = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
        point_id = commit or "saved-" + _digest([digests, issues, self.population])[:16]
        if (
            not commit
            and point_id == prior_id
            and not issues
            and not with_churn
            and not self.options["coveragePath"]
        ):
            raise Unchanged
        result = analyze_files(self.repo.root, files)
        snapshot = result["snapshot"]
        snapshot["filesSeen"] += len(issues)
        for issue in issues:
            location = {"path": issue["path"]} if issue.get("path", "").endswith(".py") else {}
            snapshot["issues"].append({"code": "input", "message": issue["message"], **location})
        point: Row = {
            **result,
            "id": point_id,
            "date": date or (self.repo.date(commit) if commit else datetime.now(UTC).isoformat()),
            "population": self.population,
            "analyzer": "2",
            "metricVersion": "2",
            "resolution": "2",
            "digests": digests,
            "coverage": {},
        }
        if commit:
            _redact(point)
        else:
            evidence = import_coverage(
                Path(self.options.get("coverageRoot", self.workspace)), self.repo.root, point, self.options
            )
            point["coverage"] = evidence["coverage"]
            self.warnings.extend(evidence["gaps"])
        if with_churn:
            self.add_churn(point, commit)
        return point

    def add_churn(self, point: Row, commit: str | None) -> None:
        try:
            if not self.repo.git_root:
                raise GitError()
            history = self.repo.history(self.options["exclude"], revision=commit)
            point["churn"] = churn(history["rows"])
            if history["shallow"]:
                self.warnings.append("Shallow repository. Churn covers available commits only.")
        except (GitError, ValueError, OSError):
            self.warnings.append("Baseline churn unavailable." if commit else "Churn unavailable.")

    def analyze(self, *, with_churn: bool = False, base: str | None = None, merge_base: bool = False) -> Row:
        commit = self.repo.resolve(base, merge_base) if base else None
        point = self.capture(with_churn=with_churn)
        previous = self.capture(commit, with_churn=with_churn) if commit else None
        return score(point, self.options["policy"], previous)
