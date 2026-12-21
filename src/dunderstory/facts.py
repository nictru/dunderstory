"""Source-free structural measurements for one admitted Python file."""

from __future__ import annotations

import ast
import copy
import hashlib
import io
import tokenize
from bisect import bisect_left, bisect_right
from typing import Any, TypeAlias

Row: TypeAlias = dict[str, Any]
Function: TypeAlias = ast.FunctionDef | ast.AsyncFunctionDef
Definition: TypeAlias = Function | ast.ClassDef
Subject: TypeAlias = ast.Module | Definition
CONTROL = (ast.For, ast.AsyncFor, ast.While, ast.Try, ast.TryStar, ast.Match, ast.With, ast.AsyncWith)
DECISIONS = (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.Assert)
TRIVIA = {
    tokenize.NL,
    tokenize.NEWLINE,
    tokenize.INDENT,
    tokenize.DEDENT,
    tokenize.COMMENT,
    tokenize.ENDMARKER,
    tokenize.ENCODING,
}


def digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _docstring(node: ast.AST) -> ast.Expr | None:
    if isinstance(node, Subject) and node.body:
        first = node.body[0]
        if (
            isinstance(first, ast.Expr)
            and isinstance(first.value, ast.Constant)
            and isinstance(first.value.value, str)
        ):
            return first
    return None


class FileTokens:
    def __init__(self, tree: ast.Module, text: str):
        docs: set[int] = set()
        for child in ast.walk(tree):
            if doc := _docstring(child):
                docs.update(range(doc.lineno, (doc.end_lineno or doc.lineno) + 1))
        tokens = tokenize.generate_tokens(io.StringIO(text).readline)
        self.tokens = [t for t in tokens if t.type not in TRIVIA and t.start[0] not in docs]
        self.starts = [t.start[0] for t in self.tokens]
        self.lines = sorted({line for t in self.tokens for line in range(t.start[0], t.end[0] + 1)} - docs)

    def measures(self, start: int, end: int) -> Row:
        tokens = self.tokens[bisect_left(self.starts, start) : bisect_right(self.starts, end)]
        return {
            "lines": bisect_right(self.lines, end) - bisect_left(self.lines, start),
            "tokens": len(tokens),
            "vocabulary": len({(t.type, t.string) for t in tokens}),
        }


class LocalVisitor(ast.NodeVisitor):
    """Walk only the subject's own lexical scope unless measuring a whole file."""

    def __init__(self, item: Subject):
        self.item = item

    def visit(self, node: ast.AST) -> None:
        if (
            node is not self.item
            and not isinstance(self.item, ast.Module)
            and isinstance(node, Definition | ast.Lambda)
        ):
            return
        self.enter(node)
        super().visit(node)

    def enter(self, node: ast.AST) -> None:
        pass


class ControlFlow(LocalVisitor):
    def __init__(self, item: Subject):
        super().__init__(item)
        self.depth = self.maximum = self.statements = 0
        self.guards = self.broad_handlers = self.compatibility = 0
        self.decisions: list[int] = []

    def enter(self, node: ast.AST) -> None:
        self.statements += int(isinstance(node, ast.stmt))
        self.guards += int(isinstance(node, (ast.If, ast.Assert)))
        if isinstance(node, DECISIONS):
            self.decisions.append(node.lineno)
        elif isinstance(node, ast.BoolOp):
            self.decisions.extend([node.lineno] * (len(node.values) - 1))
        elif isinstance(node, ast.comprehension):
            self.decisions.append(node.target.lineno)
            self.decisions.extend(condition.lineno for condition in node.ifs)
        elif isinstance(node, ast.match_case):
            default = isinstance(node.pattern, ast.MatchAs) and node.pattern.pattern is None
            if node.guard is not None or not default:
                self.decisions.append(node.pattern.lineno)

    def generic_visit(self, node: ast.AST) -> None:
        nested = isinstance(node, CONTROL)
        self.depth += nested
        self.maximum = max(self.maximum, self.depth)
        super().generic_visit(node)
        self.depth -= nested

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        if node.type is None or (
            isinstance(node.type, ast.Name) and node.type.id in ("Exception", "BaseException")
        ):
            self.broad_handlers += 1
        if isinstance(node.type, ast.Name) and node.type.id in ("ImportError", "ModuleNotFoundError"):
            self.compatibility += 1
        self.generic_visit(node)

    def visit_If(self, node: ast.If) -> None:
        if any(
            isinstance(test, ast.Attribute)
            and test.attr in ("version_info", "version")
            and isinstance(test.value, ast.Name)
            and test.value.id in ("sys", "platform")
            for test in ast.walk(node.test)
        ):
            self.compatibility += 1
        self.depth += 1
        self.maximum = max(self.maximum, self.depth)
        self.visit(node.test)
        for child in node.body:
            self.visit(child)
        for child in node.orelse:
            # Python represents an elif as a nested If at the original indentation.
            same_level = isinstance(child, ast.If) and child.col_offset == node.col_offset
            self.depth -= same_level
            self.visit(child)
            self.depth += same_level
        self.depth -= 1


