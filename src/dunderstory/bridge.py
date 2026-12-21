"""Versioned, single-request bridge between the workspace host and the Python API."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .graph import Row, impact
from .project import Project, Unchanged, churn, score
from .report import report


def dispatch(request: Row) -> Any:
    if request.get("v") != 1:
        raise ValueError("Unsupported Dunderstory request version.")
    operation = request["operation"]
    if operation == "impact":
        return impact(
            request["health"],
            request["id"],
            request["kinds"],
            request["depth"],
            request["includeTests"],
            request["offset"],
            request["limit"],
        )
    if operation == "report":
        return report(
            request["health"], request.get("changes"), request.get("selection"), request.get("finding")
        )
    if operation == "score":
        point = request["point"]
        if "rows" in request:
            point["churn"] = churn(request["rows"])
        result = score(point, request["policy"], request.get("base"))
        # The host already holds this immutable point. Avoid echoing large snapshots.
        del result["health"]["point"]
        return {"result": result, "churn": point.get("churn")}

    selection, workspace = Path(request["selection"]), Path(request["workspace"])
    project = Project.open(selection, workspace, request.get("overrides"))
    if operation == "scope":
        return {"repo": project.repo.describe(), "options": project.options, "population": project.population}
    if project.repo.describe() != {**request["repo"], "focus": ""}:
        raise ValueError("The workspace or Git root changed. Reopen this folder.")
    if operation == "refs":
        return project.repo.refs()
    if operation == "resolve":
        return project.repo.resolve(request["ref"], request["mergeBase"])
    if operation == "history":
        return project.repo.history(
            project.options["exclude"],
            request["limit"],
            request.get("since"),
            request.get("until"),
            request.get("revision"),
        )
    if operation == "churn":
        point = {}
        project.warnings.clear()
        project.add_churn(point, request.get("commit"))
        return {"churn": point.get("churn"), "warnings": project.warnings}
    if operation not in ("snapshot", "analyze"):
        raise ValueError("Unknown Dunderstory operation.")
    response = {"options": project.options, "warnings": project.warnings, "population": project.population}
    try:
        point = project.capture(
            request.get("commit"),
            date=request.get("date"),
            with_churn=request.get("churn", False),
            prior_id=request.get("priorId"),
        )
    except Unchanged:
        return {**response, "unchanged": True}
    if operation == "analyze":
        return {**response, "result": score(point, project.options["policy"])}
    return {**response, "point": point}
