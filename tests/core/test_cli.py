import json
from importlib.metadata import version
from pathlib import Path

import pytest
from rich.text import Text
from typer.testing import CliRunner

from dunderstory.cli import app
from dunderstory.project import Project

runner = CliRunner()
FIXTURE = Path(__file__).resolve().parents[2] / "fixtures/shop-project"
LIMITS = "[tool.dunderstory.thresholds]\ncognitive = [1, 2]\n"
SIMPLE = "def evaluate(x):\n    return x\n"
DEEP = "def evaluate(x):\n    if x:\n        if x > 1: return True\n    return False\n"


def run(*args, code=0):
    result = runner.invoke(app, [str(arg) for arg in args])
    assert result.exit_code == code, (result.output, result.exception)
    return result.stdout


def data(*args, code=0):
    return json.loads(run(*args, "--format", "json", code=code))


def test_typer_commands_and_help():
    assert run("--version").strip() == version("dunderstory")
    help_text = Text.from_ansi(run("-h")).plain
    for command in ("health", "diff", "report", "impact"):
        assert command in help_text
        assert "--format" in Text.from_ansi(run(command, "--help")).plain
    for args in [
        ("health", "--format", "xml"),
        ("diff", "--base", "main", "--merge-base", "HEAD"),
        ("impact", "sample", "--depth", 11),
        ("impact", "sample", "--kind", "invalid"),
        ("health", FIXTURE, "--file", "../other.py"),
        ("impact", "unknown", FIXTURE),
    ]:
        run(*args, code=2)


def test_health_impact_and_report_are_source_free(tmp_path):
    file = "src/shop/orders.py"
    result = data("health", FIXTURE, "--file", file)
    assert result["schemaVersion"] == 1 and result["filesParsed"] == 5
    assert result["metrics"]["cognitive"] == 0 and "gate" not in result
    assert all(row["source"]["path"] == file for row in result["subjects"])
    assert [(f["rule"], f["source"]["startLine"]) for f in result["findings"]] == [("unused", 17)]
    paths = data("impact", "discount", FIXTURE, "--kind", "call", "--no-tests", "--depth", 1)
    assert any(row["name"].endswith("Order.total") for row in paths["paths"])
    assert "Order.total" in run("impact", "discount", FIXTURE)
    assert run("report", FIXTURE).startswith("# Static quality review")
    assert "Order management" not in json.dumps(result)
    (tmp_path / "private.py").write_text(
        "from pathlib import Path\nPath(__file__).with_name('EXECUTED').touch()\n"
        "def work(a,b,c,d,e,f,g,h,i='SECRET_DEFAULT'):\n    '''SECRET_DOC'''\n    return 'SECRET_LITERAL'\n"
    )
    for fmt in ("json", "text", "markdown"):
        output = run("report", tmp_path, "--format", fmt)
        assert "SECRET_" not in output and str(tmp_path) not in output
    assert not (tmp_path / "EXECUTED").exists()


def test_cli_gate_and_diff_categories_on_saved_work(tree):
    tree.write("pyproject.toml", LIMITS)
    tree.write("example.py", SIMPLE)
    tree.write("existing.py", DEEP)
    first = tree.commit()
    assert data("health", tree.root, "--fail-on", "high", code=1)["gate"]["status"] == "failed"
    assert "Check · high · failed" in run("health", tree.root, "--fail-on", "high", code=1)
    assert "Check · elevated · passed" in run("report", tree.root, "--base", "main", "--fail-on", "elevated")
    for ref in ([], ["--base", "main"], ["--merge-base", "main"], ["--base", first[:9]]):
        original = data("diff", tree.root, "--fail-on", "elevated", *ref)
        assert original["gate"]["status"] == "passed"
        assert original["base"] == first
        assert any(f["category"] == "Existing" for f in original["findings"])
    tree.write("example.py", DEEP)
    tree.write("added.py", DEEP)
    tree.write("existing.py", SIMPLE)
    before = tree.git("status", "--porcelain")
    run("diff", tree.root)
    result = data("diff", tree.root, "--fail-on", "high", "--churn", code=1)
    assert result["gate"] == {"level": "high", "status": "failed"}
    assert {(f["source"]["path"], f["category"]) for f in result["findings"] if f["rule"] == "cognitive"} == {
        ("example.py", "Regressions"),
        ("added.py", "On new code"),
        ("existing.py", "Improvements"),
    }
    assert any(row["metrics"].get("churn") == 1 for row in result["subjects"])
    assert "Improvements" in run(
        "report", tree.root, "--base", "HEAD", "--file", "existing.py", "--fail-on", "high"
    )
    assert "Regressions" in run("diff", tree.root, "--file", "example.py", "--fail-on", "high", code=1)
    assert tree.git("status", "--porcelain") == before


