"""Stable CLI projections. Never serialize a raw analysis point for public output."""

from __future__ import annotations

import json

from .graph import MODULES, Row, impact, legacy_subject
from .report import focus_findings, markdown, plain, report

PUBLIC_FINDING_FIELDS = {
    "id",
    "rule",
    "title",
    "priority",
    "evidence",
    "source",
    "related",
    "metric",
    "value",
    "partial",
    "transition",
    "reasons",
    "evidenceValues",
    "locations",
    "contextCount",
    "directProductionDependents",
}


def _exact_matches(nodes: list[Row], query: str) -> list[Row]:
    exact = [n for n in nodes if n["id"] == query or n["qualifiedName"] == query]
    if exact or not query.startswith((nodes[0]["name"] + ".", "[")):
        return exact
    index = {n["id"]: n for n in nodes}
    return [n for n in nodes if legacy_subject(n, index, query)]


def _symbol(nodes: list[Row], query: str) -> Row:
    matches = _exact_matches(nodes, query) or [n for n in nodes if n["qualifiedName"].endswith("." + query)]
    # A repository folder can have the same name as its importable package.
    matches = [n for n in matches if n["kind"] != "folder"] or matches
    if not matches:
        raise ValueError("Unknown symbol. Use a qualified name from health --format json.")
    if len(matches) > 1:
        examples = ", ".join(n["qualifiedName"] for n in matches[:5])
        raise ValueError("Ambiguous symbol. Use a qualified name or ID. Matches include " + examples)
    return matches[0]


def _impact_trail(path: Row, names: dict[str, str]) -> str:
    trail = names[path["id"]]
    for edge, target in zip(path["via"], path["path"][1:], strict=True):
        context = f" ({edge['importContext']})" if edge.get("importContext") else ""
        trail += f" →{context} " + names[target]
    return trail


def impact_output(
    health: Row, query: str, kind: str, depth: int, tests: bool, fmt: str, warnings: list[str]
) -> str:
    nodes = health["point"]["snapshot"]["nodes"]
    target = _symbol(nodes, query)
    paths = impact(health, target["id"], [kind], depth, tests)
    names = {n["id"]: n["qualifiedName"] for n in nodes}
    gaps = list(dict.fromkeys([*warnings, *health["gaps"]]))
    if fmt == "json":
        return json.dumps(
            {
                "schemaVersion": 1,
                "command": "impact",
                "target": target["id"],
                "name": target["qualifiedName"],
                "paths": [{**p, "name": names[p["id"]]} for p in paths],
                "gaps": gaps,
            },
            ensure_ascii=False,
        )
    direct = sum(path["distance"] == 1 for path in paths)
    escape = markdown if fmt == "markdown" else plain
    lines = [
        ("# " if fmt == "markdown" else "") + "Impact of " + escape(target["qualifiedName"]),
        "",
        f"{direct} direct · {len(paths) - direct} indirect · depth {depth} · {kind}",
        "",
    ]
    lines.extend("- " + escape(_impact_trail(path, names)) for path in paths)
    lines.extend("- Notice · " + escape(gap) for gap in gaps)
    return "\n".join(lines)


def _subjects(health: Row, changes: Row, file: str | None) -> list[Row]:
    result = []
    for node in health["point"]["snapshot"]["nodes"]:
        if file and node.get("source", {}).get("path") != file:
            continue
        key = node["id"]
        subject = {k: node[k] for k in ("id", "qualifiedName", "kind", "source") if k in node}
        subject.update(metrics=health["values"][key], observations=health["observations"][key])
        if key in changes.get("deltas", {}):
            subject["delta"] = changes["deltas"][key]
        result.append(subject)
    return result


def _json(
    command: str,
    health: Row,
    changes: Row,
    file: str | None,
    groups: dict[str, list[Row]],
    subject: str,
    gaps: list[str],
    gate: Row | None,
) -> str:
    snapshot = health["point"]["snapshot"]
    findings = [
        {"category": label, **{k: v for k, v in item.items() if k in PUBLIC_FINDING_FIELDS}}
        for label, items in groups.items()
        for item in items
    ]
    subjects = _subjects(health, changes, file)
    result: Row = {
        "schemaVersion": 1,
        "command": command,
        "filesParsed": snapshot["filesParsed"],
        "filesSeen": snapshot["filesSeen"],
        "metrics": health["values"][subject],
        "findings": findings,
        "subjects": subjects,
        "gaps": gaps,
    }
    if file:
        result["file"] = file
    if changes:
        ids = {n["id"] for n in subjects}
        result.update(
            base=changes["baseId"],
            delta=changes["deltas"].get(subject, {}),
            matches=[
                m
                for m in changes["matches"]
                if not file
                or m.get("after") in ids
                or m.get("previous", {}).get("source", {}).get("path") == file
            ],
        )
    if gate:
        result["gate"] = gate
    return json.dumps(result, ensure_ascii=False, allow_nan=False)


