"""Resolve relationships between Python definitions without loading the project."""

from __future__ import annotations

import ast
from dataclasses import dataclass, field
from typing import Any, TypeAlias

ModuleName: TypeAlias = tuple[str, ...]
Position: TypeAlias = tuple[int, int]
Definition: TypeAlias = ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef
IMPORT_ORDER = ("runtime", "deferred", "type-only")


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
    lexical_kind: str | None = None
    globals: set[str] = field(default_factory=set)

    @property
    def kind(self) -> str:
        return self.lexical_kind or self.owner.kind

    def enclosing(self) -> Scope | None:
        return self.parent if self.kind == "class" else self

    def lookup_parent(self, name: str) -> Scope | None:
        if name in self.declarations:
            return None
        parent = self.parent
        if name in self.globals:
            while parent and parent.parent:
                parent = parent.parent
        return parent

    def assignment_scope(self, parts: tuple[str, ...]) -> Scope:
        scope = self
        if not parts:
            return scope
        name = ".".join(parts)
        while scope.parent and name not in scope.bindings and parts[0] not in scope.bindings:
            if parts[0] in scope.declarations or name in scope.declarations:
                break
            scope = scope.parent
        return scope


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
        elif self.scope.kind in {"function", "method"} and isinstance(node.target, ast.Name):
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

    def visit_Global(self, node: ast.Global) -> None:
        self.scope.globals.update(node.names)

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
        test = self.resolver.runtime_condition(self.scope, node.test)
        if test is not None:
            # Preserve what this guard meant before any later reassignment.
            self.resolver.guards[node] = test
        self.type_only = type_only or test is False
        for child in node.body:
            self.visit(child)
        self.type_only = type_only or test is True
        for child in node.orelse:
            self.visit(child)
        self.type_only = type_only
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
    def __init__(self, nodes: list[dict[str, Any]], module_names: dict[str, ModuleName]):
        self.edges: dict[tuple[str, str, str], tuple[int, int]] = {}
        self.definitions: dict[tuple[str, str, str, int], Symbol] = {}
        self.modules: dict[ModuleName, Scope | None] = {}
        self.module_scopes: dict[str, Scope] = {}
        self.classes: dict[str, Scope] = {}
        self.guards: dict[ast.If, bool] = {}
        self.single_bases: dict[str, str] = {}
        self.base_expressions: dict[str, tuple[Scope, ast.expr]] = {}
        self.pending_modules: dict[str, list[ast.stmt]] = {}
        self.active_bindings: set[tuple[int, str]] = set()
        self.namespaces: set[ModuleName] = set()
        root = next((node for node in nodes if node["parentId"] is None), None)
        root_package = bool(root and root["kind"] == "package")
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
            if path not in module_names:
                continue
            self._register_module(path, symbol, module_names[path], root_package)

    def _register_module(self, path: str, symbol: Symbol, name: ModuleName, root_package: bool) -> None:
        scope = Scope(symbol, name if symbol.kind == "package" else name[:-1])
        self.module_scopes[path] = scope
        # Relative imports still work inside a selected package whose checkout
        # directory contains spaces or a hyphen. Absolute Python names cannot
        # accidentally match that non-identifier prefix.
        if all(part.isidentifier() for part in name[int(root_package) :]):
            self.modules[name] = scope if name not in self.modules else None
            self.namespaces.update(name[:end] for end in range(1, len(name)))

    def definition(self, scope: Scope, node: Definition) -> Symbol | None:
        if isinstance(node, ast.ClassDef):
            kind = "class"
        else:
            kind = "method" if scope.kind == "class" else "function"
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

    def emit(
        self, source: Symbol, target: Symbol | None, kind: str, line: int, context: str = "runtime"
    ) -> None:
        if target is None:
            return
        key = (source.id, target.id, kind)
        # A real eager import takes precedence over a type-only or local one,
        # even when it appears later in the file. Keep the matching source line.
        evidence = IMPORT_ORDER.index(context), line
        self.edges[key] = min(evidence, self.edges.get(key, evidence))

    def emit_import(self, scope: Scope, module: ModuleName, line: int, context: str) -> None:
        target = self.modules.get(module) if self.module_exists(module) else None
        if target:
            self.emit(scope.owner, target.owner, "import", line, context)

    def runtime_condition(self, scope: Scope, test: ast.expr) -> bool | None:
        """Only fold guards whose outcome follows from a resolved TYPE_CHECKING binding."""
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            result = self.runtime_condition(scope, test.operand)
            return None if result is None else not result
        if isinstance(test, ast.BoolOp):
            decisive = isinstance(test.op, ast.Or)
            if any(self.runtime_condition(scope, part) is decisive for part in test.values):
                return decisive
        if self.value(scope, test, position(test), type_only=True) == TypingForm("TYPE_CHECKING"):
            return False
        return None

    def typing_form(self, module: ModuleName, member: str) -> TypingForm | None:
        if module not in self.modules and module in {("typing",), ("typing_extensions",)}:
            if member in {"Annotated", "Literal", "TYPE_CHECKING"}:
                return TypingForm(member)
        return None

    def from_member(self, module: ModuleName, member: str, type_only: bool) -> Value | None:
        if not self.module_exists(module):
            return self.typing_form(module, member)
        scope = self.modules.get(module)
        if scope:
            self.index_module(scope)
        if scope and member in scope.bindings and (id(scope), member) not in self.active_bindings:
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
        key = (id(scope), name)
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
                if scope.kind != "class" or at >= binding.first:
                    return None
            parent = scope.lookup_parent(name)
            if parent is None:
                return None
            if scope.kind in {"method", "function"}:
                at = None
            scope = parent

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
        parts = dotted(expr)
        qualified = ".".join(parts)
        owner = scope.assignment_scope(parts)
        if qualified in owner.declarations:
            return None
        assigned = owner.bindings.get(qualified)
        if assigned is not None and (at is None or owner is not scope or at >= assigned.after):
            if isinstance(base, Symbol) and base.instance:
                return self.bound(owner, qualified, assigned, type_only)
            return None
        if isinstance(base, ModuleRef):
            return self.module_member(base, expr.attr, type_only)
        if isinstance(base, Symbol) and base.kind == "class":
            return self.class_member(base.id, expr.attr, type_only)
        return None

    def module_member(self, base: ModuleRef, name: str, type_only: bool) -> Value | None:
        if self.module_exists(base.name):
            child = (*base.name, name)
            if child in base.loaded and self.module_exists(child):
                return ModuleRef(child, base.loaded)
            module = self.modules.get(base.name)
            if module:
                self.index_module(module)
                if name in module.bindings:
                    return self.name(module, name, None, type_only)
        return self.typing_form(base.name, name)

    def class_member(self, key: str, name: str, type_only: bool) -> Value | None:
        # Follow only unambiguous, resolved internal single inheritance.
        seen = set()
        while key in self.classes and key not in seen:
            seen.add(key)
            scope = self.classes[key]
            if name in scope.bindings:
                return self.bound(scope, name, scope.bindings[name], type_only)
            if key not in self.single_bases:
                break
            key = self.single_bases[key]
        return None

    def index_module(self, scope: Scope) -> None:
        # A guard may be re-exported by a module later in directory order.
        body = self.pending_modules.pop(scope.owner.id, None)
        if body is not None:
            self.index(scope, body)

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
                if not symbol:
                    continue
                inner = Scope(symbol, scope.package, scope.enclosing())
                self.classes[symbol.id] = inner
                if len(node.bases) == 1:
                    self.base_expressions[symbol.id] = scope, node.bases[0]
                self.index(inner, node.body)
            elif not isinstance(node, (ast.expr, ast.FunctionDef, ast.AsyncFunctionDef)):
                pending.extend(ast.iter_child_nodes(node))

    def resolve(self, trees: dict[str, ast.Module]) -> list[dict[str, Any]]:
        self.pending_modules = {scope.owner.id: trees[p].body for p, scope in self.module_scopes.items()}
        for scope in self.module_scopes.values():
            self.index_module(scope)
        for key, (scope, base) in self.base_expressions.items():
            expr = base.value if isinstance(base, ast.Subscript) else base
            value = self.value(scope, expr, position(base))
            if isinstance(value, Symbol) and value.kind == "class" and not value.instance:
                self.single_bases[key] = value.id
        for path, scope in self.module_scopes.items():
            tree = trees[path]
            Relationships(self, scope).visit(tree)
            Imports(self, scope).visit(tree)
        return [
            {
                "source": source,
                "target": target,
                "kind": kind,
                "line": line,
                **({"importContext": IMPORT_ORDER[context]} if context else {}),
            }
            for (source, target, kind), (context, line) in sorted(self.edges.items())
        ]


