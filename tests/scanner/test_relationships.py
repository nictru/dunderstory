import textwrap

from dunderstory.project import Project


def relationships(root, files):
    for name, code in files.items():
        code = textwrap.dedent(code).lstrip()
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(code, encoding="utf-8")
    snapshot = Project.open(root).capture()["snapshot"]
    assert snapshot["issues"] == []
    names = {node["id"]: node["qualifiedName"] for node in snapshot["nodes"]}
    resolved = {
        (names[edge["source"]], names[edge["target"]], edge["kind"]): edge["line"]
        for edge in snapshot["relationships"]
    }
    assert len(resolved) == len(snapshot["relationships"])
    return resolved


def test_src_layout_package_reexports_relative_imports_and_aliases(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "src/shop/__init__.py": "from .accounts import Account as Customer\nfrom . import helpers",
            "src/shop/accounts.py": "class Account: pass",
            "src/shop/helpers.py": "def clean(): pass",
            "src/shop/report/__init__.py": "",
            "src/shop/report/export.py": """
                from .. import Customer
                from shop import helpers as tools
                import shop.accounts
                from ....shop import helpers as missing
                import other.accounts as foreign
                def export() -> 'Customer':
                    tools.clean()
                    shop.accounts.Account()
                    foreign.Account()
                    missing.clean()
                    return Customer()
            """,
            "src/admin/accounts.py": "class Account: pass",
        },
    )
    assert edges == {
        ("shop", "shop.accounts", "import"): 1,
        ("shop", "shop.helpers", "import"): 2,
        ("shop.report.export", "shop", "import"): 1,
        ("shop.report.export", "shop.helpers", "import"): 2,
        ("shop.report.export", "shop.accounts", "import"): 3,
        ("shop.report.export.export", "shop.accounts.Account", "type"): 6,
        ("shop.report.export.export", "shop.helpers.clean", "call"): 7,
        ("shop.report.export.export", "shop.accounts.Account", "call"): 8,
    }


def test_direct_relationships_types_construction_receivers_and_recursion(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "core.py": """
                class Base:
                    def work(self): pass
                class Info: pass
                def helper(): pass
            """,
            "main.py": """
                from typing import Annotated, Literal as Lit
                from core import Base as Parent, Info, helper as run
                @decorate
                class Child(Parent):
                    field: Annotated['Info | None', 'Parent']
                    unrelated: Lit['Parent']
                    def method(self, item: list['Info']) -> 'Child':
                        self.method(item)
                        run()
                        run()
                        base: Parent = Parent()
                        base.work()
                        Parent().work()
                        self.base = Parent()
                        self.base.work()
                        return Child
            """,
        },
    )
    assert edges == {
        ("main", "core", "import"): 2,
        ("main.Child", "core.Base", "inherit"): 4,
        ("main.Child", "core.Info", "type"): 5,
        ("main.Child.method", "core.Info", "type"): 7,
        ("main.Child.method", "main.Child", "type"): 7,
        ("main.Child.method", "main.Child.method", "call"): 8,
        ("main.Child.method", "core.helper", "call"): 9,
        ("main.Child.method", "core.Base", "type"): 11,
        ("main.Child.method", "core.Base", "call"): 11,
        ("main.Child.method", "core.Base.work", "call"): 12,
        ("main.Child.method", "main.Child", "use"): 16,
    }


def test_shadowed_or_dynamic_calls_and_import_name_collisions(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "library/api.py": "class Worker:\n    def run(self): pass\n\ndef task(): pass",
            "library/other.py": "def task(): pass",
            "shadow.py": """
                from outside.api import task as external
                from library.api import task, Worker
                import library.api
                def calls(task, dynamic):
                    task()
                    external()
                    library.other.task()
                    dynamic().run()
                    instance = Worker()
                    instance.run = dynamic
                    instance.run()
                def local():
                    task()
                    task = lambda: None
                def replaced():
                    instance = Worker()
                    instance = unknown()
                    instance.run()
                def qualified():
                    library.api.task()
                def nested():
                    def hidden():
                        from library import other
                        other.task()
            """,
        },
    )
    assert edges == {
        ("shadow", "library.api", "import"): 2,
        ("shadow", "library.other", "import"): 23,
        ("shadow.calls", "library.api.Worker", "call"): 9,
        ("shadow.replaced", "library.api.Worker", "call"): 16,
        ("shadow.qualified", "library.api.task", "call"): 20,
        ("shadow.nested", "library.other.task", "call"): 24,
    }


