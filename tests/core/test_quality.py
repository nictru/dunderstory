"""Contract-level tests for the measured graph, uncertainty and comparison semantics."""

import math

from dunderstory.compare import compare
from dunderstory.graph import architecture, components, impact
from dunderstory.policy import DEFAULTS
from dunderstory.quality import evaluate
from dunderstory.report import report


def node(key, kind, parent, path=None, start=1, end=30, **extra):
    item = dict(
        id=key,
        parentId=parent,
        kind=kind,
        name=key,
        qualifiedName=key,
        public=True,
        attributes=[],
        imports=[],
        bases=[],
    )
    if path:
        item["source"] = dict(path=path, startLine=start, endLine=end)
    return {**item, **extra}


def fact(key, **extra):
    return {
        **dict(fingerprint=key, lines=10, decisions=3, nesting=2, statements=4, tokens=80, vocabulary=15),
        **extra,
    }


def point(nodes, facts, edges=(), label="fixture"):
    paths = {n["source"]["path"]: f"{label}-{n['id']}" for n in nodes if n["kind"] == "module"}
    return dict(
        id=label,
        date="2026-01-01T00:00:00Z",
        grammar="3.13",
        population="all",
        facts=facts,
        coverage={},
        digests=paths,
        snapshot=dict(
            v=1,
            rootId="root",
            nodes=[node("root", "folder", None), *nodes],
            relationships=list(edges),
            filesSeen=len(paths),
            filesParsed=len(paths),
            issues=[],
        ),
    )


def edge(source, target, kind="call", line=2):
    return dict(source=source, target=target, kind=kind, line=line)


def function(name, score, module="shop", start=1, **extra):
    path = "shop/cart.py" if module == "shop" else "admin/jobs.py"
    return node(
        name,
        "function",
        module,
        path,
        start,
        start + 8,
        complexity={"score": score, "lines": []},
        qualifiedName=f"{module}.{name}",
        **extra,
    )


SHOP = node("shop", "module", "root", "shop/cart.py", 1, 100)
ADMIN = node("admin", "module", "root", "admin/jobs.py", 1, 100)


def test_measured_zero_missing_scores_lines_and_threshold_boundaries():
    path = "shop/main.py"
    p = point(
        [
            node("main", "module", "root", path),
            node("checkout", "function", "main", path, 1, 20, complexity={"score": 15}),
            node("helper", "function", "checkout", path, 3, 9, complexity={"score": 0}),
            node("unknown", "function", "main", path, 23, 24),
        ],
        {
            "main": fact("main", lines=20),
            "checkout": fact("checkout", nesting=6, parameters=8),
            "helper": fact("helper", decisions=1, nesting=0),
        },
    )
    p["coverage"]["main"] = dict(covered=0, total=20, status="verified")
    p["churn"] = {"counts": {path: 5}, "commits": 10}
    h = evaluate(p)
    values = h["values"]
    assert values["checkout"]["cognitive"] == 15 and values["helper"]["cognitive"] == 0
    assert "cognitive" not in values["unknown"]
    assert (values["root"]["total"], values["root"]["lines"], values["root"]["coverage"]) == (15, 20, 0)
    assert (
        values["main"]["maintainability"]
        == 100 * (171 - 5.2 * math.log(80 * math.log2(15)) - 0.23 * 3 - 16.2 * math.log(20)) / 171
    )
    assert h["observations"]["root"]["cognitive"] == dict(
        status="partial", provenance="Complexipy", numerator=2, denominator=3
    )
    assert h["observations"]["checkout"]["churn"]["denominator"] == 10
    assert [(f["rule"], f["priority"]) for f in h["findings"]] == [
        ("nesting", "high"),
        ("parameters", "elevated"),
    ]