class Normalize(ast.NodeTransformer):
    def generic_visit(self, node: ast.AST) -> ast.AST:
        if isinstance(node, Subject) and _docstring(node):
            node.body = node.body[1:]
        return super().generic_visit(node)


class Bindings(LocalVisitor):
    def __init__(self, item: Function):
        super().__init__(item)
        self.names: dict[str, str] = {}
        self.external: set[str] = set()
        self.visit(item)
        for name in self.external:
            self.names.pop(name, None)

    def enter(self, node: ast.AST) -> None:
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            self.external.update(node.names)
        elif isinstance(node, ast.arg):
            self.names.setdefault(node.arg, f"local{len(self.names)}")
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            self.names.setdefault(node.id, f"local{len(self.names)}")


class CloneNormalize(ast.NodeTransformer):
    """Rename local bindings while keeping global names, members and literals distinct."""

    def __init__(self, names: dict[str, str]):
        self.names = names

    def visit_Name(self, node: ast.Name) -> ast.Name:
        node.id = self.names.get(node.id, node.id)
        return node

    def visit_arg(self, node: ast.arg) -> ast.AST:
        node.arg = self.names.get(node.arg, node.arg)
        return self.generic_visit(node)


def _boilerplate(statement: ast.stmt, module: bool) -> bool:
    if isinstance(statement, ast.Import | ast.ImportFrom):
        return True
    if isinstance(statement, ast.If):
        return all(isinstance(s, ast.Import | ast.ImportFrom) for s in (*statement.body, *statement.orelse))
    if module and isinstance(statement, ast.Assign | ast.AnnAssign) and isinstance(statement.value, ast.Call):
        func = statement.value.func
        return (
            isinstance(func, ast.Name)
            and func.id == "getLogger"
            or isinstance(func, ast.Attribute)
            and func.attr == "getLogger"
        )
    return False


def _fingerprints(item: Subject, tokens: FileTokens) -> Row:
    clean = Normalize().visit(copy.deepcopy(item))
    if isinstance(clean, Definition):
        clean.name = "_definition_"
    fingerprint = digest(ast.dump(clean))
    if isinstance(item, Function):
        clean = CloneNormalize(Bindings(item).names).visit(clean)
    blocks: list[Row] = []
    hashes: list[str] = []
    shingles = []
    for statement in clean.body:
        if _boilerplate(statement, isinstance(item, ast.Module)):
            hashes.clear()
            continue
        end = statement.end_lineno or statement.lineno
        size = bisect_right(tokens.starts, end) - bisect_left(tokens.starts, statement.lineno)
        block_hash = digest(ast.dump(statement))
        block: Row = {"hash": block_hash, "start": statement.lineno, "end": end, "tokens": size}
        if not hashes and blocks:
            block["startsRun"] = True
        blocks.append(block)
        hashes.append(block_hash)
        if len(hashes) >= 3:
            shingles.append(digest("".join(hashes[-3:])))
    return {
        "fingerprint": fingerprint,
        "blocks": blocks,
        "shingles": shingles,
        "cloneHash": digest(ast.dump(clean)) if isinstance(item, Function) else fingerprint,
        "exactCloneHash": fingerprint,
    }


