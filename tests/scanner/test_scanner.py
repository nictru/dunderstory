import json
import os
from pathlib import Path

import pytest

from dunderstory import scanner as runner
from dunderstory.project import Project


def snapshot(root):
    return Project.open(root).capture()["snapshot"]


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
    result = snapshot(root)
    by_name = {n["qualifiedName"]: n for n in result["nodes"]}
    assert not sentinel.exists()
    assert result["filesSeen"] == result["filesParsed"] == 4
    assert by_name["shop"]["kind"] == "package"
    assert by_name["shop.orders.Order"]["kind"] == "class"
    assert [a["name"] for a in by_name["shop.orders.Order"]["attributes"]] == [
        "total_value",
        "value",
    ]
    assert by_name["shop.orders.Order.total"]["signature"] == "total(amount: int = 1) -> int"
    assert not by_name["shop.orders._tiny"]["public"]
    assert by_name["shop.orders"]["imports"] == [
        "import a.b as alias",
        "from .pricing import price as cost",
    ]
    assert not any(n["name"] == "alias" for n in result["nodes"])
    ids = {n["qualifiedName"]: n["id"] for n in result["nodes"]}
    orders.write_text("\n" + orders.read_text(), encoding="utf-8")
    assert ids == {n["qualifiedName"]: n["id"] for n in snapshot(root)["nodes"]}


def test_partial_failure_exclusions_and_empty(tmp_path):
    write(tmp_path, "pkg/__init__.py", "def broken(:\n")
    write(tmp_path, "pkg/good.py", "def usable(): pass\n")
    write(tmp_path, "bad.py", "def bad(:\n")
    write(tmp_path, "env/pyvenv.cfg", "")
    write(tmp_path, "env/hidden.py", "pass")
    write(tmp_path, "node_modules/hidden.py", "pass")
    write(tmp_path, "invalid.py", "# coding: utf-8\n").write_bytes(b"# coding: utf-8\n\xff")
    try:
        os.symlink(tmp_path / "pkg", tmp_path / "link")
    except OSError:
        pass
    result = snapshot(tmp_path)
    assert result["filesSeen"] == 4
    assert result["filesParsed"] == 1
    assert {i["code"] for i in result["issues"]} == {"syntax", "encoding"}
    assert any(n["name"] == "usable" for n in result["nodes"])
    assert not any(n["name"] == "link" for n in result["nodes"])
    empty = tmp_path / "empty"
    empty.mkdir()
    assert snapshot(empty)["filesSeen"] == 0


def test_runner_isolation_and_fatal(tmp_path):
    write(tmp_path, "bad.py", "def broken(:\n")
    with pytest.raises(runner.ScanError, match="bad.py"):
        snapshot(tmp_path)
    write(tmp_path, "ok.py", "def safe(): pass\n")
    assert snapshot(tmp_path)["filesParsed"] == 1


def test_shared_fixture_matches_contract():
    import jsonschema

    repo = Path(__file__).resolve().parents[2]
    root = repo / "fixtures/shop-project/src/shop"
    actual = snapshot(root)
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
            attribute in by_name[node["qualifiedName"]]["attributes"] for attribute in node["attributes"]
        )
    assert not (root / "EXECUTED").exists()


def test_limits_and_selected_virtual_environment(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "MAX_FILE", 20)
    write(tmp_path, "large.py", "#" * 21)
    write(tmp_path, "small.py", "x = 1\n")
    result = snapshot(tmp_path)
    assert result["filesSeen"] == 2
    assert result["filesParsed"] == 1
    assert result["issues"][0]["code"] == "limit"
    venv = tmp_path / "environment"
    write(venv, "pyvenv.cfg", "")
    write(venv, "inside.py", "pass")
    assert snapshot(venv)["filesSeen"] == 0