def test_selected_package_imports_cycles_and_top_level_calls(tmp_path):
    edges = relationships(
        tmp_path / "shop",
        {
            "__init__.py": "from . import records as data",
            "records.py": """
                from shop import operations
                def store():
                    return operations.prepare()
            """,
            "operations.py": """
                import shop.records as records
                def prepare():
                    return records.store()
                prepare()
                class Report:
                    data = prepare()
            """,
        },
    )
    assert edges == {
        ("shop", "shop.records", "import"): 1,
        ("shop.records", "shop.operations", "import"): 1,
        ("shop.records.store", "shop.operations.prepare", "call"): 3,
        ("shop.operations", "shop.records", "import"): 1,
        ("shop.operations.prepare", "shop.records.store", "call"): 3,
        ("shop.operations", "shop.operations.prepare", "call"): 4,
        ("shop.operations.Report", "shop.operations.prepare", "call"): 6,
    }


def test_type_checking_aliases_only_resolve_in_annotations(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "model.py": "class Model: pass",
            "user.py": """
                from typing import TYPE_CHECKING as checking
                if checking:
                    from model import Model as Input
                def process(item: 'Input') -> Input:
                    return Input()
            """,
        },
    )
    assert edges == {
        ("user", "model", "import"): 3,
        ("user.process", "model.Model", "type"): 4,
    }


def test_suppresses_ambiguous_module_names(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "model.py": "class Model: pass",
            "src/model.py": "class Model: pass",
            "user.py": """
                from model import Model
                def process(item: 'Model'):
                    return Model()
            """,
        },
    )
    assert edges == {}


def test_explicit_self_import_and_relative_import_in_renamed_package(tmp_path):
    edges = relationships(
        tmp_path / "renamed package",
        {
            "__init__.py": "from .helper import helper",
            "helper.py": "def helper(): pass",
            "user.py": "from .helper import helper\nhelper()",
        },
    )
    assert ("renamed package.user", "renamed package.helper.helper", "call") in edges
    assert relationships(tmp_path / "plain", {"module.py": "import module"}) == {
        ("module", "module", "import"): 1
    }


def test_nested_calls_and_values_keep_the_enclosing_owner_and_lexical_shadowing(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "refs.py": """
                def _called(v): return v
                def _callback(v): return v
                def _key(v): return v
                def _shadow(v): return v
                def _iter(): return []
                def _filter(v): return v
                def outer(values):
                    with context():
                        async def inner(_shadow):
                            return _called(_shadow())
                    return sorted(map(_callback, values), key=_key)
                def consume():
                    return {_called(v) for _shadow in _iter() for v in _shadow() if _filter(v)}
                def deferred():
                    return lambda _shadow: _called(_shadow())
            """,
        },
    )
    assert edges == {
        ("refs.outer", "refs._called", "call"): 10,
        ("refs.outer", "refs._callback", "use"): 11,
        ("refs.outer", "refs._key", "use"): 11,
        ("refs.consume", "refs._iter", "call"): 13,
        ("refs.consume", "refs._called", "call"): 13,
        ("refs.consume", "refs._filter", "call"): 13,
        ("refs.deferred", "refs._called", "call"): 15,
    }


def test_nested_receivers_and_value_edges_dont_double_count_calls(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "a.py": """
        class Client:
            def _go(self): pass
            def start(self):
                def inner():
                    return self._go()
                register(self._go)
                return inner
        def run():
            return Client()._go()
    """
        },
    )
    assert edges == {
        ("a.Client.start", "a.Client._go", "call"): 5,
        ("a.Client.start", "a.Client._go", "use"): 6,
        ("a.run", "a.Client", "call"): 9,
        ("a.run", "a.Client._go", "call"): 9,
    }


def test_nested_classes_globals_and_shadowed_method_references(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "refs.py": """
        def _global(): pass
        def _inside(): pass
        def _decorate(cls): return cls
        def outer(_global):
            @_decorate
            class Inner:
                def run(self): return _inside()
            def inner():
                global _global
                return _global()
            return Inner, inner
        class Client:
            def _hook(self): pass
            def callbacks(self, handlers):
                self._hook = handlers[0]
                def replaced(): self._hook()
                return replaced
            def shadowed(self, handlers):
                return [self._hook() for self._hook in handlers]
    """
        },
    )
    assert edges == {
        ("refs.outer", "refs._global", "call"): 10,
        ("refs.outer", "refs._inside", "call"): 7,
        ("refs.outer", "refs._decorate", "use"): 5,
    }


def test_imported_guard_is_evaluated_at_the_point_of_use(tmp_path):
    edges = relationships(
        tmp_path,
        {
            "a.py": """
            from z import tc
            if tc:
                from model import Data
            def run(item: 'Data'): return item
        """,
            "model.py": "class Data: pass",
            "z.py": "from typing import TYPE_CHECKING as tc",
        },
    )
    assert ("a.run", "model.Data", "type") in edges
