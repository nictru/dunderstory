"""Resolve relationships between Python definitions without loading the project."""

from __future__ import annotations

import ast
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Any, TypeAlias

ModuleName: TypeAlias = tuple[str, ...]
Position: TypeAlias = tuple[int, int]
Definition: TypeAlias = ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef


@dataclass(frozen=True)
class Symbol:
    id: str
    kind: str
    instance: bool = False


@dataclass(frozen=True)
class ModuleRef:
    name: ModuleName
    loaded: frozenset[ModuleName] = frozenset()


@dataclass(frozen=True)
class FromImport:
    module: ModuleName
    member: str


@dataclass(frozen=True)
class TypingForm:
    name: str


Value: TypeAlias = Symbol | ModuleRef | TypingForm
BindingValue: TypeAlias = Value | FromImport | ast.expr | None


@dataclass(frozen=True)
class Binding:
    value: BindingValue
    first: Position
    after: Position
    type_only: bool = False


@dataclass
class Scope:
    owner: Symbol
    package: ModuleName
    parent: Scope | None = None
    bindings: dict[str, Binding] = field(default_factory=dict)
    declarations: set[str] = field(default_factory=set)


def position(node: ast.expr | ast.stmt | ast.arg | ast.ExceptHandler) -> Position:
    return node.lineno, node.col_offset


def dotted(expr: ast.expr) -> tuple[str, ...]:
    parts: list[str] = []
    while isinstance(expr, ast.Attribute):
        parts.append(expr.attr)
        expr = expr.value
    if isinstance(expr, ast.Name):
        return (expr.id, *reversed(parts))
    return ()


def arguments(node: ast.arguments) -> list[ast.arg]:
    return [
        *node.posonlyargs,
        *node.args,
        *node.kwonlyargs,
        *([node.vararg] if node.vararg else []),
        *([node.kwarg] if node.kwarg else []),
    ]


def import_base(scope: Scope, node: ast.ImportFrom) -> ModuleName | None:
    suffix = tuple(node.module.split(".")) if node.module else ()
    if not node.level:
        return suffix
    if node.level > len(scope.package):
        return None
    return scope.package[: len(scope.package) - node.level + 1] + suffix