def test_cycles_architecture_dependency_rules_and_closest_impact():
    p = point(
        [
            ADMIN,
            function("job", 1, "admin"),
            SHOP,
            function("checkout", 2),
            node("audit", "module", "root", "audit/log.py"),
            node("callback", "function", "audit", "audit/log.py"),
            node("test", "module", "root", "tests/test_cart.py"),
            node("testCheckout", "function", "test", "tests/test_cart.py"),
        ],
        {},
        [
            edge("job", "checkout"),
            edge("job", "checkout"),
            edge("callback", "checkout"),
            edge("testCheckout", "checkout"),
            edge("audit", "job"),
            edge("audit", "callback"),
            edge("shop", "admin", "import"),
            edge("admin", "shop", "import"),
            edge("audit", "audit", "import"),
        ],
    )
    rule = {"from": "Admin", "to": "Shop", "allow": False, "kinds": ["import"]}
    layers = {"Admin": ["admin/**"], "Shop": ["shop/**"]}
    policy = {**DEFAULTS, "layers": layers, "dependencyRules": [rule]}
    h = evaluate(p, policy)
    assert [c["witness"] for c in h["cycles"]] == [["admin", "shop", "admin"], ["audit", "audit"]]
    assert h["values"]["audit"]["fanOut"] == 2
    assert h["values"]["checkout"]["fanIn"] == h["values"]["shop"]["fanIn"] == 3
    assert next(f for f in h["findings"] if f["rule"] == "dependency")["source"]["startLine"] == 2
    assert (
        next(row for row in architecture(h) if row["from"] == "Admin" and row["to"] == "Shop")["count"] == 2
    )
    assert h["layers"]["test"] == "(unassigned)"
    paths = impact(h, "checkout", ["call"], 2, False)
    assert [(r["id"], r["path"], r["distance"]) for r in paths] == [
        ("callback", ["callback", "checkout"], 1),
        ("job", ["job", "checkout"], 1),
        ("audit", ["audit", "callback", "checkout"], 2),
    ]
    assert impact(h, "shop", ["call"], 1, False, 1, 1)[0]["via"][0]["target"] == "checkout"
    for update, message in [
        ({"layers": {**layers, "Both": ["**/*.py"]}}, "Layer assignment overlaps"),
        ({"dependencyRules": [rule, {**rule, "allow": True}]}, "Contradictory"),
    ]:
        result = evaluate(p, {**policy, **update})
        assert any(message in gap for gap in result["gaps"])
        assert not any(f["rule"] == "dependency" for f in result["findings"])


def test_deep_import_components_do_not_recurse():
    size = 5000
    graph = {str(i): {str((i + 1) % size)} for i in range(size)}
    assert [len(c) for c in components(graph)] == [size]


def test_cohesion_inheritance_duplication_and_accepted_findings():
    path = "main.py"
    p = point(
        [
            node("main", "module", "root", path, 1, 70),
            node("Base", "class", "main", path, 1, 4),
            node("Sub", "class", "main", path, 6, 22, bases=["Base", "External"]),
            node("one", "method", "Sub", path, 8, 10),
            node("two", "method", "Sub", path, 11, 13),
            node("three", "method", "Sub", path, 15, 18),
            node("copy1", "function", "main", path, 30, 36),
            node("copy2", "function", "main", path, 38, 44),
        ],
        {
            "one": fact("one", fields=["shared"]),
            "two": fact("two", fields=["shared"]),
            "three": fact("three", fields=["other"]),
            "copy1": fact("copy1", cloneHash="clone", lines=7, nesting=8),
            "copy2": fact("copy2", cloneHash="clone", lines=7),
        },
        [edge("Sub", "Base", "inherit")],
    )
    h = evaluate(p, {**DEFAULTS, "exceptions": [dict(rule="nesting", subject="copy1", reason="tracked")]})
    assert h["values"]["Sub"]["cohesion"] == 100 / 3
    assert h["values"]["Sub"]["inheritance"] == 1
    assert h["observations"]["Sub"]["inheritance"]["status"] == "partial"
    assert h["values"]["main"]["duplication"] == 14
    assert next(f for f in h["findings"] if f["rule"] == "duplication")["related"] == ["copy2"]
    assert next(f for f in h["findings"] if f["rule"] == "nesting")["accepted"]
    assert h["values"]["root"]["findings"] == 0


