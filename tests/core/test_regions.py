"""Regression examples for structural candidates on real Python source."""

from dunderstory.project import Project


def _health(tree):
    return Project.open(tree.root).analyze()["health"]


def _values(health, name):
    (node,) = [n for n in health["point"]["snapshot"]["nodes"] if n["qualifiedName"] == name]
    return health["values"][node["id"]]


def _statements(start, stop):
    return "".join(f"value_{i} = calculate(x, y, {i})\n" for i in range(start, stop))


def test_import_only_guards_and_logging_do_not_create_clone_windows(tree):
    preamble = """from __future__ import annotations
import logging
from typing import TYPE_CHECKING as checking
from pkg.base import Plot
from pkg.registry import register
from pkg.results import metrics_table
from pkg.utils import model_labels, note_on_plotly
from pkg.requirements import PlotRequirement
if checking:
    import pandas as pd
    from pkg.results import ExperimentResult
logger = logging.getLogger(__name__)
"""
    for name in ("one", "two"):
        tree.write(f"src/pkg/{name}.py", preamble + _statements(0, 5) + f"def {name}(): pass\n")
    health = _health(tree)
    assert not [f for f in health["findings"] if f["rule"] == "duplication"]
    assert _values(health, "pkg.one")["duplication"] == 0


def test_statement_windows_do_not_bridge_an_import(tree):
    for name in ("one", "two"):
        tree.write(f"{name}.py", _statements(0, 4) + "import other\n" + _statements(4, 8))
    assert not [f for f in _health(tree)["findings"] if f["rule"] == "duplication"]


def _assert_region(finding, start, end):
    assert finding["locations"] == [
        {"path": name + ".py", "startLine": start + i, "endLine": end + i}
        for i, name in enumerate(("a", "b", "c"))
    ]
    assert finding["source"] == finding["locations"][0]
    assert finding["evidenceValues"]["occurrences"] == 3


def test_overlapping_windows_merge_all_locations_and_keep_separate_regions(tree):
    for offset, name in enumerate(("a", "b", "c")):
        tree.write(f"{name}.py", "\n" * offset + _statements(0, 10) + f"run_{name}()\n" + _statements(10, 17))
    health = _health(tree)
    first, second = [f for f in health["findings"] if f["rule"] == "duplication"]
    _assert_region(first, 1, 10)
    _assert_region(second, 12, 18)
    assert _values(health, "a")["duplication"] == 17
    assert health["values"][health["point"]["snapshot"]["rootId"]]["duplication"] == 51


def test_same_file_and_shifted_copies_keep_distinct_location_sets(tree):
    tree.write("a.py", _statements(0, 8) + "divider()\n" + _statements(0, 8))
    tree.write("b.py", _statements(0, 8))
    tree.write("c.py", _statements(0, 6))
    health = _health(tree)
    groups = [f["locations"] for f in health["findings"] if f["rule"] == "duplication"]
    assert [[(s["path"], s["startLine"], s["endLine"]) for s in group] for group in groups] == [
        [("a.py", 1, 6), ("a.py", 10, 15), ("b.py", 1, 6), ("c.py", 1, 6)],
        [("a.py", 2, 8), ("a.py", 11, 17), ("b.py", 2, 8)],
    ]
    assert _values(health, "a")["duplication"] == 16


def test_cohesion_connects_shared_helpers_and_fields_transitively(tree):
    tree.write(
        "work.py",
        """class Tracker:
    def __init__(self, project, name):
        self.project = project
        self.name = name
    def trial(self, number):
        return self._run(f"trial{number}")
    def final(self):
        return self._run("final")
    def _run(self, suffix):
        return f"{self.project}/{self.name}_{suffix}"
    def project_name(self):
        return self.project
    @staticmethod
    def utility(value): return value

class Disjoint:
    def a(self): return self.x
    def b(self): return self.y
    def c(self): return self.z
""",
    )
    health = _health(tree)
    assert _values(health, "work.Tracker")["cohesion"] == 100
    assert _values(health, "work.Disjoint")["cohesion"] == 0
    (finding,) = [f for f in health["findings"] if f["rule"] == "cohesion"]
    assert finding["evidenceValues"]["components"] == 3
    assert finding["evidenceValues"]["connectedPairs"] == 0


def test_dataclass_properties_do_not_count_as_disconnected_methods(tree):
    tree.write(
        "model.py",
        """from dataclasses import dataclass
@dataclass
class Entry:
    width: int
    path: str
    uid: str
    @property
    def shape(self): return (self.width,)
    @property
    def filename(self): return self.path.split("/")[-1]
    @property
    def digest(self): return self.uid.lower()
""",
    )
    health = _health(tree)
    assert "cohesion" not in _values(health, "model.Entry")
    assert not any(item["rule"] == "cohesion" for item in health["findings"])
