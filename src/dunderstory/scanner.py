"""Extract static facts from a single captured set of source bytes."""

from __future__ import annotations

import ast
import io
import json
import logging
import sys
import tokenize
from pathlib import Path
from typing import Any

import griffe
from complexipy import FunctionComplexity, code_complexity

from .facts import extract_facts
from .inventory import safe
from .limits import MAX_FILE, MAX_RESPONSE, SKIP, ScanError
from .relationships import ModuleName, resolve_relationships

logging.getLogger("griffe").disabled = True

Row = dict[str, Any]


def _imports(code: str, tree: ast.Module) -> list[str]:
    result: list[str] = []

    # Control-flow blocks can contain module-scope imports. Nested scopes cannot.
    def walk(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            result.append(ast.get_source_segment(code, node) or ast.unparse(node))
            return
        for child in ast.iter_child_nodes(node):
            walk(child)

    walk(tree)
    return result


def _node(path: str, kind: str, chain: list[str], parent: Row | None, public: bool) -> Row:
    return {
        "id": json.dumps(
            [path, kind, chain if kind != "folder" else []], ensure_ascii=False, separators=(",", ":")
        ),
        "parentId": parent["id"] if parent else None,
        "kind": kind,
        "name": chain[-1],
        "qualifiedName": ".".join(chain),
        "public": public,
        "attributes": [],
        "imports": [],
        "bases": [],
    }


def _details(member: griffe.Object, path: str) -> Row:
    start, end = member.lineno, member.endlineno
    result: Row = {}
    if start and end and start > 0 and end >= start:
        result["source"] = {"path": path, "startLine": start, "endLine": end}
    if member.docstring:
        result["doc"] = member.docstring.value
    return result


def _members(
    obj: griffe.Module | griffe.Class, node: Row, path: str, chain: list[str], nodes: list[Row]
) -> None:
    for member in obj.members.values():
        if isinstance(member, griffe.Alias):
            continue
        if isinstance(member, griffe.Attribute):
            attr = {"name": member.name, "public": bool(member.is_public), **_details(member, path)}
            if member.annotation is not None:
                attr["annotation"] = str(member.annotation)
            node["attributes"].append(attr)
        elif isinstance(member, (griffe.Class, griffe.Function)):
            kind = (
                "class"
                if isinstance(member, griffe.Class)
                else "method"
                if isinstance(obj, griffe.Class)
                else "function"
            )
            child_chain = [*chain, member.name]
            child = _node(path, kind, child_chain, node, bool(member.is_public))
            child.update(_details(member, path))
            nodes.append(child)
            if isinstance(member, griffe.Class):
                child["bases"] = [str(base) for base in member.bases]
                _members(member, child, path, child_chain, nodes)
            else:
                child["signature"] = member.signature()


def _score(score: FunctionComplexity) -> Row:
    lines: dict[int, int] = {}
    for entry in score.line_complexities:
        if entry.complexity and score.line_start <= entry.line <= score.line_end:
            lines[entry.line] = lines.get(entry.line, 0) + entry.complexity
    return {
        "score": score.complexity,
        "lines": [{"line": line, "points": points} for line, points in lines.items()],
    }


def _complexity(nodes: list[Row], text: str) -> None:
    # Match decorated definitions by the range Griffe actually mapped.
    pending = {
        (n["source"]["startLine"], n["source"]["endLine"], n["name"]): n
        for n in nodes
        if n["kind"] in ("function", "method") and "source" in n
    }
    for fn in code_complexity(text, with_plans=False).functions:
        key = fn.line_start, fn.line_end, fn.name.split("::")[-1]
        if node := pending.pop(key, None):
            node["complexity"] = _score(fn)
    if not pending:
        return
    # Ask Complexipy which missing definitions it actually suppressed. The
    # second pass is evidence of a directive, never a measured score.
    for fn in code_complexity(text, no_ignore=True, with_plans=False).functions:
        key = fn.line_start, fn.line_end, fn.name.split("::")[-1]
        if key in pending:
            pending[key]["complexitySuppression"] = {"scoreWithoutIgnore": fn.complexity}


def _layout_folders(root: Path, files: dict[str, bytes]) -> set[Path]:
    """Omit layout prefixes while retaining actual packages, including src/__init__.py."""
    if "__init__.py" in files:
        return set()
    if "src/__init__.py" in files:
        return {root}
    return {root, root / "src"}


class Scanner:
    def __init__(self, root: Path, files: dict[str, bytes]):
        self.root, self.files = root, files
        self.trees: dict[str, ast.Module] = {}
        self.module_names: dict[str, ModuleName] = {}
        self.layout_folders = _layout_folders(root, files)
        self.nodes: list[Row] = []
        self.issues: list[Row] = []
        self.facts: dict[str, Row] = {}
        # Build the directory index once, including historical paths absent on disk.
        self.children: dict[Path, set[Path]] = {root: set()}
        for name in files:
            if not name.endswith(".py") or not safe(name) or any(part in SKIP for part in name.split("/")):
                raise ScanError("request", "Invalid admitted Python file.")
            path = root / name
            if not path.is_relative_to(root):
                raise ScanError("request", "Invalid admitted Python file.")
            while path != root:
                children = self.children.setdefault(path.parent, set())
                if path in children:
                    break
                children.add(path)
                path = path.parent

    def issue(self, path: str, code: str, message: str) -> None:
        self.issues.append(
            {"path": path, "code": code, "message": message.encode("utf-8", "replace").decode("utf-8")}
        )

    def _visit(
        self, path: Path, node: Row, parent: griffe.Module | None, chain: list[str]
    ) -> griffe.Module | None:
        relative = path.relative_to(self.root).as_posix()
        raw = self.files[relative]
        if len(raw) > MAX_FILE:
            self.issue(relative, "limit", "File exceeds the 2 MiB scan limit.")
            return None
        # Build the whole module separately so one failed projection cannot leave half a subtree.
        module_node = {**node, "attributes": []}
        group = [module_node]
        try:
            encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
            code = raw.decode(encoding)
            tree = ast.parse(code)
            module = griffe.visit(node["name"], path, code, parent=parent)
            module_node["source"] = {
                "path": relative,
                "startLine": 1,
                "endLine": max(1, len(code.splitlines())),
            }
            module_node["imports"] = _imports(code, tree)
            if module.docstring:
                module_node["doc"] = module.docstring.value
            _members(module, module_node, relative, chain, group)
        except SyntaxError as exc:
            reason = "encoding" if "encoding" in exc.msg.lower() else "syntax"
            self.issue(relative, reason, f"{exc.msg} (line {exc.lineno or 1})")
            return None
        except UnicodeError as exc:
            self.issue(relative, "encoding", str(exc))
            return None
        except (OSError, ValueError) as exc:
            self.issue(relative, "unreadable", str(exc))
            return None
        except Exception as exc:
            self.issue(relative, "parse", f"{type(exc).__name__}: {exc}")
            return None
        node.update(module_node)
        self.nodes.extend(group[1:])
        self.trees[relative] = tree
        self.module_names[relative] = tuple(chain)
        try:
            self.facts.update(extract_facts([n for n in group if "source" in n], tree, code))
        except Exception:
            self.issue(relative, "facts", "Static facts could not be extracted for this file.")
        try:
            _complexity(group, code)
        except Exception:
            self.issue(relative, "complexity", "Complexipy could not score this file.")
        return module

    def _directory(
        self, path: Path, parent: Row | None, parent_module: griffe.Module | None, chain: list[str]
    ) -> None:
        entries = self.children[path]
        init = path / "__init__.py"
        kind = "package" if init in entries else "folder"
        name = path.name or str(path)
        directory_chain = [*chain, name]
        node = _node(
            path.relative_to(self.root).as_posix(), kind, directory_chain, parent, not name.startswith("_")
        )
        self.nodes.append(node)
        if path not in self.layout_folders:
            chain = directory_chain
        module = self._visit(init, node, parent_module, chain) if init in entries else None
        for child in sorted(entries, key=lambda entry: entry.name):
            if child in self.children:
                self._directory(child, node, module, chain)
            elif child != init:
                self._module(child, node, module, [*chain, child.stem])
        if parent and kind == "folder" and self.nodes[-1] is node:
            self.nodes.pop()

    def _module(self, path: Path, parent: Row, module: griffe.Module | None, chain: list[str]) -> None:
        relative = path.relative_to(self.root).as_posix()
        item = _node(relative, "module", chain, parent, not path.stem.startswith("_"))
        self.nodes.append(item)
        if self._visit(path, item, module, chain) is None:
            self.nodes.pop()

    def analyze(self) -> Row:
        self._directory(self.root, None, None, [])
        if self.files and not self.trees:
            detail = "; ".join(f"{item['path']}: {item['message']}" for item in self.issues[:3])
            raise ScanError("scan_failed", f"All {len(self.files)} Python files failed to scan. {detail}")
        try:
            relationships = resolve_relationships(self.nodes, self.trees, self.module_names)
        except Exception as exc:
            relationships = []
            self.issue(".", "relationships", f"Relationship analysis failed: {type(exc).__name__}")
        snapshot = {
            "v": 1,
            "relationships": relationships,
            "rootId": self.nodes[0]["id"],
            "nodes": self.nodes,
            "issues": self.issues,
            "filesSeen": len(self.files),
            "filesParsed": len(self.trees),
        }
        return {
            "snapshot": snapshot,
            "facts": self.facts,
            "grammar": f"{sys.version_info.major}.{sys.version_info.minor}",
        }


def analyze_files(root: Path, files: dict[str, bytes]) -> Row:
    if not root.is_absolute() or sum(map(len, files.values())) > MAX_RESPONSE:
        raise ScanError("limit", "Invalid analysis root or input above 32 MiB.")
    return Scanner(root, files).analyze()
