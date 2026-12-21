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


def test_helpers_in_nested_expressions_and_callbacks_are_referenced(tree):
    tree.write(
        "src/pkg/refs.py",
        """def _list(v): return v
def _set(v): return v
def _gen(v): return v
def _dict(v): return v
def _key(v): return v
def _fn(v): return v
def _nested(v): return v
def _unused(v): return v

def public(values):
    def inner(v):
        return _nested(v)
    a = [_list(x) for x in values]
    b = {_set(x) for x in values}
    c = sum(_gen(x) for x in values)
    d = {x: _dict(x) for x in values}
    return sorted(map(_fn, values), key=_key), inner, a, b, c, d
""",
    )
    result = data("health", tree.root)
    subjects = {s["id"]: s["qualifiedName"] for s in result["subjects"]}
    assert [subjects[f["id"]] for f in result["findings"] if f["rule"] == "unused"] == ["pkg.refs._unused"]
    for target in ("_fn", "_key"):
        paths = data("impact", target, tree.root, "--kind", "use")["paths"]
        assert [path["name"] for path in paths] == ["pkg.refs.public"]


def test_referenced_base_hooks_protect_only_real_overrides(tree):
    tree.write(
        "base.py",
        """class Base:
    def run(self, x): return self._hook(x)
    def _hook(self, x): raise NotImplementedError
    def _unused(self, x): pass
class Intermediate(Base): pass
""",
    )
    tree.write(
        "impl.py",
        """from base import Intermediate as Parent
class Impl(Parent):
    def _hook(self, x): return x + 1
    def _unused(self, x): return x
class Other:
    def _hook(self, x): return x
""",
    )
    health = data("health", tree.root)
    names = {s["id"]: s["qualifiedName"] for s in health["subjects"]}
    assert {names[f["id"]] for f in health["findings"] if f["rule"] == "unused"} == {
        "base.Base._unused",
        "impl.Impl._unused",
        "impl.Other._hook",
    }
    # Possible dispatch is not a proven call to a specific implementation.
    assert data("impact", "Impl._hook", tree.root)["paths"] == []


@pytest.mark.parametrize(
    ("source", "context"),
    [
        ("from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import pkg.a", "type-only"),
        ("import typing as t\nif t.TYPE_CHECKING and enabled:\n    import pkg.a", "type-only"),
        (
            "from typing_extensions import TYPE_CHECKING as tc\nif not tc:\n    pass\nelse:\n    import pkg.a",
            "type-only",
        ),
        (
            "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import pkg.a\nTYPE_CHECKING = True",
            "type-only",
        ),
        (
            "def work():\n    from typing import TYPE_CHECKING\n    if TYPE_CHECKING:\n        import pkg.a",
            "type-only",
        ),
        ("def work():\n    from . import a", "deferred"),
        ("async def work():\n    if enabled:\n        import pkg.a", "deferred"),
        ("class Client:\n    def run(self):\n        import pkg.a", "deferred"),
    ],
)
def test_non_eager_imports_remain_visible_without_failing_cycles(tree, source, context):
    tree.write("src/pkg/__init__.py", "")
    tree.write("src/pkg/a.py", "import pkg.b\n")
    tree.write("src/pkg/b.py", source + "\n")
    result = data("health", tree.root, "--fail-on", "high")
    assert result["metrics"]["cycles"] == 0 and result["gate"]["status"] == "passed"
    paths = data("impact", "pkg.a", tree.root, "--kind", "import")["paths"]
    assert [(p["name"], p["via"][0]["importContext"]) for p in paths] == [("pkg.b", context)]