def _summary(health: Row, changes: Row, subject: str) -> str:
    metrics = health["values"][subject]
    delta = changes.get("deltas", {}).get(subject, {})
    summary = []
    for key, label in (
        ("cognitive", "Peak"),
        ("total", "Total complexity"),
        ("lines", "Lines"),
        ("public", "Public definitions"),
    ):
        if key in metrics:
            summary.append(f"{label} {metrics[key]}" + (f" ({delta[key]:+g})" if delta.get(key) else ""))
    return " · ".join(summary)


def _suppressions(snapshot: Row, file: str | None) -> list[str]:
    rows: list[str] = []
    suppressed = [
        node
        for node in snapshot["nodes"]
        if node.get("complexitySuppression") and (not file or node["source"]["path"] == file)
    ]
    if suppressed:
        rows.extend(["", f"Suppressed cognitive complexity ({len(suppressed)})"])
        for node in suppressed:
            span = node["source"]
            rows.append(
                f"  {span['path']}:{span['startLine']}  {node['qualifiedName']} · Complexipy ignore directive"
            )
    return rows


def _text(
    health: Row, changes: Row, file: str | None, groups: dict[str, list[Row]], subject: str, gaps: list[str]
) -> str:
    snapshot = health["point"]["snapshot"]
    names = {n["id"]: n["qualifiedName"] for n in snapshot["nodes"]}
    title = "Changes from " + changes["baseId"][:10] if changes else "Health"
    count = sum(map(len, groups.values()))
    rows = [
        f"Dunderstory · {title}" + (f" · {file}" if file else ""),
        f"{snapshot['filesParsed']}/{snapshot['filesSeen']} Python files · {count} {'finding' if count == 1 else 'findings'} including candidates",
    ]
    if summary := _summary(health, changes, subject):
        rows.append(summary)
    rows.extend(_suppressions(snapshot, file))
    for label, items in groups.items():
        if not items:
            continue
        rows.extend(["", f"{label} ({len(items)})"])
        for item in items:
            source = item.get("source")
            anchor = f"{source['path']}:{source['startLine']}" if source else "—"
            priority = item["priority"].upper() + (" (partial)" if item.get("partial") else "")
            name = names.get(item["id"], item["id"])
            rows.append(f"  {priority}  {anchor}  {name}  {item['title']} · {item['evidence']}")
    if gaps:
        rows.extend(["", "Notices", *("  " + gap for gap in gaps)])
    return "\n".join(map(plain, rows))


def _grouped_findings(health: Row, changes: Row, file: str | None) -> tuple[dict[str, list[Row]], list[Row]]:
    if changes:
        groups = focus_findings(
            file,
            {
                "Regressions": changes["regressions"],
                "On new code": changes["addedFindings"],
                "Improvements": changes["improvements"],
                "Existing": changes["existing"],
                "Uncertain": changes["unknown"],
                "Review candidates": changes["candidates"],
            },
        )
        eligible = groups["Regressions"] + groups["On new code"]
    else:
        groups = focus_findings(
            file,
            {
                "Findings": (f for f in health["findings"] if f["priority"] != "candidate"),
                "Review candidates": (f for f in health["findings"] if f["priority"] == "candidate"),
            },
        )
        eligible = groups["Findings"]
    return groups, eligible


def _check(level: str, eligible: list[Row], gaps: list[str], changes: Row) -> int:
    if any(not gap.startswith("Coverage · ") for gap in gaps) or changes.get("unknown"):
        return 2
    priorities = {"high", "elevated"} if level == "elevated" else {"high"}
    return int(any(not item.get("partial") and item["priority"] in priorities for item in eligible))


def render(
    result: Row, command: str, fmt: str, file: str | None, fail: str | None, warnings: list[str]
) -> tuple[str, int]:
    health, changes = result["health"], result.get("changes", {})
    snapshot = health["point"]["snapshot"]
    gaps = list(dict.fromkeys([*warnings, *changes.get("gaps", health["gaps"])]))
    selection = None
    if file is not None:
        file = file.replace("\\", "/").removeprefix("./")
        selection = next(
            (
                n["id"]
                for n in snapshot["nodes"]
                if n["kind"] in MODULES and n.get("source", {}).get("path") == file
            ),
            None,
        )
        if not selection:
            raise ValueError("No analyzed Python file matches --file. Use a root-relative path.")
    groups, eligible = _grouped_findings(health, changes, file)
    status = _check(fail, eligible, gaps, changes) if fail else 0
    gate = {"level": fail, "status": ("passed", "failed", "incomplete")[status]} if fail else None
    subject = selection or snapshot["rootId"]
    if fmt == "json":
        return _json(command, health, changes, file, groups, subject, gaps, gate), status
    if fmt == "markdown":
        body = report(health, changes or None, selection, file=file)
        if warnings:
            body += "\n## Notices\n\n" + "\n".join("- " + markdown(w) for w in warnings)
    else:
        body = _text(health, changes, file, groups, subject, gaps)
    if gate:
        body = body.rstrip() + f"\n\nCheck · {gate['level']} · {gate['status']}"
    return body, status
