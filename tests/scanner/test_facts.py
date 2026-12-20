import json
import struct
import subprocess
import sys
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[2] / "python" / "runner.py"


def framed(root: Path, files: dict[str, bytes]) -> subprocess.CompletedProcess[bytes]:
    header = json.dumps(
        {
            "root": str(root),
            "files": [{"path": p, "size": len(b)} for p, b in files.items()],
        }
    ).encode()
    return subprocess.run(
        [sys.executable, "-I", "-S", str(RUNNER), "--framed"],
        input=struct.pack(">I", len(header)) + header + b"".join(files.values()),
        capture_output=True,
    )


def test_admitted_bytes_are_used_instead_of_disk(tmp_path: Path) -> None:
    (tmp_path / "a.py").write_text("raise RuntimeError('disk')\n")
    result = framed(
        tmp_path,
        {"a.py": b"def run(x):\n    if x and x > 1:\n        return 2\n    return 0\n"},
    )
    assert result.returncode == 0, result.stdout
    data = json.loads(result.stdout)
    node = next(n for n in data["snapshot"]["nodes"] if n["name"] == "run")
    assert data["facts"][node["id"]]["decisions"] == 3
    assert data["facts"][node["id"]]["parameters"] == 1
    assert "RuntimeError" not in str(data)


def test_rejects_escape_and_recovers_bad_file(tmp_path: Path) -> None:
    assert framed(tmp_path, {"../x.py": b"pass"}).returncode != 0
    result = framed(
        tmp_path, {"bad.py": b"def broken(:", "good.py": b"def good():\n    pass\n"}
    )
    assert result.returncode == 0
    data = json.loads(result.stdout)
    assert data["snapshot"]["filesParsed"] == 1
    assert any(issue["path"] == "bad.py" for issue in data["snapshot"]["issues"])


def test_move_fingerprint_ignores_name_and_docstring(tmp_path: Path) -> None:
    first = framed(
        tmp_path,
        {"a.py": b'def first(x):\n    """Old documentation."""\n    return x + 1\n'},
    )
    second = framed(
        tmp_path,
        {"b.py": b'def renamed(x):\n    """New documentation."""\n    return x + 1\n'},
    )
    outputs = [json.loads(p.stdout) for p in (first, second)]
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
    data = json.loads(framed(tmp_path, {"a.py": code}).stdout)
    found = {
        n["name"]: data["facts"][n["id"]]
        for n in data["snapshot"]["nodes"]
        if n["kind"] == "function"
    }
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
    data = json.loads(framed(tmp_path, {"a.py": code}).stdout)
    found = {
        n["name"]: data["facts"][n["id"]]
        for n in data["snapshot"]["nodes"]
        if n["kind"] == "method"
    }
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
    data = json.loads(framed(tmp_path, {"a.py": code}).stdout)
    found = {
        n["name"]: data["facts"][n["id"]]
        for n in data["snapshot"]["nodes"]
        if n["kind"] == "function"
    }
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
    data = json.loads(framed(tmp_path, {"a.py": code}).stdout)
    found = {
        n["name"]: data["facts"][n["id"]]
        for n in data["snapshot"]["nodes"]
        if n["kind"] == "method"
    }
    fact = found["method"]
    assert fact["instance"] is True
    assert found["factory"]["instance"] is False
    assert found["utility"]["instance"] is False
    assert len(fact["blocks"]) == 6
    assert all(
        block["tokens"] > 0 and len(block["hash"]) == 64 for block in fact["blocks"]
    )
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