class Bindings(ast.NodeVisitor):
    """Index lexical bindings and conservatively discard conflicting writes."""

    def __init__(self, resolver: Resolver, scope: Scope):
        self.resolver = resolver
        self.scope = scope
        self.conditional = False
        self.type_only = False

    def bind(
        self,
        name: str,
        value: BindingValue,
        node: ast.stmt | ast.arg | ast.ExceptHandler | ast.NamedExpr,
    ) -> None:
        after = (node.end_lineno or node.lineno, node.end_col_offset or node.col_offset)
        if self.conditional and not (self.type_only and isinstance(value, (FromImport, ModuleRef))):
            value = None
        previous = self.scope.bindings.get(name)
        if previous is not None:
            if (
                isinstance(value, ModuleRef)
                and isinstance(previous.value, ModuleRef)
                and value.name == previous.value.name
                and self.type_only == previous.type_only
            ):
                value = ModuleRef(value.name, value.loaded | previous.value.loaded)
            else:
                value = None
        first = min(previous.first, position(node)) if previous else position(node)
        self.scope.bindings[name] = Binding(value, first, after, self.type_only)

    def target(self, target: ast.expr, node: ast.stmt, value: BindingValue = None) -> None:
        if isinstance(target, ast.Name):
            self.bind(target.id, value, node)
        elif isinstance(target, ast.Attribute) and (name := dotted(target)):
            self.bind(".".join(name), value, node)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for item in target.elts:
                self.target(item, node)
        elif isinstance(target, ast.Starred):
            self.target(target.value, node)

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            name = tuple(alias.name.split("."))
            loaded = frozenset(name[:end] for end in range(1, len(name) + 1))
            if alias.asname:
                self.bind(alias.asname, ModuleRef(name, loaded), node)
            else:
                self.bind(name[0], ModuleRef(name[:1], loaded), node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        module = import_base(self.scope, node)
        for alias in node.names:
            if alias.name != "*":
                value = FromImport(module, alias.name) if module else None
                self.bind(alias.asname or alias.name, value, node)
            else:
                self.bind("*", None, node)

    def visit_Assign(self, node: ast.Assign) -> None:
        self.visit(node.value)
        value = node.value if isinstance(node.value, ast.Call) else None
        for target in node.targets:
            self.target(target, node, value)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if node.value:
            value = node.value if isinstance(node.value, ast.Call) else None
            self.target(node.target, node, value)
            self.visit(node.value)
        elif self.scope.owner.kind in {"function", "method"} and isinstance(node.target, ast.Name):
            self.scope.declarations.add(node.target.id)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self.target(node.target, node)
        self.visit(node.value)

    def visit_Delete(self, node: ast.Delete) -> None:
        for target in node.targets:
            self.target(target, node)

    def visit_NamedExpr(self, node: ast.NamedExpr) -> None:
        self.bind(node.target.id, None, node)
        self.visit(node.value)

    def visit_Global(self, node: ast.Global | ast.Nonlocal) -> None:
        for name in node.names:
            self.bind(name, None, node)

    visit_Nonlocal = visit_Global

    def visit_For(self, node: ast.For | ast.AsyncFor) -> None:
        self.target(node.target, node)
        self.generic_visit(node)

    visit_AsyncFor = visit_For

    def visit_With(self, node: ast.With | ast.AsyncWith) -> None:
        for item in node.items:
            if item.optional_vars:
                self.target(item.optional_vars, node)
        self.generic_visit(node)

    visit_AsyncWith = visit_With

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        if node.name:
            self.bind(node.name, None, node)
        self.generic_visit(node)

    def visit_Match(self, node: ast.Match) -> None:
        for case in node.cases:
            for pattern in ast.walk(case.pattern):
                if isinstance(pattern, (ast.MatchAs, ast.MatchStar)) and pattern.name:
                    self.bind(pattern.name, None, node)
                if isinstance(pattern, ast.MatchMapping) and pattern.rest:
                    self.bind(pattern.rest, None, node)
        self.generic_visit(node)

    def visit_If(self, node: ast.If) -> None:
        self.visit(node.test)
        conditional, type_only = self.conditional, self.type_only
        self.conditional = True
        test = self.resolver.value(self.scope, node.test, position(node.test), type_only=True)
        self.type_only = type_only or test == TypingForm("TYPE_CHECKING")
        for child in node.body:
            self.visit(child)
        self.type_only = type_only
        for child in node.orelse:
            self.visit(child)
        self.conditional = conditional

    def generic_visit(self, node: ast.AST) -> None:
        conditional = self.conditional
        if isinstance(
            node,
            (ast.For, ast.AsyncFor, ast.With, ast.AsyncWith, ast.While, ast.Try, ast.TryStar, ast.Match),
        ):
            self.conditional = True
        super().generic_visit(node)
        self.conditional = conditional

    def visit_Lambda(self, node: ast.Lambda) -> None:
        pass

    def visit_definition(self, node: Definition) -> None:
        symbol = self.resolver.definition(self.scope, node)
        self.bind(node.name, symbol, node)

    visit_ClassDef = visit_definition
    visit_FunctionDef = visit_definition
    visit_AsyncFunctionDef = visit_definition


class Resolver:
    def __init__(self, nodes: list[dict[str, Any]], trees: dict[str, ast.Module]):
        self.edges: dict[tuple[str, str, str], int] = {}
        self.definitions: dict[tuple[str, str, str, int], Symbol] = {}
        self.modules: dict[ModuleName, Scope | None] = {}
        self.module_scopes: dict[str, Scope] = {}
        self.classes: dict[str, Scope] = {}
        self.active_bindings: set[tuple[str, str]] = set()
        self.namespaces: set[ModuleName] = set()
        root = next((node for node in nodes if node["parentId"] is None), None)
        root_package = (root["name"],) if root and root["kind"] == "package" else ()
        src_package = root and any(
            node["kind"] == "package" and node["name"] == "src" and node["parentId"] == root["id"]
            for node in nodes
        )
        for node in nodes:
            source = node.get("source")
            if not source:
                continue
            symbol = Symbol(node["id"], node["kind"])
            path = source["path"]
            if symbol.kind not in {"module", "package"}:
                key = (node["parentId"], node["name"], symbol.kind, source["startLine"])
                self.definitions[key] = symbol
                continue
            if path not in trees:
                continue
            self._register_module(path, symbol, root_package, bool(src_package))

    def _register_module(
        self, path: str, symbol: Symbol, root_package: ModuleName, src_package: bool
    ) -> None:
        parts = PurePosixPath(path).with_suffix("").parts
        if not root_package and not src_package and parts[:1] == ("src",) and len(parts) > 1:
            parts = parts[1:]
        name = root_package + (parts[:-1] if symbol.kind == "package" else parts)
        scope = Scope(symbol, name if symbol.kind == "package" else name[:-1])
        self.module_scopes[path] = scope
        # Relative imports still work inside a selected package whose checkout
        # directory contains spaces or a hyphen. Absolute Python names cannot
        # accidentally match that non-identifier prefix.
        if all(part.isidentifier() for part in name[len(root_package) :]):
            self.modules[name] = scope if name not in self.modules else None
            self.namespaces.update(name[:end] for end in range(1, len(name)))

    def definition(self, scope: Scope, node: Definition) -> Symbol | None:
        if isinstance(node, ast.ClassDef):
            kind = "class"
        else:
            kind = "method" if scope.owner.kind == "class" else "function"
        line = node.decorator_list[0].lineno if node.decorator_list else node.lineno
        return self.definitions.get((scope.owner.id, node.name, kind, line))

    def module_exists(self, name: ModuleName) -> bool:
        if name in self.modules and self.modules[name] is None:
            return False
        if name not in self.modules and name not in self.namespaces:
            return False
        for end in range(1, len(name)):
            prefix = name[:end]
            if prefix in self.modules:
                scope = self.modules[prefix]
                if scope is None or scope.owner.kind != "package":
                    return False
        return True

    def emit(self, source: Symbol, target: Symbol | None, kind: str, line: int) -> None:
        if target is None:
            return
        key = (source.id, target.id, kind)
        self.edges[key] = min(line, self.edges.get(key, line))

    def emit_import(self, scope: Scope, module: ModuleName, line: int) -> None:
        target = self.modules.get(module) if self.module_exists(module) else None
        if target:
            self.emit(scope.owner, target.owner, "import", line)

    def typing_form(self, module: ModuleName, member: str) -> TypingForm | None:
        if module not in self.modules and module in {("typing",), ("typing_extensions",)}:
            if member in {"Annotated", "Literal", "TYPE_CHECKING"}:
                return TypingForm(member)
        return None

    def from_member(self, module: ModuleName, member: str, type_only: bool) -> Value | None:
        if not self.module_exists(module):
            return self.typing_form(module, member)
        scope = self.modules.get(module)
        if scope and member in scope.bindings and (scope.owner.id, member) not in self.active_bindings:
            return self.name(scope, member, None, type_only)
        child = (*module, member)
        if self.module_exists(child):
            return ModuleRef(child)
        return None

    def bound(self, scope: Scope, name: str, binding: Binding, type_only: bool) -> Value | None:
        value = binding.value
        if binding.type_only and not type_only:
            return None
        if isinstance(value, (Symbol, ModuleRef, TypingForm)):
            return value
        key = (scope.owner.id, name)
        if value is None or key in self.active_bindings or len(self.active_bindings) >= 32:
            return None
        self.active_bindings.add(key)
        try:
            if isinstance(value, FromImport):
                return self.from_member(value.module, value.member, type_only)
            return self.value(scope, value, position(value), type_only)
        finally:
            self.active_bindings.remove(key)

    def name(self, scope: Scope, name: str, at: Position | None, type_only: bool) -> Value | None:
        while True:
            binding = scope.bindings.get(name)
            wildcard = scope.bindings.get("*")
            if wildcard and (binding is None or wildcard.after >= binding.after):
                if at is None or at >= wildcard.after:
                    return None
            if binding is not None:
                if at is None or at >= binding.after:
                    return self.bound(scope, name, binding, type_only)
                if scope.owner.kind != "class" or at >= binding.first:
                    return None
            if name in scope.declarations or scope.parent is None:
                return None
            if scope.owner.kind in {"method", "function"}:
                at = None
            scope = scope.parent

    def value(
        self, scope: Scope, expr: ast.expr, at: Position | None, type_only: bool = False
    ) -> Value | None:
        if isinstance(expr, ast.Name):
            return self.name(scope, expr.id, at, type_only)
        if isinstance(expr, ast.Call) and not type_only:
            constructor = self.value(scope, expr.func, at)
            if isinstance(constructor, Symbol) and constructor.kind == "class" and not constructor.instance:
                return Symbol(constructor.id, "class", instance=True)
        if isinstance(expr, ast.Attribute):
            return self.attribute(scope, expr, at, type_only)
        return None

    def attribute(
        self, scope: Scope, expr: ast.Attribute, at: Position | None, type_only: bool
    ) -> Value | None:
        base = self.value(scope, expr.value, at, type_only)
        qualified = ".".join(dotted(expr))
        assigned = scope.bindings.get(qualified)
        if assigned is not None and (at is None or at >= assigned.after):
            if isinstance(base, Symbol) and base.instance:
                return self.bound(scope, qualified, assigned, type_only)
            return None
        if isinstance(base, ModuleRef) and self.module_exists(base.name):
            child = (*base.name, expr.attr)
            if child in base.loaded and self.module_exists(child):
                return ModuleRef(child, base.loaded)
            module = self.modules.get(base.name)
            if module and expr.attr in module.bindings:
                return self.name(module, expr.attr, None, type_only)
        if isinstance(base, ModuleRef):
            return self.typing_form(base.name, expr.attr)
        if isinstance(base, Symbol) and base.kind == "class":
            class_scope = self.classes.get(base.id)
            if class_scope and expr.attr in class_scope.bindings:
                return self.bound(class_scope, expr.attr, class_scope.bindings[expr.attr], type_only)
        return None

    def index(self, scope: Scope, body: list[ast.stmt]) -> None:
        visitor = Bindings(self, scope)
        for statement in body:
            visitor.visit(statement)
        # Build all class scopes before analyzing cross-file references to members.
        pending: list[ast.AST] = list(body)
        while pending:
            node = pending.pop()
            if isinstance(node, ast.ClassDef):
                symbol = self.definition(scope, node)
                if symbol:
                    parent = scope.parent if scope.owner.kind == "class" else scope
                    inner = Scope(symbol, scope.package, parent)
                    self.classes[symbol.id] = inner
                    self.index(inner, node.body)
            elif not isinstance(node, (ast.expr, ast.FunctionDef, ast.AsyncFunctionDef)):
                pending.extend(ast.iter_child_nodes(node))

    def resolve(self, trees: dict[str, ast.Module]) -> list[dict[str, Any]]:
        for path, scope in self.module_scopes.items():
            self.index(scope, trees[path].body)
        for path, scope in self.module_scopes.items():
            tree = trees[path]
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.emit_import(scope, tuple(alias.name.split(".")), node.lineno)
                elif isinstance(node, ast.ImportFrom) and (module := import_base(scope, node)):
                    for alias in node.names:
                        value = self.from_member(module, alias.name, type_only=True)
                        child = (*module, alias.name)
                        is_submodule = isinstance(value, ModuleRef) and value.name == child
                        target = child if is_submodule else module
                        if self.modules.get(target) is not scope:
                            self.emit_import(scope, target, node.lineno)
            Relationships(self, scope).visit(tree)
        return [
            {"source": source, "target": target, "kind": kind, "line": line}
            for (source, target, kind), line in sorted(self.edges.items())
        ]


class Relationships(ast.NodeVisitor):
    def __init__(self, resolver: Resolver, scope: Scope):
        self.resolver = resolver
        self.scope = scope

    def emit(self, owner: Symbol, value: Value | None, kind: str, line: int) -> None:
        if isinstance(value, Symbol) and not value.instance:
            self.resolver.emit(owner, value, kind, line)

    def annotation(self, expr: ast.expr, owner: Symbol, line: int) -> None:
        if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
            try:
                parsed = ast.parse(expr.value.strip(), mode="eval")
            except (SyntaxError, RecursionError, ValueError):
                return
            self.annotation(parsed.body, owner, line)
        elif isinstance(expr, ast.Subscript):
            self.annotation(expr.value, owner, line)
            form = self.resolver.value(self.scope, expr.value, None, type_only=True)
            if form == TypingForm("Literal"):
                return
            if form == TypingForm("Annotated") and isinstance(expr.slice, ast.Tuple) and expr.slice.elts:
                self.annotation(expr.slice.elts[0], owner, line)
            else:
                self.annotation(expr.slice, owner, line)
        elif isinstance(expr, (ast.Tuple, ast.List)):
            for item in expr.elts:
                self.annotation(item, owner, line)
        elif isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.BitOr):
            self.annotation(expr.left, owner, line)
            self.annotation(expr.right, owner, line)
        elif isinstance(expr, (ast.Name, ast.Attribute)):
            value = self.resolver.value(self.scope, expr, None, type_only=True)
            if isinstance(value, Symbol) and value.kind == "class":
                self.emit(owner, value, "type", line)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        self.annotation(node.annotation, self.scope.owner, node.annotation.lineno)
        if node.value:
            self.visit(node.value)

    def visit_reference(self, node: ast.Name | ast.Attribute) -> None:
        if isinstance(node.ctx, ast.Load):
            value = self.resolver.value(self.scope, node, position(node))
            if isinstance(value, Symbol) and value.kind == "class" and not value.instance:
                self.emit(self.scope.owner, value, "use", node.lineno)
                return
        self.generic_visit(node)

    visit_Name = visit_reference
    visit_Attribute = visit_reference

    def visit_Call(self, node: ast.Call) -> None:
        target = self.resolver.value(self.scope, node.func, position(node))
        if isinstance(target, Symbol) and not target.instance:
            self.emit(self.scope.owner, target, "call", node.lineno)
            if not dotted(node.func):
                self.visit(node.func)
        else:
            self.visit(node.func)
        for argument in node.args:
            self.visit(argument)
        for keyword in node.keywords:
            self.visit(keyword.value)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        symbol = self.resolver.definition(self.scope, node)
        if symbol is None:
            return
        for base in node.bases:
            expr = base.value if isinstance(base, ast.Subscript) else base
            value = self.resolver.value(self.scope, expr, position(base))
            if isinstance(value, Symbol) and value.kind == "class":
                self.emit(symbol, value, "inherit", base.lineno)
            if isinstance(base, ast.Subscript):
                self.annotation(base.slice, symbol, base.lineno)
        inner = Relationships(self.resolver, self.resolver.classes[symbol.id])
        for statement in node.body:
            inner.visit(statement)

    def visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        symbol = self.resolver.definition(self.scope, node)
        if symbol is None:
            return
        params = arguments(node.args)
        for arg in params:
            if arg.annotation:
                self.annotation(arg.annotation, symbol, arg.annotation.lineno)
        if node.returns:
            self.annotation(node.returns, symbol, node.returns.lineno)
        is_method = self.scope.owner.kind == "class"
        parent = self.scope.parent if is_method else self.scope
        inner_scope = Scope(symbol, self.scope.package, parent)
        collector = Bindings(self.resolver, inner_scope)
        decorators = {name[-1] for decorator in node.decorator_list if (name := dotted(decorator))}
        positional = [*node.args.posonlyargs, *node.args.args]
        receiver = positional[0] if positional and is_method and "staticmethod" not in decorators else None
        receiver_value = Symbol(self.scope.owner.id, "class", instance="classmethod" not in decorators)
        for arg in params:
            collector.bind(arg.arg, receiver_value if arg is receiver else None, arg)
        for statement in node.body:
            collector.visit(statement)
        inner = Relationships(self.resolver, inner_scope)
        for statement in node.body:
            inner.visit(statement)

    visit_FunctionDef = visit_function
    visit_AsyncFunctionDef = visit_function

    def visit_Lambda(self, node: ast.Lambda) -> None:
        pass

    def visit_comprehension_expression(
        self, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
    ) -> None:
        # The first iterable runs in the surrounding scope. Later expressions
        # can shadow surrounding bindings with comprehension targets.
        self.visit(node.generators[0].iter)

    visit_ListComp = visit_comprehension_expression
    visit_SetComp = visit_comprehension_expression
    visit_DictComp = visit_comprehension_expression
    visit_GeneratorExp = visit_comprehension_expression


def resolve_relationships(nodes: list[dict[str, Any]], trees: dict[str, ast.Module]) -> list[dict[str, Any]]:
    return Resolver(nodes, trees).resolve(trees)
