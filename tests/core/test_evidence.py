import json
import os
from pathlib import Path

from dunderstory.coverage import import_coverage
from dunderstory.policy import DEFAULTS, project_settings, settings


def point():
    snapshot = Path(__file__).resolve().parents[2] / "fixtures/snapshot.json"
    return dict(
        snapshot=json.loads(snapshot.read_text()), digests={"orders.py": "a" * 64, "missing.py": "b" * 64}
    )


def report(directory, files, **mappings):
    (directory / "coverage.json").write_text(
        json.dumps({"meta": {"timestamp": "2025-01-01T00:00:00Z"}, "files": files})
    )
    return import_coverage(
        directory,
        directory,
        point(),
        settings(dict(coveragePath="coverage.json", coveragePathMappings=mappings)),
    )


def test_valid_entries_survive_invalid_settings():
    options = settings(
        {
            "thresholds": {"cognitive": [10, 20], "cyclomatic": [-1, 5]},
            "layers": {"app": ["app/**"], "bad": [12]},
            "dependencyRules": [{"from": "app", "to": "missing", "allow": True, "kinds": ["call"]}],
            "enabledRules": {"x": False, "y": "yes"},
            "exclude": [12],
            "history.maxPoints": -1,
        }
    )
    policy = options["policy"]
    assert policy["thresholds"] == {**DEFAULTS["thresholds"], "cognitive": [10, 20]}
    assert policy["layers"] == {"app": ["app/**"]}
    assert policy["dependencyRules"] == []
    assert policy["enabledRules"] == {"x": False}
    assert options["exclude"] == [] and options["maxPoints"] == 100 and len(options["gaps"]) >= 4


def test_project_tables_merge_by_key_and_lists_replace(tmp_path):
    config = tmp_path / "pyproject.toml"
    config.write_text("""
[tool.dunderstory]
exclude = ["build/**"]
coveragePath = "coverage.json"
[tool.dunderstory.thresholds]
lines = [1, 2]
parameters = [2, 3]
[[tool.dunderstory.exceptions]]
rule = "parameters"
subject = "orders.py"
reason = "legacy"
expiry = 2030-05-01
""")
    result = project_settings(tmp_path, {"exclude": [], "thresholds": {"lines": [10, 20]}})
    assert not result["gaps"] and result["exclude"] == []
    assert result["policy"]["thresholds"]["lines"] == [10, 20]
    assert result["policy"]["thresholds"]["parameters"] == [2, 3]
    assert result["policy"]["exceptions"][0]["expiry"] == "2030-05-01"
    assert result["coverageRoot"] == str(tmp_path)
    assert "coverageRoot" not in project_settings(tmp_path, {"coveragePath": ""})
    config.write_text("[tool.dunderstory\n")
    assert project_settings(tmp_path)["gaps"]
    config.write_text("[tool.dunderstory]\nunknown=true\n")
    assert project_settings(tmp_path)["gaps"]
    config.write_bytes(b" " * (1024 * 1024 + 1))
    assert project_settings(tmp_path)["gaps"]


def test_coverage_paths_excluded_lines_and_freshness(tmp_path):
    (tmp_path / "orders.py").write_text("pass\n")
    result = report(
        tmp_path,
        {
            "/build/app/orders.py": dict(
                source_sha256="a" * 64,
                executed_lines=[7, 12, 13],
                missing_lines=[14, 17],
                excluded_lines=[13, 17],
            ),
            "/outside/unknown.py": dict(executed_lines=[1], missing_lines=[]),
        },
        **{"/build/app": "."},
    )
    assert result["coverage"]["shop.orders.Order.total"] == dict(covered=1, total=2, status="verified")
    assert result["coverage"]["shop.orders"] == dict(covered=2, total=3, status="verified")
    assert any("1 of 2 files mapped" in g for g in result["gaps"])


def test_coverage_staleness_and_collisions(tmp_path):
    path = tmp_path / "orders.py"
    path.write_text("pass\n")
    lines = dict(executed_lines=[12], missing_lines=[14])
    assert (
        report(tmp_path, {"orders.py": {**lines, "source_sha256": "c" * 64}})["coverage"]["shop.orders"][
            "status"
        ]
        == "stale"
    )
    os.utime(path, (1704067200, 1704067200))
    assert report(tmp_path, {"orders.py": lines})["coverage"]["shop.orders"]["status"] == "unverified"
    collision = report(tmp_path, {"orders.py": lines, "/build/orders.py": lines}, **{"/build": "."})
    assert "shop.orders" not in collision["coverage"]
    assert any("Ambiguous or invalid coverage" in g for g in collision["gaps"])


def test_invalid_or_escaping_reports_and_disabled_coverage(tmp_path):
    assert import_coverage(tmp_path, tmp_path, point(), settings({})) == {"coverage": {}, "gaps": []}
    invalid = import_coverage(tmp_path, tmp_path, point(), settings({"coveragePath": "../outside.json"}))
    assert "unavailable" in invalid["gaps"][0]
    collision = report(tmp_path, {"orders.py": dict(executed_lines=[12], missing_lines=[12])})
    assert any("invalid coverage" in gap for gap in collision["gaps"])
