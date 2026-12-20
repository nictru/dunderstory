"""Source-free structural measurements for admitted Python files."""

from __future__ import annotations

import ast
import bisect
import copy
import hashlib
import io
import tokenize
from typing import Any


def digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def extract_facts(
    nodes: list[dict[str, Any]], trees: dict[str, ast.Module], sources: dict[str, str]
) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    definitions: dict[tuple[str, str, int], ast.AST] = {}
    for path, tree in trees.items():
        for item in ast.walk(tree):
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                line = (
                    item.decorator_list[0].lineno
                    if item.decorator_list
                    else item.lineno
                )
                definitions[(path, item.name, line)] = item
    token_cache = {
        path: list(tokenize.generate_tokens(io.StringIO(text).readline))
        for path, text in sources.items()
    }
    token_lines = {
        path: [t.start[0] for t in tokens] for path, tokens in token_cache.items()
    }
    for node in nodes:
        source = node.get("source")
        if not source or source["path"] not in trees:
            continue
        path = source["path"]
        target: ast.AST | None = (
            trees[path]
            if node["kind"] in ("module", "package")
            else definitions.get((path, node["name"], source["startLine"]))
        )
        if target is None:
            continue
        item = target
        start, end = source["startLine"], source["endLine"]
        file_tokens = token_cache[path]
        lines = token_lines[path]
        tokens = [
            t
            for t in file_tokens[
                bisect.bisect_left(lines, start) : bisect.bisect_right(lines, end)
            ]
            if t.type
            not in (
                tokenize.NL,
                tokenize.NEWLINE,
                tokenize.INDENT,
                tokenize.DEDENT,
                tokenize.COMMENT,
                tokenize.ENDMARKER,
                tokenize.ENCODING,
            )
        ]
        docs: set[int] = set()
        for child in ast.walk(item):
            if (
                isinstance(
                    child,
                    (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef),
                )
                and child.body
                and isinstance(child.body[0], ast.Expr)
                and isinstance(child.body[0].value, ast.Constant)
                and isinstance(child.body[0].value.value, str)
            ):
                docs.update(
                    range(
                        child.body[0].lineno,
                        (child.body[0].end_lineno or child.body[0].lineno) + 1,
                    )
                )
        tokens = [t for t in tokens if t.start[0] not in docs]
        decision_lines: list[int] = []
        maximum = 0
        statements = 0
        guards = 0
        broad_handlers = 0
        compatibility = 0

        class Visitor(ast.NodeVisitor):
            def __init__(self) -> None:
                self.depth = 0

            def visit_If(self, n: ast.If) -> None:
                nonlocal maximum
                self.depth += 1
                maximum = max(maximum, self.depth)
                self.visit(n.test)
                for child in n.body:
                    self.visit(child)
                for child in n.orelse:
                    if isinstance(child, ast.If) and child.col_offset == n.col_offset:
                        self.depth -= 1
                        self.visit(child)
                        self.depth += 1
                    else:
                        self.visit(child)
                self.depth -= 1

            def visit(self, n: ast.AST) -> None:
                nonlocal maximum, statements, guards, broad_handlers, compatibility
                if not isinstance(item, ast.Module) and n is not item and isinstance(
                    n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
                ):
                    return
                if isinstance(n, ast.stmt):
                    statements += 1
                if isinstance(n, (ast.If, ast.Assert)):
                    guards += 1
                if isinstance(n, ast.ExceptHandler):
                    if (
                        n.type is None
                        or isinstance(n.type, ast.Name)
                        and n.type.id in ("Exception", "BaseException")
                    ):
                        broad_handlers += 1
                    if isinstance(n.type, ast.Name) and n.type.id in (
                        "ImportError",
                        "ModuleNotFoundError",
                    ):
                        compatibility += 1
                if isinstance(n, ast.If) and any(
                    isinstance(x, ast.Attribute)
                    and x.attr in ("version_info", "version")
                    and isinstance(x.value, ast.Name)
                    and x.value.id in ("sys", "platform")
                    for x in ast.walk(n.test)
                ):
                    compatibility += 1
                control = isinstance(
                    n,
                    (
                        ast.For,
                        ast.AsyncFor,
                        ast.While,
                        ast.Try,
                        ast.TryStar,
                        ast.Match,
                        ast.With,
                        ast.AsyncWith,
                    ),
                )
                if isinstance(
                    n,
                    (
                        ast.If,
                        ast.IfExp,
                        ast.For,
                        ast.AsyncFor,
                        ast.While,
                        ast.ExceptHandler,
                        ast.Assert,
                    ),
                ):
                    decision_lines.append(n.lineno)
                if isinstance(n, ast.BoolOp):
                    decision_lines.extend([n.lineno] * (len(n.values) - 1))
                if isinstance(n, ast.comprehension):
                    decision_lines.append(getattr(n.target, "lineno", start))
                    decision_lines.extend(getattr(x, "lineno", start) for x in n.ifs)
                if isinstance(n, ast.match_case) and (
                    n.guard is not None
                    or not (
                        isinstance(n.pattern, ast.MatchAs) and n.pattern.pattern is None
                    )
                ):
                    decision_lines.append(getattr(n.pattern, "lineno", start))
                if control:
                    self.depth += 1
                    maximum = max(maximum, self.depth)
                super().visit(n)
                if control:
                    self.depth -= 1

        Visitor().visit(item)
        clean = copy.deepcopy(item)
        if isinstance(clean, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            clean.name = "_definition_"

        class Normalize(ast.NodeTransformer):
            def generic_visit(self, n: ast.AST) -> ast.AST:
                if (
                    isinstance(
                        n,
                        (
                            ast.Module,
                            ast.FunctionDef,
                            ast.AsyncFunctionDef,
                            ast.ClassDef,
                        ),
                    )
                    and n.body
                    and isinstance(n.body[0], ast.Expr)
                    and isinstance(n.body[0].value, ast.Constant)
                    and isinstance(n.body[0].value.value, str)
                ):
                    n.body = n.body[1:]
                return super().generic_visit(n)

        clean = Normalize().visit(clean)
        normalized = ast.dump(clean, annotate_fields=True, include_attributes=False)
        fact: dict[str, Any] = {
            "fingerprint": digest(normalized),
            "lines": len(
                {
                    line
                    for t in tokens
                    for line in range(t.start[0], t.end[0] + 1)
                    if start <= line <= end and line not in docs
                }
            ),
            "decisions": 1 + len(decision_lines),
            "nesting": maximum,
            "statements": statements,
            "tokens": len(tokens),
            "vocabulary": len({(t.type, t.string) for t in tokens}),
            "decisionLines": decision_lines,
        }
        # Only local bindings are renamed; global names, member names and literals
        # remain evidence and cannot collapse unrelated external calls.
        local_names: dict[str, str] = {}
        external_names: set[str] = set()

        class Bindings(ast.NodeVisitor):
            def visit(self, n: ast.AST) -> None:
                if n is not item and isinstance(
                    n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
                ):
                    return
                if isinstance(n, (ast.Global, ast.Nonlocal)):
                    external_names.update(n.names)
                if isinstance(n, ast.arg):
                    local_names.setdefault(n.arg, f"local{len(local_names)}")
                elif isinstance(n, ast.Name) and isinstance(
                    n.ctx, (ast.Store, ast.Del)
                ):
                    local_names.setdefault(n.id, f"local{len(local_names)}")
                super().visit(n)

        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            Bindings().visit(item)
            for name in external_names:
                local_names.pop(name, None)

        class CloneNormalize(ast.NodeTransformer):
            def visit_Name(self, n: ast.Name) -> ast.AST:
                n.id = local_names.get(n.id, n.id)
                return n

            def visit_arg(self, n: ast.arg) -> ast.AST:
                n.arg = local_names.get(n.arg, n.arg)
                return self.generic_visit(n)

        clone = CloneNormalize().visit(copy.deepcopy(clean))
        body = getattr(clone, "body", [])
        if isinstance(body, list):
            blocks: list[dict[str, Any]] = []
            code_token_lines = [t.start[0] for t in tokens]
            hashes: list[str] = []
            for statement in body:
                if not isinstance(statement, ast.stmt):
                    continue
                statement_end = statement.end_lineno or statement.lineno
                statement_tokens = bisect.bisect_right(
                    code_token_lines, statement_end
                ) - bisect.bisect_left(code_token_lines, statement.lineno)
                block_hash = digest(ast.dump(statement, include_attributes=False))
                hashes.append(block_hash)
                blocks.append(
                    {
                        "hash": block_hash,
                        "start": statement.lineno,
                        "end": statement_end,
                        "tokens": statement_tokens,
                    }
                )
            fact["blocks"] = blocks
            fact["shingles"] = [
                digest("".join(hashes[i : i + 3]))
                for i in range(max(0, len(hashes) - 2))
            ]
            fact["cloneHash"] = digest(ast.dump(clone, include_attributes=False))
            fact["exactCloneHash"] = digest(normalized)
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            args = [*item.args.posonlyargs, *item.args.args, *item.args.kwonlyargs]
            if (
                node["kind"] == "method"
                and args
                and not any(
                    isinstance(d, ast.Name) and d.id == "staticmethod"
                    for d in item.decorator_list
                )
            ):
                args = args[1:]
            used = {
                x.id
                for x in ast.walk(item)
                if isinstance(x, ast.Name) and isinstance(x.ctx, ast.Load)
            }
            fact.update(
                parameters=len(args)
                + int(item.args.vararg is not None)
                + int(item.args.kwarg is not None),
                optional=len(item.args.defaults)
                + sum(x is not None for x in item.args.kw_defaults),
                flags=sum(
                    isinstance(a.annotation, ast.Name) and a.annotation.id == "bool"
                    for a in args
                ),
                unused=sum(a.arg not in used for a in args),
                signatureHash=digest(ast.dump(item.args, include_attributes=False)),
                decorated=bool(item.decorator_list),
            )
            fact["guards"] = guards
            fact["broadHandlers"] = broad_handlers
            fact["compatibility"] = compatibility
            fact["forwards"] = (
                len(item.body) == 1
                and isinstance(item.body[0], ast.Return)
                and isinstance(item.body[0].value, ast.Call)
            )
            decorators = {d.id for d in item.decorator_list if isinstance(d, ast.Name)}
            positional = [*item.args.posonlyargs, *item.args.args]
            receiver = (
                positional[0].arg
                if node["kind"] == "method"
                and positional
                and not decorators.intersection({"staticmethod", "classmethod"})
                else None
            )
            fields: set[str] = set()

            class Fields(ast.NodeVisitor):
                def visit(self, n: ast.AST) -> None:
                    if n is not item and isinstance(
                        n,
                        (
                            ast.FunctionDef,
                            ast.AsyncFunctionDef,
                            ast.ClassDef,
                            ast.Lambda,
                        ),
                    ):
                        return
                    super().visit(n)

                def visit_Call(self, n: ast.Call) -> None:
                    # A directly called receiver member is a method, not a field.
                    if not (
                        isinstance(n.func, ast.Attribute)
                        and isinstance(n.func.value, ast.Name)
                        and n.func.value.id == receiver
                    ):
                        self.visit(n.func)
                    for arg in n.args:
                        self.visit(arg)
                    for keyword in n.keywords:
                        self.visit(keyword.value)

                def visit_Attribute(self, n: ast.Attribute) -> None:
                    if isinstance(n.value, ast.Name) and n.value.id == receiver:
                        fields.add(digest(n.attr))
                    self.generic_visit(n)

            if receiver:
                Fields().visit(item)
            fact["fields"] = sorted(fields)
            if node["kind"] == "method":
                if decorators.intersection({"staticmethod", "classmethod"}):
                    fact["instance"] = False
                elif receiver and not item.decorator_list:
                    fact["instance"] = True
            positional_args = [*item.args.posonlyargs, *item.args.args]
            default_start = len(positional_args) - len(item.args.defaults)
            shape: list[dict[str, Any]] = []
            for i, arg in enumerate(positional_args):
                if (
                    receiver
                    and i == 0
                    or node["kind"] == "method"
                    and i == 0
                    and "classmethod" in decorators
                ):
                    continue
                entry: dict[str, Any] = {
                    "kind": "positional_only"
                    if i < len(item.args.posonlyargs)
                    else "positional",
                    "required": i < default_start,
                    "name": digest(arg.arg),
                }
                if i >= default_start:
                    entry["defaultHash"] = digest(
                        ast.dump(
                            item.args.defaults[i - default_start],
                            include_attributes=False,
                        )
                    )
                shape.append(entry)
            if item.args.vararg:
                shape.append(
                    {
                        "kind": "vararg",
                        "required": False,
                        "name": digest(item.args.vararg.arg),
                    }
                )
            for kwarg, default in zip(item.args.kwonlyargs, item.args.kw_defaults):
                entry = {
                    "kind": "keyword_only",
                    "required": default is None,
                    "name": digest(kwarg.arg),
                }
                if default is not None:
                    entry["defaultHash"] = digest(
                        ast.dump(default, include_attributes=False)
                    )
                shape.append(entry)
            if item.args.kwarg:
                shape.append(
                    {
                        "kind": "kwarg",
                        "required": False,
                        "name": digest(item.args.kwarg.arg),
                    }
                )
            fact["parametersShape"] = shape
        result[node["id"]] = fact
    return result