class Imports(ast.NodeVisitor):
    """Keep design dependencies, but distinguish imports executed at module load."""

    def __init__(self, resolver: Resolver, module: Scope):
        self.resolver = resolver
        self.module = module
        self.context = "runtime"

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            self.resolver.emit_import(self.module, tuple(alias.name.split(".")), node.lineno, self.context)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if module := import_base(self.module, node):
            for alias in node.names:
                value = self.resolver.from_member(module, alias.name, type_only=True)
                child = (*module, alias.name)
                target = child if isinstance(value, ModuleRef) and value.name == child else module
                if self.resolver.modules.get(target) is not self.module:
                    self.resolver.emit_import(self.module, target, node.lineno, self.context)

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        previous = self.context
        if previous == "runtime":
            self.context = "deferred"
        for child in node.body:
            self.visit(child)
        self.context = previous

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_If(self, node: ast.If) -> None:
        previous = self.context
        result = self.resolver.guards.get(node)
        for branch, runs in ((node.body, True), (node.orelse, False)):
            self.context = "type-only" if result is not None and result != runs else previous
            for child in branch:
                self.visit(child)
        self.context = previous

    def generic_visit(self, node: ast.AST) -> None:
        if not isinstance(node, ast.expr):
            super().generic_visit(node)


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
            if isinstance(value, Symbol) and not value.instance:
                self.emit(self.scope.owner, value, "use", node.lineno)
                return
        self.generic_visit(node)

    visit_Name = visit_reference
    visit_Attribute = visit_reference

    def visit_Call(self, node: ast.Call) -> None:
        target = self.resolver.value(self.scope, node.func, position(node))
        if isinstance(target, Symbol) and not target.instance:
            self.emit(self.scope.owner, target, "call", node.lineno)
            if isinstance(node.func, ast.Attribute) and not dotted(node.func):
                self.visit(node.func.value)
        else:
            self.visit(node.func)
        for argument in node.args:
            self.visit(argument)
        for keyword in node.keywords:
            self.visit(keyword.value)

    def class_scope(self, symbol: Symbol | None, node: ast.ClassDef) -> Scope:
        if symbol:
            return self.resolver.classes[symbol.id]
        # A local class has Python scope but no box of its own.
        scope = self.anonymous_scope("class")
        collector = Bindings(self.resolver, scope)
        for statement in node.body:
            collector.visit(statement)
        return scope

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        symbol = self.resolver.definition(self.scope, node)
        for decorator in node.decorator_list:
            self.visit(decorator)
        scope = self.class_scope(symbol, node)
        for base in node.bases:
            expr = base.value if isinstance(base, ast.Subscript) else base
            value = self.resolver.value(self.scope, expr, position(base))
            if symbol and isinstance(value, Symbol) and value.kind == "class":
                self.emit(symbol, value, "inherit", base.lineno)
            if isinstance(base, ast.Subscript):
                self.annotation(base.slice, scope.owner, base.lineno)
        inner = Relationships(self.resolver, scope)
        for statement in node.body:
            inner.visit(statement)

    def visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        symbol = self.resolver.definition(self.scope, node)
        # Griffe omits nested functions. Resolve their own locals but attach
        # their evidence to the enclosing definition shown in the map.
        owner = symbol or self.scope.owner
        for expr in node.decorator_list:
            self.visit(expr)
        self.defaults(node.args)
        params = arguments(node.args)
        for arg in params:
            if arg.annotation:
                self.annotation(arg.annotation, owner, arg.annotation.lineno)
        if node.returns:
            self.annotation(node.returns, owner, node.returns.lineno)
        scope = (
            Scope(symbol, self.scope.package, self.scope.enclosing()) if symbol else self.anonymous_scope()
        )
        self.function_bindings(node, scope)
        inner = Relationships(self.resolver, scope)
        for statement in node.body:
            inner.visit(statement)

    def function_bindings(self, node: ast.FunctionDef | ast.AsyncFunctionDef, scope: Scope) -> None:
        collector = Bindings(self.resolver, scope)
        decorators = {name[-1] for decorator in node.decorator_list if (name := dotted(decorator))}
        positional = [*node.args.posonlyargs, *node.args.args]
        is_method = self.scope.kind == "class" and self.scope.lexical_kind is None
        receiver = positional[0] if positional and is_method and "staticmethod" not in decorators else None
        receiver_value = Symbol(self.scope.owner.id, "class", instance="classmethod" not in decorators)
        for arg in arguments(node.args):
            collector.bind(arg.arg, receiver_value if arg is receiver else None, arg)
        for statement in node.body:
            collector.visit(statement)

    visit_FunctionDef = visit_function
    visit_AsyncFunctionDef = visit_function

    def defaults(self, args: ast.arguments) -> None:
        for expr in [*args.defaults, *args.kw_defaults]:
            if expr is not None:
                self.visit(expr)

    def anonymous_scope(self, kind: str = "function") -> Scope:
        return Scope(self.scope.owner, self.scope.package, self.scope.enclosing(), lexical_kind=kind)

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self.defaults(node.args)
        inner = self.anonymous_scope()
        collector = Bindings(self.resolver, inner)
        for arg in arguments(node.args):
            collector.bind(arg.arg, None, arg)
        collector.visit(node.body)
        Relationships(self.resolver, inner).visit(node.body)

    def visit_comprehension_expression(
        self, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
    ) -> None:
        # The first iterable runs in the surrounding scope. Later expressions
        # can shadow surrounding bindings with comprehension targets.
        self.visit(node.generators[0].iter)
        scope = self.anonymous_scope()
        for generator in node.generators:
            scope.declarations.update(
                ".".join(dotted(n))
                for n in ast.walk(generator.target)
                if isinstance(n, (ast.Name, ast.Attribute)) and isinstance(n.ctx, ast.Store)
            )
        inner = Relationships(self.resolver, scope)
        for i, generator in enumerate(node.generators):
            if i:
                inner.visit(generator.iter)
            for condition in generator.ifs:
                inner.visit(condition)
        if isinstance(node, ast.DictComp):
            inner.visit(node.key)
            inner.visit(node.value)
        else:
            inner.visit(node.elt)

    visit_ListComp = visit_comprehension_expression
    visit_SetComp = visit_comprehension_expression
    visit_DictComp = visit_comprehension_expression
    visit_GeneratorExp = visit_comprehension_expression


def resolve_relationships(
    nodes: list[dict[str, Any]], trees: dict[str, ast.Module], module_names: dict[str, ModuleName]
) -> list[dict[str, Any]]:
    return Resolver(nodes, module_names).resolve(trees)