def test_missing_input_leaves_local_measurements_visible():
    p = point([SHOP, function("work", 18)], {"work": fact("work")}, [edge("shop", "shop", "import")])
    p["snapshot"]["issues"].append({"code": "input", "path": "missing.py", "message": "internal"})
    h = evaluate(p)
    assert h["observations"]["work"]["cognitive"]["status"] == "complete"
    assert (
        h["observations"]["root"]["cognitive"]["status"]
        == h["observations"]["work"]["fanIn"]["status"]
        == "partial"
    )
    assert next(f for f in h["findings"] if f["rule"] == "cycle")["partial"]
    assert any("missing.py" in gap for gap in h["gaps"])


def test_threshold_crossings_existing_debt_improvements_moves_copies_and_new_cycles():
    before = point(
        [
            SHOP,
            function("checkout", 9),
            function("stable", 24, start=15),
            function("better", 35, start=25),
            function("helper-old", 3, start=35),
            ADMIN,
        ],
        {
            "checkout": fact("old"),
            "stable": fact("stable"),
            "better": fact("better-old"),
            "helper-old": fact("moved"),
        },
        [edge("admin", "shop", "import")],
        "before",
    )
    after = point(
        [
            SHOP,
            function("checkout", 21, start=2),
            function("stable", 24, start=16),
            function("better", 23, start=26),
            ADMIN,
            function("helper-new", 3, "admin"),
            function("copy", 21, "admin", 20),
        ],
        {
            "checkout": fact("new", cloneHash="clone"),
            "stable": fact("stable"),
            "better": fact("better-new"),
            "helper-new": fact("moved"),
            "copy": fact("copied", cloneHash="clone"),
        },
        [edge("admin", "shop", "import"), edge("shop", "admin", "import")],
        "after",
    )
    c = compare(evaluate(before), evaluate(after))
    assert [c["deltas"][key]["cognitive"] for key in ("checkout", "stable", "better")] == [12, 0, -12]
    assert {f["rule"]: f["transition"] for f in c["regressions"]} == {"cognitive": "new", "cycle": "new"}
    assert [(f["id"], f["transition"]) for f in c["existing"]] == [("stable", "unchanged")]
    assert [(f["id"], f["transition"]) for f in c["improvements"]] == [("better", "improved")]
    assert next(m for m in c["matches"] if m.get("before") == "helper-old")["method"] == "move"
    assert next(m for m in c["matches"] if m.get("after") == "copy")["method"] == "added"
    assert any(f["id"] == "copy" for f in c["addedFindings"])
    assert len(next(f for f in c["candidates"] if f["rule"] == "duplication")["locations"]) == 2
    assert c["edgeChanges"]["added"] == [edge("shop", "admin", "import")]


def test_missing_paths_quarantine_removals_and_fixes():
    before = point(
        [SHOP, function("checkout", 9), ADMIN, function("big", 35, "admin")],
        {"checkout": fact("old"), "big": fact("big")},
        [edge("admin", "shop", "import"), edge("shop", "admin", "import")],
    )
    after = point([SHOP, function("checkout", 21)], {"checkout": fact("new")})
    after["snapshot"]["issues"].append({"code": "input", "path": "admin", "message": "bad input"})
    c = compare(evaluate(before), evaluate(after))
    assert c["deltas"]["checkout"]["cognitive"] == 12
    assert "fanIn" not in c["deltas"]["checkout"] and "edgeChanges" not in c
    assert next(m for m in c["matches"] if m.get("before") == "big")["method"] == "uncertain"
    assert not c["improvements"]
    assert any(f["id"] == "big" for f in c["unknown"])
    assert any(f["rule"] == "cycle" for f in c["unknown"])


