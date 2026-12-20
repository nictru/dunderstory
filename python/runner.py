"""Isolated, static Python repository scanner. One JSON request per process."""

from __future__ import annotations

import ast
import json
import io
import struct
import logging
import os
import sys
import tokenize
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
VENDOR = HERE / "vendor"
if not VENDOR.is_dir():
    VENDOR = HERE.parent / "dist" / "python" / "vendor"
sys.path.insert(0, str(VENDOR))
sys.path.insert(0, str(HERE))

import griffe  # noqa: E402
from relationships import resolve_relationships  # noqa: E402

logging.getLogger("griffe").disabled = True

MAX_FILE = 2 * 1024 * 1024
MAX_RESPONSE = 32 * 1024 * 1024
SKIP = {
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".tox",
    ".nox",
    "node_modules",
    "build",
    "dist",
}


class ScanError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def identity(path: str, kind: str, chain: list[str]) -> str:
    return json.dumps([path, kind, chain], ensure_ascii=False, separators=(",", ":"))


def imports(code: str, tree: ast.Module) -> list[str]:
    result: list[str] = []

    # Control-flow blocks can contain module-scope imports; nested scopes cannot.
    def walk(node: ast.AST) -> None:
        if isinstance(
            node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
        ):
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            result.append(ast.get_source_segment(code, node) or ast.unparse(node))
            return
        for child in ast.iter_child_nodes(node):
            walk(child)

    walk(tree)
    return result


class VirtualEntry:
    def __init__(self, path: Path, directory: bool):
        self.path = str(path)
        self.name = path.name
        self.directory = directory

    def is_symlink(self) -> bool:
        return False

    def is_file(self, follow_symlinks: bool = False) -> bool:
        return not self.directory

    def is_dir(self, follow_symlinks: bool = False) -> bool:
        return self.directory