def test_no_failure_from_accepted_candidates_or_unchanged_debt(tree):
    tree.write(
        "pyproject.toml",
        LIMITS
        + '[[tool.dunderstory.exceptions]]\nrule="cognitive"\nsubject="*.py"\nreason="SECRET_REASON"\n',
    )
    tree.write("main.py", DEEP + "\ndef _wrapper(): return evaluate(3)\n")
    tree.commit()
    output = run("health", tree.root, "--fail-on", "elevated", "-f", "json")
    assert "SECRET_REASON" not in output
    assert {f["priority"] for f in json.loads(output)["findings"]} == {"candidate"}
    assert "SECRET_REASON" not in run("report", tree.root)


def test_partial_results_and_missing_base_are_explicit(tmp_path):
    (tmp_path / "ok.py").write_text(SIMPLE)
    (tmp_path / "broken.py").write_text("def broken(:\n")
    result = data("health", tmp_path)
    assert (result["filesParsed"], result["filesSeen"]) == (1, 2)
    assert data("health", tmp_path, "--fail-on", "high", code=2)["gate"]["status"] == "incomplete"
    run("diff", tmp_path, code=2)
    (tmp_path / "ok.py").unlink()
    run("health", tmp_path, code=2)


def test_ambiguous_layers_do_not_resolve_prior_violations_and_file_scope_is_consistent(tree):
    tree.write(
        "pyproject.toml",
        """
[tool.dunderstory.layers]
ui=["client.py", "alias.py"]
data=["server.py"]
overlap=["alias.py"]
[[tool.dunderstory.dependencies]]
from="ui"
to="data"
allow=false
""",
    )
    tree.write("server.py", SIMPLE)
    source = tree.write("client.py", "import server\n")
    tree.commit()
    for fmt in ("text", "markdown", "json"):
        for name, status in (("server.py", 0), ("client.py", 1)):
            output = run(
                "health", tree.root, "--file", name, "--fail-on", "high", "--format", fmt, code=status
            )
            assert ("Dependency rule violation" in output) == bool(status)
    source.rename(tree.root / "alias.py")
    result = data("diff", tree.root, "--fail-on", "high", code=2)
    assert [f["category"] for f in result["findings"] if f["rule"] == "dependency"] == ["Uncertain"]


@pytest.mark.parametrize("status", ["missing", "stale", "unverified", "verified"])
def test_configured_coverage_gates_require_fresh_evidence(tmp_path, status):
    (tmp_path / "main.py").write_text(SIMPLE)
    config = tmp_path / "pyproject.toml"
    config.write_text(
        '[tool.dunderstory]\ncoveragePath="coverage.json"\n[tool.dunderstory.thresholds]\ncoverage=[90,80]\n'
    )
    files = {}
    if status != "missing":
        entry = {"executed_lines": [], "missing_lines": [1, 2]}
        if status != "unverified":
            entry["source_sha256"] = (
                Project.open(tmp_path).capture()["digests"]["main.py"] if status == "verified" else "stale"
            )
        files["main.py"] = entry
    (tmp_path / "coverage.json").write_text(json.dumps({"files": files}))
    code = 1 if status == "verified" else 2
    result = data("health", tmp_path, "--fail-on", "high", code=code)
    assert result["gate"]["status"] == ("failed" if status == "verified" else "incomplete")