class Fields(LocalVisitor):
    def __init__(self, item: Function, receiver: str):
        super().__init__(item)
        self.receiver = receiver
        self.fields: set[str] = set()
        self.visit(item)

    def _direct(self, node: ast.AST) -> bool:
        return (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == self.receiver
        )

    def visit_Call(self, node: ast.Call) -> None:
        # Exclude directly called receiver methods from the field set.
        if not self._direct(node.func):
            self.visit(node.func)
        for arg in node.args:
            self.visit(arg)
        for keyword in node.keywords:
            self.visit(keyword.value)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if self._direct(node):
            self.fields.add(digest(node.attr))
        self.generic_visit(node)


def _parameter(kind: str, arg: ast.arg, default: ast.expr | None = None) -> Row:
    entry = {
        "kind": kind,
        "required": default is None and kind not in ("vararg", "kwarg"),
        "name": digest(arg.arg),
    }
    if default is not None:
        entry["defaultHash"] = digest(ast.dump(default))
    return entry


def _parameters(args: ast.arguments, bound: bool) -> list[Row]:
    positional = [*args.posonlyargs, *args.args]
    default_start = len(positional) - len(args.defaults)
    shape = []
    for i, arg in enumerate(positional):
        if bound and not i:
            continue
        kind = "positional_only" if i < len(args.posonlyargs) else "positional"
        default = args.defaults[i - default_start] if i >= default_start else None
        shape.append(_parameter(kind, arg, default))
    if args.vararg:
        shape.append(_parameter("vararg", args.vararg))
    for arg, default in zip(args.kwonlyargs, args.kw_defaults, strict=True):
        shape.append(_parameter("keyword_only", arg, default))
    if args.kwarg:
        shape.append(_parameter("kwarg", args.kwarg))
    return shape


def _returns_call(item: Function) -> bool:
    return (
        len(item.body) == 1
        and isinstance(item.body[0], ast.Return)
        and isinstance(item.body[0].value, ast.Call)
    )


def _function(item: Function, method: bool, flow: ControlFlow) -> Row:
    decorators = {d.id for d in item.decorator_list if isinstance(d, ast.Name)}
    positional = [*item.args.posonlyargs, *item.args.args]
    bound = method and "staticmethod" not in decorators and bool(positional)
    receiver = positional[0].arg if bound and "classmethod" not in decorators else None
    args = [*positional[int(bound) :], *item.args.kwonlyargs]
    used = {x.id for x in ast.walk(item) if isinstance(x, ast.Name) and isinstance(x.ctx, ast.Load)}
    shape = _parameters(item.args, bound)
    result: Row = {
        "parameters": len(shape),
        "parametersShape": shape,
        "optional": len(item.args.defaults) + sum(x is not None for x in item.args.kw_defaults),
        "flags": sum(isinstance(a.annotation, ast.Name) and a.annotation.id == "bool" for a in args),
        "unused": sum(a.arg not in used for a in args),
        "signatureHash": digest(ast.dump(item.args)),
        "decorated": bool(item.decorator_list),
        "guards": flow.guards,
        "broadHandlers": flow.broad_handlers,
        "compatibility": flow.compatibility,
        "forwards": _returns_call(item),
        "fields": sorted(Fields(item, receiver).fields) if receiver else [],
    }
    if method and decorators.intersection({"staticmethod", "classmethod"}):
        result["instance"] = False
    elif receiver and not item.decorator_list:
        result["instance"] = True
    return result


def extract_facts(nodes: list[Row], tree: ast.Module, text: str) -> dict[str, Row]:
    definitions = {}
    for item in ast.walk(tree):
        if isinstance(item, Definition):
            line = item.decorator_list[0].lineno if item.decorator_list else item.lineno
            definitions[item.name, line] = item
    tokens = FileTokens(tree, text)
    result = {}
    for node in nodes:
        source = node["source"]
        start, end = source["startLine"], source["endLine"]
        target: Subject | None = (
            tree if node["kind"] in ("module", "package") else definitions.get((node["name"], start))
        )
        if target is None:
            continue
        flow = ControlFlow(target)
        flow.visit(target)
        fact = {
            **tokens.measures(start, end),
            **_fingerprints(target, tokens),
            "decisions": 1 + len(flow.decisions),
            "nesting": flow.maximum,
            "statements": flow.statements,
            "decisionLines": flow.decisions,
        }
        if isinstance(target, Function):
            fact.update(_function(target, node["kind"] == "method", flow))
        result[node["id"]] = fact
    return result