@pytest.mark.parametrize(
    "source",
    [
        "class Client:\n    import pkg.a",
        "if enabled:\n    import pkg.a",
        "TYPE_CHECKING = True\nif TYPE_CHECKING:\n    import pkg.a",
        "from typing import TYPE_CHECKING\nif not TYPE_CHECKING:\n    import pkg.a",
        "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import pkg.a\nimport pkg.a",
        "def work():\n    import pkg.a\nimport pkg.a",
    ],
)
def test_eager_import_evidence_wins_and_gate_still_fails(tree, source):
    tree.write("src/pkg/a.py", "import pkg.b\n")
    tree.write("src/pkg/b.py", source + "\n")
    result = data("health", tree.root, "--fail-on", "high", code=1)
    (cycle,) = [f for f in result["findings"] if f["rule"] == "cycle"]
    assert cycle["evidence"] == "pkg.a → pkg.b → pkg.a"
    assert cycle["locations"][1]["startLine"] == len(source.splitlines())


def test_src_layout_names_exceptions_and_ids_are_checkout_independent(tmp_path):
    ids = []
    for folder in ("my-proj", "my-proj-feature"):
        root = tmp_path / folder
        pkg = root / "src/pkg"
        pkg.mkdir(parents=True)
        (pkg / "__init__.py").write_text("")
        (pkg / "cycle_a.py").write_text("from .cycle_b import helper\nhelper()\n")
        (pkg / "cycle_b.py").write_text("import pkg.cycle_a\ndef helper(): pass\n")
        (root / "pyproject.toml").write_text(
            '[[tool.dunderstory.exceptions]]\nrule="cycle"\nsubject="pkg.cycle_a"\nreason="tracked"\n'
        )
        result = data("health", root, "--fail-on", "high")
        assert result["metrics"]["cycles"] == 1 and not result["findings"]
        query = data("impact", "pkg.cycle_b.helper", root)
        assert query["name"] == "pkg.cycle_b.helper" and query["paths"][0]["name"] == "pkg.cycle_a"
        ids.append([row["id"] for row in result["subjects"]])
    assert ids[0] == ids[1]


@pytest.fixture
def suppressed_tree(tree):
    tree.write("pyproject.toml", LIMITS)
    tree.write(
        "src/pkg/review.py",
        """def plain(x):
    return 1 if x else 0

def suppressed(x):  # complexipy: ignore
    return 1 if x else 0

class Worker:
    # complexipy: ignore
    def method(self): pass
""",
    )
    tree.commit()
    return tree


@pytest.mark.parametrize("command", ["health", "diff", "report"])
def test_suppressed_scores_are_explicit_and_omitted_from_totals(suppressed_tree, command):
    result = data(command, suppressed_tree.root, "--fail-on", "high")
    assert result["gate"]["status"] == "passed" and not result["gaps"]
    assert result["metrics"]["cognitive"] == result["metrics"]["total"] == 1
    functions = {row["qualifiedName"]: row for row in result["subjects"]}
    for name in ("pkg.review.suppressed", "pkg.review.Worker.method"):
        subject = functions[name]
        for metric in ("cognitive", "total"):
            assert metric not in subject["metrics"]
            assert subject["observations"][metric]["status"] == "suppressed"


@pytest.mark.parametrize(
    ("fmt", "location"), [("text", "src/pkg/review.py:4"), ("markdown", "src/pkg/review.py lines 4–5")]
)
def test_suppressions_are_named(suppressed_tree, fmt, location):
    output = run("health", suppressed_tree.root, "--format", fmt, "--fail-on", "high")
    assert "Suppressed cognitive complexity" in output
    assert "pkg.review.suppressed" in output and location in output


@pytest.mark.parametrize("command", ["health", "diff"])
def test_suppressions_do_not_block_unrelated_gates(suppressed_tree, command):
    suppressed_tree.write("other.py", DEEP)
    result = data(command, suppressed_tree.root, "--fail-on", "high", code=1)
    assert result["gate"]["status"] == "failed" and not result["gaps"]


def test_adding_ignore_does_not_fake_an_improvement_and_removing_it_exposes_debt(tree):
    tree.write("pyproject.toml", LIMITS)
    suppressed = DEEP.replace("def evaluate(x):", "def evaluate(x):  # complexipy: ignore")
    tree.write("src/pkg/calc.py", DEEP + "def other(): pass\n")
    tree.commit()
    tree.write("src/pkg/calc.py", suppressed + "def other(): pass\n")
    result = data("diff", tree.root, "--fail-on", "high")
    assert not {"cognitive", "total", "findings"}.intersection(result["delta"])
    assert not [row for row in result["findings"] if row["rule"] == "cognitive"]
    tree.commit()
    tree.write("src/pkg/calc.py", DEEP + "def other(): pass\n")
    result = data("diff", tree.root, "--fail-on", "high", code=1)
    assert [(f["rule"], f["category"]) for f in result["findings"]] == [("cognitive", "Regressions")]


