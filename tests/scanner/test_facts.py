import json
from pathlib import Path

import pytest

from dunderstory.scanner import ScanError, analyze_files


def test_admitted_bytes_are_used_instead_of_disk(tmp_path: Path) -> None:
    (tmp_path / "a.py").write_text("raise RuntimeError('disk')\n")
    result = analyze_files(
        tmp_path,
        {"a.py": b"def run(x):\n    if x and x > 1:\n        return 2\n    return 0\n"},
    )
    data = result
    node = next(n for n in data["snapshot"]["nodes"] if n["name"] == "run")
    assert data["facts"][node["id"]]["decisions"] == 3
    assert data["facts"][node["id"]]["parameters"] == 1
    assert "RuntimeError" not in str(data)


def test_rejects_escape_and_recovers_bad_file(tmp_path: Path) -> None:
    with pytest.raises(ScanError):
        analyze_files(tmp_path, {"../x.py": b"pass"})
    result = analyze_files(tmp_path, {"bad.py": b"def broken(:", "good.py": b"def good():\n    pass\n"})
    data = result
    assert data["snapshot"]["filesParsed"] == 1
    assert any(issue["path"] == "bad.py" for issue in data["snapshot"]["issues"])


def test_move_fingerprint_ignores_name_and_docstring(tmp_path: Path) -> None:
    first = analyze_files(
        tmp_path,
        {"a.py": b'def first(x):\n    """Old documentation."""\n    return x + 1\n'},
    )
    second = analyze_files(
        tmp_path,
        {"b.py": b'def renamed(x):\n    """New documentation."""\n    return x + 1\n'},
    )
    outputs = [first, second]
    fingerprints = []
    for data in outputs:
        node = next(n for n in data["snapshot"]["nodes"] if n["kind"] == "function")
        fingerprints.append(data["facts"][node["id"]]["fingerprint"])
    assert fingerprints[0] == fingerprints[1]


def test_clone_renames_locals_but_preserves_external_calls_and_literals(
    tmp_path: Path,
) -> None:
    code = b"""def one(a):
    local = a + 1
    result = external(local)
    return result

def two(b):
    other = b + 1
    value = external(other)
    return value

def three(b):
    other = b + 2
    value = external(other)
    return value
"""
    data = analyze_files(tmp_path, {"a.py": code})
    found = {n["name"]: data["facts"][n["id"]] for n in data["snapshot"]["nodes"] if n["kind"] == "function"}
    assert found["one"]["cloneHash"] == found["two"]["cloneHash"]
    assert found["one"]["cloneHash"] != found["three"]["cloneHash"]
    assert found["one"]["exactCloneHash"] != found["two"]["exactCloneHash"]
    assert found["one"]["blocks"][0]["hash"] == found["two"]["blocks"][0]["hash"]


def test_method_fields_exclude_calls_and_other_scopes(tmp_path: Path) -> None:
    code = b"""class Thing:
    def use(self):
        self.call()
        self.field += 1
        def inner():
            return self.hidden
        return self.field
    @staticmethod
    def static(value):
        return value.field
"""
    data = analyze_files(tmp_path, {"a.py": code})
    found = {n["name"]: data["facts"][n["id"]] for n in data["snapshot"]["nodes"] if n["kind"] == "method"}
    assert len(found["use"]["fields"]) == 1
    assert found["static"]["fields"] == []


def test_elif_and_nested_else_have_distinct_depth(tmp_path: Path) -> None:
    code = b"""def flat(x):
    if x == 1:
        return 1
    elif x == 2:
        return 2
    return 0

def nested(x):
    if x == 1:
        return 1
    else:
        if x == 2:
            return 2
    return 0
"""
    data = analyze_files(tmp_path, {"a.py": code})
    found = {n["name"]: data["facts"][n["id"]] for n in data["snapshot"]["nodes"] if n["kind"] == "function"}
    assert found["flat"]["nesting"] == 1
    assert found["nested"]["nesting"] == 2
    assert found["flat"]["decisions"] == found["nested"]["decisions"] == 3


def test_consumer_facts_have_statement_tokens_and_safe_parameter_shapes(
    tmp_path: Path,
) -> None:
    code = b"""class Example:
    def method(self, first, /, second=42, *extra, required, named="secret", **others):
        self.left = first
        self.right = second
        self.third = required
        self.fourth = named
        self.fifth = extra
        return self.left
    @classmethod
    def factory(cls):
        return cls()
    @staticmethod
    def utility(value):
        return value
"""
    data = analyze_files(tmp_path, {"a.py": code})
    found = {n["name"]: data["facts"][n["id"]] for n in data["snapshot"]["nodes"] if n["kind"] == "method"}
    fact = found["method"]
    assert fact["instance"] is True
    assert found["factory"]["instance"] is False
    assert found["utility"]["instance"] is False
    assert len(fact["blocks"]) == 6
    assert all(block["tokens"] > 0 and len(block["hash"]) == 64 for block in fact["blocks"])
    assert len(fact["shingles"]) == 4
    assert len(fact["exactCloneHash"]) == 64
    shapes = fact["parametersShape"]
    assert [p["kind"] for p in shapes] == [
        "positional_only",
        "positional",
        "vararg",
        "keyword_only",
        "keyword_only",
        "kwarg",
    ]
    assert [p["required"] for p in shapes] == [True, False, False, True, False, False]
    assert all(len(p["name"]) == 64 for p in shapes)
    assert "secret" not in json.dumps(fact)


def test_native_complexipy_matches_decorated_ranges_and_never_exports_source(tmp_path):
    data = analyze_files(
        tmp_path,
        {
            "a.py": b"class C:\n @staticmethod\n def f(x):\n  if x:\n   if x > 1:\n    if x > 2: return True\n  return False\n# private source marker",
            "b.py": b"class C:\n @staticmethod\n def f(x): return x\n",
        },
    )
    methods = [n for n in data["snapshot"]["nodes"] if n["kind"] == "method"]
    assert [n["complexity"]["score"] for n in methods] == [6, 0]
    assert methods[0]["complexity"]["lines"] == [
        {"line": 4, "points": 1},
        {"line": 5, "points": 2},
        {"line": 6, "points": 3},
    ]
    assert "sources" not in data and "private source marker" not in json.dumps(data)


def test_complexipy_failure_does_not_lose_structure(tmp_path, monkeypatch):
    def fail(*args, **kwargs):
        raise ValueError("cannot score")

    monkeypatch.setattr("dunderstory.scanner.code_complexity", fail)
    output = analyze_files(tmp_path, {"a.py": b"def f(): pass\n"})
    assert output["snapshot"]["issues"][0]["code"] == "complexity"
    assert output["snapshot"]["nodes"][-1]["name"] == "f"


def test_only_explicit_complexipy_suppressions_are_marked(tmp_path):
    result = analyze_files(
        tmp_path,
        {
            "a.py": b"""def real(): return '# complexipy: ignore'
@wrap
def decorated(x):  # complexipy: ignore
    if x: return x
def live(): return None
""",
            "b.py": b"# complexipy: ignore\ndef ignored(): pass\ndef skipped(): pass\n",
        },
    )
    functions = {n["name"]: n for n in result["snapshot"]["nodes"] if n["kind"] == "function"}
    assert {k for k, n in functions.items() if n.get("complexitySuppression")} == {"decorated", "ignored"}
    assert {k for k, n in functions.items() if "complexity" in n} == {"live", "real", "skipped"}