def test_tiny_moves_and_changed_populations_are_uncertain_but_exact_file_moves_retain_children():
    before = point([SHOP, function("tiny-old", 1)], {"tiny-old": fact("tiny", statements=1)}, label="before")
    after = point(
        [ADMIN, function("tiny-new", 1, "admin")], {"tiny-new": fact("tiny", statements=1)}, label="after"
    )
    c = compare(evaluate(before), evaluate(after))
    assert c["ambiguities"][0]["before"] == ["tiny-old"]
    assert next(m for m in c["matches"] if m.get("after") == "tiny-new")["method"] == "uncertain"
    after["digests"]["admin/jobs.py"] = before["digests"]["shop/cart.py"]
    after["snapshot"]["nodes"][-1]["name"] = "tiny-old"
    moved = compare(evaluate(before), evaluate(after))
    assert next(m for m in moved["matches"] if m.get("after") == "tiny-new")["method"] == "move"
    after["digests"]["admin/jobs.py"] = "different"
    after["population"] = "changed"
    changed = compare(evaluate(before), evaluate(after))
    assert not any(m["method"] in ("removed", "added") for m in changed["matches"])


def test_previous_checkpoint_cannot_claim_metric_or_graph_improvements():
    before = point([SHOP, function("checkout", 21)], {"checkout": fact("old")})
    after = point([SHOP, function("checkout", 9)], {"checkout": fact("new")})
    before.update(metricVersion="1", resolution="1")
    after.update(metricVersion="2", resolution="2")
    changes = compare(evaluate(before), evaluate(after))
    assert not changes["deltas"] and "edgeChanges" not in changes
    assert not changes["improvements"]
    assert any("Metric definitions changed" in gap for gap in changes["gaps"])
    assert any("Relationship resolution version changed" in gap for gap in changes["gaps"])


def test_current_policy_for_both_points_and_no_unverified_deltas():
    before = point([SHOP, function("checkout", 21)], {"checkout": fact("old")})
    after = point([SHOP, function("checkout", 9)], {"checkout": fact("new")})
    before["coverage"]["checkout"] = dict(covered=1, total=10, status="verified")
    after["coverage"]["checkout"] = dict(covered=9, total=10, status="unverified")
    policy = {**DEFAULTS, "exceptions": [dict(rule="cognitive", subject="checkout", reason="accepted text")]}
    c = compare(evaluate(before), evaluate(after), policy)
    assert not c["improvements"] and "coverage" not in c["deltas"]["checkout"]
    assert c["deltas"]["checkout"]["cognitive"] == -12
    after["coverage"]["checkout"]["status"] = "verified"
    verified = compare(evaluate(before), evaluate(after))
    assert verified["deltas"]["checkout"]["coverage"] == 80
    assert verified["improvements"][0]["transition"] == "resolved"


def test_reports_are_source_free_escaped_and_deterministic():
    symbol = function(
        "checkout", 21, signature="SECRET_SIGNATURE", doc="SECRET_DOC", imports=["SECRET_IMPORT"]
    )
    symbol["source"]["path"] = "shop/cart[1].py"
    p = point([SHOP, symbol], {"checkout": fact("SECRET_HASH")}, label="saved-abc")
    p["snapshot"]["issues"].append(dict(code="parse", path="missing.py", message="SECRET_ERROR"))
    p["coverage"]["checkout"] = dict(covered=1, total=5, status="unverified")
    health = evaluate(
        p, {**DEFAULTS, "exceptions": [dict(rule="cognitive", subject="checkout", reason="SECRET_EXCEPTION")]}
    )
    text = report(health, selection="checkout")
    assert text == report(health, selection="checkout")
    for phrase in [
        r"shop/cart\[1\].py lines 1–9",
        "Accepted findings",
        "Line coverage · 20 · partial",
        "Evidence gaps",
        "missing.py",
    ]:
        assert phrase in text
    assert "SECRET_" not in text and "undefined" not in text