def test_unmatched_scores_are_located_and_still_make_the_gate_incomplete(tree, monkeypatch):
    from types import SimpleNamespace

    tree.write("src/pkg/worker.py", "class Worker:\n    def run(self): pass\n")
    monkeypatch.setattr("dunderstory.scanner.code_complexity", lambda *a, **kw: SimpleNamespace(functions=[]))
    result = data("health", tree.root, "--fail-on", "high", code=2)
    assert result["gate"]["status"] == "incomplete"
    assert any("src/pkg/worker.py:2" in g and "pkg.worker.Worker.run" in g for g in result["gaps"])
    assert "src/pkg/worker.py:2" in run("health", tree.root)
    assert "pkg.worker.Worker.run" in run("report", tree.root)


def test_real_src_package_and_legacy_queries_and_exceptions(tree):
    tree.write("src/__init__.py", "")
    tree.write("src/work.py", DEEP)
    tree.write(
        "pyproject.toml",
        LIMITS
        + (
            '[[tool.dunderstory.exceptions]]\nrule="cognitive"\nsubject="project.src.work.evaluate"\n'
            'reason="existing local policy"\n'
        ),
    )
    assert not data("health", tree.root, "--fail-on", "high")["findings"]
    legacy_id = '["src/work.py","function",["project","src","work","evaluate"]]'
    for name in ("src.work.evaluate", "project.src.work.evaluate", legacy_id):
        assert data("impact", name, tree.root)["name"] == "src.work.evaluate"


def test_exception_for_importable_name_wins_over_legacy_checkout_prefix(tree):
    tree.write("work.py", "def _helper(): pass\n")
    tree.write("project/work.py", "def _helper(): pass\n")
    tree.write(
        "pyproject.toml",
        (
            '[[tool.dunderstory.exceptions]]\nrule="unused"\nsubject="project.work._helper"\n'
            'reason="only accept the package helper"\n'
        ),
    )
    result = data("health", tree.root)
    assert [f["source"]["path"] for f in result["findings"]] == ["work.py"]
    assert data("impact", "project.work._helper", tree.root)["name"] == "project.work._helper"


def test_inherited_hook_called_from_intermediate_class_counts_for_overrides(tree):
    tree.write("base.py", "class Base:\n    def _hook(self): pass\n")
    tree.write(
        "client.py",
        """from base import Base
class Middle(Base):
    def run(self): self._hook()
class Child(Middle):
    def _hook(self): return 1
""",
    )
    assert not [f for f in data("health", tree.root)["findings"] if f["rule"] == "unused"]
    assert data("impact", "Base._hook", tree.root)["paths"][0]["name"] == "client.Middle.run"


def test_stale_ignore_review_is_opt_in_and_never_gates(tree):
    tree.write("pyproject.toml", LIMITS)
    tree.write(
        "work.py",
        DEEP.replace("(x):", "(x):  # complexipy: ignore")
        + ("def simple(x):  # complexipy: ignore\n    return x\n"),
    )
    assert not data("health", tree.root, "--fail-on", "high")["findings"]
    tree.write("pyproject.toml", LIMITS + "[tool.dunderstory.enabledRules]\nstale-ignore = true\n")
    result = data("health", tree.root, "--fail-on", "high")
    assert result["gate"]["status"] == "passed" and not result["gaps"]
    assert "cognitive" not in result["metrics"] and "total" not in result["metrics"]
    (finding,) = result["findings"]
    assert finding["rule"] == "stale-ignore" and finding["priority"] == "candidate"
    assert finding["evidenceValues"] == {"scoreWithoutIgnore": 0, "warning": 1}