def scan(
    root: Path,
    sources: dict[str, str] | None = None,
    files: dict[str, bytes] | None = None,
    trees_out: dict[str, ast.Module] | None = None,
) -> dict[str, Any]:
    trees: dict[str, ast.Module] = {}
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ScanError("root", "The selected path is not a directory.")
    issues: list[dict[str, str]] = []
    files_seen = 0
    files_parsed = 0
    nodes: list[dict[str, Any]] = []
    root_name = root.name or str(root)

    def issue(path: Path, code: str, message: str) -> None:
        issues.append(
            {
                "path": path.relative_to(root)
                .as_posix()
                .encode("utf-8", "replace")
                .decode("utf-8"),
                "code": code,
                "message": message.encode("utf-8", "replace").decode("utf-8"),
            }
        )

    def make_node(
        path: str,
        kind: str,
        name: str,
        chain: list[str],
        parent_id: str | None,
        public: bool,
    ) -> dict[str, Any]:
        return {
            "id": identity(path, kind, chain),
            "parentId": parent_id,
            "kind": kind,
            "name": name,
            "qualifiedName": ".".join(chain),
            "public": public,
            "attributes": [],
            "imports": [],
            "bases": [],
        }

    def span(path: str, start: int | None, end: int | None) -> dict[str, Any] | None:
        if start is None or end is None or start < 1 or end < start:
            return None
        return {"path": path, "startLine": start, "endLine": end}

    def project(obj: Any, node: dict[str, Any], path: str, chain: list[str]) -> None:
        for member in obj.members.values():
            if isinstance(member, griffe.Alias):
                continue
            if isinstance(member, griffe.Attribute):
                attr: dict[str, Any] = {
                    "name": member.name,
                    "public": bool(member.is_public),
                }
                if member.annotation is not None:
                    attr["annotation"] = str(member.annotation)
                if member.docstring:
                    attr["doc"] = member.docstring.value
                source = span(path, member.lineno, member.endlineno)
                if source:
                    attr["source"] = source
                node["attributes"].append(attr)
            elif isinstance(member, (griffe.Class, griffe.Function)):
                kind = (
                    "class"
                    if isinstance(member, griffe.Class)
                    else ("method" if isinstance(obj, griffe.Class) else "function")
                )
                child_chain = [*chain, member.name]
                child = make_node(
                    path,
                    kind,
                    member.name,
                    child_chain,
                    node["id"],
                    bool(member.is_public),
                )
                source = span(path, member.lineno, member.endlineno)
                if source:
                    child["source"] = source
                if member.docstring:
                    child["doc"] = member.docstring.value
                if isinstance(member, griffe.Class):
                    child["bases"] = [str(base) for base in member.bases]
                else:
                    child["signature"] = member.signature()
                nodes.append(child)
                if isinstance(member, griffe.Class):
                    project(member, child, path, child_chain)

    def visit(path: Path, node: dict[str, Any], parent: Any) -> Any:
        nonlocal files_seen, files_parsed
        files_seen += 1
        relative = path.relative_to(root).as_posix()
        original = node.copy()
        node["attributes"] = []
        node_count = len(nodes)
        try:
            raw = files[relative] if files is not None else None
            if (len(raw) if raw is not None else path.stat().st_size) > MAX_FILE:
                issue(path, "limit", "File exceeds the 2 MiB scan limit.")
                return None
            if raw is not None:
                encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
                code = raw.decode(encoding)
            else:
                with tokenize.open(path) as stream:
                    code = stream.read()
            tree = ast.parse(code)
            module_imports = imports(code, tree)
            module = griffe.visit(node["name"], path, code, parent=parent)
            node["source"] = {
                "path": relative,
                "startLine": 1,
                "endLine": max(1, len(code.splitlines())),
            }
            node["imports"] = module_imports
            if module.docstring:
                node["doc"] = module.docstring.value
            project(module, node, relative, node["qualifiedName"].split("."))
            trees[relative] = tree
            if trees_out is not None:
                trees_out[relative] = tree
            if sources is not None:
                sources[relative] = code
            files_parsed += 1
            return module
        except SyntaxError as exc:
            issue(
                path,
                "encoding" if "encoding" in exc.msg.lower() else "syntax",
                f"{exc.msg} (line {exc.lineno or 1})",
            )
        except UnicodeError as exc:
            issue(path, "encoding", str(exc))
        except (OSError, ValueError) as exc:
            issue(path, "unreadable", str(exc))
        except Exception as exc:
            issue(path, "parse", f"{type(exc).__name__}: {exc}")
        node.clear()
        node.update(original)
        del nodes[node_count:]
        return None

    def directory(
        path: Path,
        parent_node: dict[str, Any] | None,
        parent_module: Any,
        chain: list[str],
    ) -> bool:
        try:
            if files is None:
                entries: Any = sorted(os.scandir(path), key=lambda entry: entry.name)
            else:
                rel_dir = (
                    "" if path == root else path.relative_to(root).as_posix() + "/"
                )
                children: dict[str, bool] = {}
                for filename in files:
                    if filename.startswith(rel_dir):
                        remainder = filename[len(rel_dir) :]
                        name, sep, _ = remainder.partition("/")
                        children[name] = bool(sep)
                entries = [
                    VirtualEntry(path / name, is_dir)
                    for name, is_dir in sorted(children.items())
                ]
        except OSError as exc:
            issue(path, "unreadable", str(exc))
            return False
        entries = [entry for entry in entries if not entry.is_symlink()]
        if files is None and (path / "pyvenv.cfg").exists():
            entries = []
        init = next(
            (
                Path(e.path)
                for e in entries
                if e.name == "__init__.py" and e.is_file(follow_symlinks=False)
            ),
            None,
        )
        kind = "package" if init else "folder"
        rel = "." if path == root else path.relative_to(root).as_posix()
        new_chain = [*chain, path.name or root_name]
        node = make_node(
            rel,
            kind,
            path.name or root_name,
            new_chain,
            parent_node["id"] if parent_node else None,
            not (path.name or root_name).startswith("_"),
        )
        insert_at = len(nodes)
        nodes.append(node)
        current_module = visit(init, node, parent_module) if init else None
        for entry in entries:
            child_path = Path(entry.path)
            try:
                entry.name.encode("utf-8")
                if "\\" in entry.name or (len(entry.name) > 1 and entry.name[1] == ":"):
                    issue(
                        child_path,
                        "path",
                        "Unsupported path separator or drive prefix.",
                    )
                    continue
            except UnicodeEncodeError:
                issue(
                    child_path,
                    "encoding",
                    "Filename cannot be represented as UTF-8; skipped.",
                )
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    if entry.name in SKIP or (
                        files is None and (child_path / "pyvenv.cfg").exists()
                    ):
                        continue
                    directory(child_path, node, current_module, new_chain)
                elif (
                    entry.is_file(follow_symlinks=False)
                    and entry.name.endswith(".py")
                    and entry.name != "__init__.py"
                ):
                    name = child_path.stem
                    child_chain = [*new_chain, name]
                    child = make_node(
                        child_path.relative_to(root).as_posix(),
                        "module",
                        name,
                        child_chain,
                        node["id"],
                        not name.startswith("_"),
                    )
                    before = len(nodes)
                    nodes.append(child)
                    if visit(child_path, child, current_module) is None:
                        del nodes[before:]
            except OSError as exc:
                issue(child_path, "unreadable", str(exc))
        if parent_node is not None and len(nodes) == insert_at + 1 and not init:
            nodes.pop()
            return False
        return True

    directory(root, None, None, [])
    if not nodes:
        raise ScanError("unreadable", "Could not read the selected folder.")
    if files_seen and not files_parsed:
        detail = "; ".join(f"{item['path']}: {item['message']}" for item in issues[:3])
        raise ScanError(
            "scan_failed", f"All {files_seen} Python files failed to scan. {detail}"
        )
    try:
        relationships = resolve_relationships(nodes, trees)
    except Exception as exc:
        relationships = []
        issue(
            root, "relationships", f"Relationship analysis failed: {type(exc).__name__}"
        )
    return {
        "v": 1,
        "relationships": relationships,
        "rootId": nodes[0]["id"],
        "nodes": nodes,
        "issues": issues,
        "filesSeen": files_seen,
        "filesParsed": files_parsed,
    }


