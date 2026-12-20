import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

RUNNER = Path(__file__).resolve().parents[2] / "python" / "runner.py"
spec = importlib.util.spec_from_file_location("runner", RUNNER)
assert spec and spec.loader
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def write(root, name, text):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def test_static_structure_and_stable_identity(tmp_path):
    root = tmp_path / "shop"
    root.mkdir()
    sentinel = tmp_path / "sentinel"
    write(
        root,
        "__init__.py",
        f"open({str(sentinel)!r}, 'w').write('bad')\nfrom .orders import Order\n",
    )
    orders = write(
        root,
        "orders.py",
        '''import a.b as alias
from .pricing import price as cost
class Order:
    """An order."""
    total_value: int = 1
    @property
    def value(self) -> int:
        """Value."""
        return 1
    def total(self, amount: int = 1) -> int:
        return amount

def _tiny(): pass
''',
    )
    write(root, "nested/__init__.py", "flag = True\n")
    write(root, "nested/child.py", "def child(): pass\n")
    result = runner.scan(root)
    by_name = {n["qualifiedName"]: n for n in result["nodes"]}
    assert not sentinel.exists()
    assert result["filesSeen"] == result["filesParsed"] == 4
    assert by_name["shop"]["kind"] == "package"
    assert by_name["shop.orders.Order"]["kind"] == "class"
    assert [a["name"] for a in by_name["shop.orders.Order"]["attributes"]] == [
        "total_value",
        "value",
    ]
    assert (
        by_name["shop.orders.Order.total"]["signature"]
        == "total(amount: int = 1) -> int"
    )
    assert not by_name["shop.orders._tiny"]["public"]
    assert by_name["shop.orders"]["imports"] == [
        "import a.b as alias",
        "from .pricing import price as cost",
    ]
    assert not any(n["name"] == "alias" for n in result["nodes"])
    ids = {n["qualifiedName"]: n["id"] for n in result["nodes"]}
    orders.write_text("\n" + orders.read_text(), encoding="utf-8")
    assert ids == {n["qualifiedName"]: n["id"] for n in runner.scan(root)["nodes"]}


def test_partial_failure_exclusions_and_empty(tmp_path):
    write(tmp_path, "pkg/__init__.py", "def broken(:\n")
    write(tmp_path, "pkg/good.py", "def usable(): pass\n")
    write(tmp_path, "bad.py", "def bad(:\n")
    write(tmp_path, "env/pyvenv.cfg", "")
    write(tmp_path, "env/hidden.py", "pass")
    write(tmp_path, "node_modules/hidden.py", "pass")
    write(tmp_path, "invalid.py", "# coding: utf-8\n").write_bytes(
        b"# coding: utf-8\n\xff"
    )
    try:
        os.symlink(tmp_path / "pkg", tmp_path / "link")
    except OSError:
        pass
    result = runner.scan(tmp_path)
    assert result["filesSeen"] == 4
    assert result["filesParsed"] == 1
    assert {i["code"] for i in result["issues"]} == {"syntax", "encoding"}
    assert any(n["name"] == "usable" for n in result["nodes"])
    assert not any(n["name"] == "link" for n in result["nodes"])
    empty = tmp_path / "empty"
    empty.mkdir()
    assert runner.scan(empty)["filesSeen"] == 0


def test_runner_isolation_and_fatal(tmp_path):
    vendor = RUNNER.parent.parent / "dist/python/vendor/griffe"
    if not vendor.is_dir():
        pytest.fail("Run npm run build to stage the Griffe library")
    write(tmp_path, "bad.py", "def broken(:\n")
    proc = subprocess.run(
        [sys.executable, "-I", "-S", str(RUNNER)],
        input=json.dumps({"v": 1, "root": str(tmp_path)}),
        text=True,
        capture_output=True,
        encoding="utf-8",
    )
    assert proc.returncode != 0
    error = json.loads(proc.stdout)["error"]
    assert error["code"] == "scan_failed"
    assert "bad.py" in error["message"]
    write(tmp_path, "ok.py", "def safe(): pass\n")
    proc = subprocess.run(
        [sys.executable, "-I", "-S", str(RUNNER)],
        input=json.dumps({"v": 1, "root": str(tmp_path)}),
        text=True,
        capture_output=True,
        encoding="utf-8",
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)["filesParsed"] == 1


def test_shared_fixture_matches_contract():
    import jsonschema

    repo = RUNNER.parents[1]
    root = repo / "fixtures/shop-project/src/shop"
    actual = runner.scan(root)
    schema = json.loads((repo / "contract/v1.schema.json").read_text())
    jsonschema.validate(actual, schema)
    expected = json.loads((repo / "fixtures/snapshot.json").read_text())
    assert (actual["filesSeen"], actual["filesParsed"], actual["issues"]) == (
        expected["filesSeen"],
        expected["filesParsed"],
        expected["issues"],
    )
    by_name = {node["qualifiedName"]: node for node in actual["nodes"]}
    assert set(by_name) == {node["qualifiedName"] for node in expected["nodes"]}
    for node in expected["nodes"]:
        for field in ("kind", "name", "public", "source", "signature", "doc", "bases"):
            if field in node:
                assert by_name[node["qualifiedName"]].get(field) == node[field]
        assert all(
            attribute in by_name[node["qualifiedName"]]["attributes"]
            for attribute in node["attributes"]
        )
    assert not (root / "EXECUTED").exists()


def test_limits_and_selected_virtual_environment(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "MAX_FILE", 20)
    write(tmp_path, "large.py", "#" * 21)
    write(tmp_path, "small.py", "x = 1\n")
    result = runner.scan(tmp_path)
    assert result["filesSeen"] == 2
    assert result["filesParsed"] == 1
    assert result["issues"][0]["code"] == "limit"
    venv = tmp_path / "environment"
    write(venv, "pyvenv.cfg", "")
    write(venv, "inside.py", "pass")
    assert runner.scan(venv)["filesSeen"] == 0