def framed() -> int:
    stream = sys.stdin.buffer
    header_size = stream.read(4)
    if len(header_size) != 4:
        raise ScanError("request", "Missing frame header.")
    size = struct.unpack(">I", header_size)[0]
    if size > 4 * 1024 * 1024:
        raise ScanError("limit", "Manifest exceeds limit.")
    header = json.loads(stream.read(size))
    if (
        not isinstance(header, dict)
        or set(header) != {"root", "files"}
        or not isinstance(header["root"], str)
        or not Path(header["root"]).is_absolute()
        or not isinstance(header["files"], list)
    ):
        raise ScanError("request", "Invalid manifest.")
    files: dict[str, bytes] = {}
    total = 0
    for entry in header["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "size"}:
            raise ScanError("request", "Invalid file entry.")
        name, length = entry["path"], entry["size"]
        if (
            not isinstance(name, str)
            or not name.endswith(".py")
            or "\\" in name
            or any(part in ("", ".", "..") or part in SKIP for part in name.split("/"))
            or name in files
            or type(length) is not int
            or length < 0
            or length > MAX_FILE
        ):
            raise ScanError("request", "Invalid file entry.")
        total += length
        if total > MAX_RESPONSE:
            raise ScanError("limit", "Input exceeds 32 MiB.")
        data = stream.read(length)
        if len(data) != length:
            raise ScanError("request", "Incomplete file frame.")
        files[name] = data
    if stream.read(1):
        raise ScanError("request", "Trailing input.")
    sources: dict[str, str] = {}
    trees: dict[str, ast.Module] = {}
    result = scan(Path(header["root"]), sources, files, trees)
    from facts import extract_facts

    facts: dict[str, dict[str, Any]] = {}
    nodes_by_path: dict[str, list[dict[str, Any]]] = {}
    for node in result["nodes"]:
        source_path = node.get("source", {}).get("path")
        if source_path:
            nodes_by_path.setdefault(source_path, []).append(node)
    for relative, tree in trees.items():
        try:
            file_nodes = nodes_by_path.get(relative, [])
            facts.update(
                extract_facts(
                    file_nodes, {relative: tree}, {relative: sources[relative]}
                )
            )
        except Exception:
            result["issues"].append(
                {
                    "path": relative,
                    "code": "facts",
                    "message": "Static facts could not be extracted for this file.",
                }
            )
    payload = json.dumps(
        {
            "snapshot": result,
            "sources": sources,
            "facts": facts,
            "grammar": f"{sys.version_info.major}.{sys.version_info.minor}",
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    if len(payload.encode("utf-8")) > 2 * MAX_RESPONSE:
        raise ScanError("limit", "Output exceeds limit.")
    sys.stdout.write(payload + "\n")
    return 0


def main() -> int:
    try:
        if "--framed" in sys.argv:
            return framed()
        request = json.load(sys.stdin)
        if (
            not isinstance(request, dict)
            or set(request) != {"root", "v"}
            or type(request.get("v")) is not int
            or request["v"] != 1
            or not isinstance(request.get("root"), str)
            or not Path(request["root"]).is_absolute()
        ):
            raise ScanError(
                "request", "Expected version 1 and an absolute root directory."
            )
        # The host scores the same decoded bytes as Griffe, even during a concurrent save.
        sources: dict[str, str] | None = {} if "--with-sources" in sys.argv else None
        result = scan(Path(request["root"]), sources)
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        if len(encoded.encode("utf-8")) + 1 > MAX_RESPONSE:
            raise ScanError(
                "limit", "Scan output exceeds 32 MiB; select a smaller folder."
            )
        if sources is not None:
            payload = json.dumps(sources, ensure_ascii=False, separators=(",", ":"))
            if len(payload.encode("utf-8")) > MAX_RESPONSE:
                result["issues"].append(
                    {
                        "code": "complexity",
                        "message": "Complexity input exceeds 32 MiB. Choose a smaller folder.",
                    }
                )
                encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
                payload = "{}"
            encoded = f'{{"snapshot":{encoded},"sources":{payload}}}'
        sys.stdout.write(encoded + "\n")
        return 0
    except Exception as exc:
        code = exc.code if isinstance(exc, ScanError) else "scan_failed"
        sys.stdout.write(
            json.dumps(
                {"v": 1, "error": {"code": code, "message": str(exc)}},
                ensure_ascii=False,
            )
            + "\n"
        )
        return 1


if __name__ == "__main__":
    getattr(sys.stdin, "reconfigure")(encoding="utf-8")
    getattr(sys.stdout, "reconfigure")(encoding="utf-8")
    raise SystemExit(main())
