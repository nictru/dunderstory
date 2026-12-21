import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from dunderstory.inventory import Changed, _capture, matches
from dunderstory.repository import Repository, git


def test_portable_git_discovery(tree):
    assert Path(git(tree.root, "rev-parse", "--show-toplevel").decode().strip()).resolve() == tree.root
    assert Repository.open(tree.root).git_root == tree.root


@pytest.mark.parametrize("changed", [False, True])
def test_capture_compares_handle_change_times_only_with_each_other(tmp_path, monkeypatch, changed):
    file = tmp_path.resolve() / "saved.py"
    file.write_bytes(b"pass\n")
    path_info = file.lstat()
    original = os.fstat
    times = iter((100, 101 if changed else 100))

    def handle_stat(fd):
        info = original(fd)
        if not os.path.samestat(info, path_info):
            return info
        return SimpleNamespace(
            st_dev=info.st_dev,
            st_ino=info.st_ino,
            st_size=info.st_size,
            st_mtime_ns=info.st_mtime_ns,
            st_ctime_ns=next(times),
        )

    monkeypatch.setattr(os, "fstat", handle_stat)
    if changed:
        with pytest.raises(Changed):
            _capture(file)
    else:
        content, _ = _capture(file)
        assert content == b"pass\n"


def test_saved_untracked_staged_ignored_and_capped_scope(tree):
    root = tree.root
    file = tree.write("src/shop/café.py", "original")
    gone = tree.write("src/shop/gone.py", "deleted")
    tree.write("src/admin/main.py", "admin")
    tree.write("outside.py", "outside")
    tree.write(".gitignore", "ignored.py\n")
    first = tree.commit()
    file.write_text("staged")
    tree.git("add", "src/shop/café.py")
    file.write_text("saved")
    tree.write("src/shop/new.py", "new")
    tree.write("src/shop/ignored.py", "ignored")
    gone.unlink()
    before = tree.git("status", "--porcelain")
    wide = Repository.open(file.parent, root)
    assert wide.root == root and wide.focus == "src/shop"
    assert "src/admin/main.py" in wide.read([])[0]
    cap = Repository.open(file.parent, root / "src")
    assert cap.focus == "shop" and cap.prefix == "src"
    assert cap.read([]) == ({"admin/main.py": b"admin", "shop/café.py": b"saved", "shop/new.py": b"new"}, [])
    assert cap.read(["admin/**"], first) == ({"shop/café.py": b"original", "shop/gone.py": b"deleted"}, [])
    assert cap.resolve() == cap.resolve("main") == first
    assert cap.refs() == ["refs/heads/main"]
    for ref in ["--help", "HEAD~1", "unavailable"]:
        with pytest.raises(ValueError, match="known Git ref"):
            cap.resolve(ref)
    assert tree.git("status", "--porcelain") == before
    tree.git("tag", "main")
    with pytest.raises(ValueError, match="Ambiguous"):
        cap.resolve("main")


def test_sparse_and_linked_worktree(tree, tmp_path):
    tree.write("missing/sparse.py", "skip")
    tree.write("present.py", "first")
    oid = tree.commit()
    linked = tmp_path / "linked"
    tree.git("worktree", "add", "-qb", "linked", linked)
    tree.git("-C", linked, "update-index", "--skip-worktree", "missing/sparse.py")
    shutil.rmtree(linked / "missing")
    (linked / "present.py").write_text("linked")
    nested = linked / "nested"
    tree.git("init", "-q", nested)
    (nested / "foreign.py").write_text("foreign")
    assert Repository.open(nested, linked).read([])[0] == {"foreign.py": b"foreign"}
    repo = Repository.open(linked)
    files, issues = repo.read([])
    assert files == {"present.py": b"linked"}
    assert {i["path"] for i in issues} == {"nested", "missing/sparse.py"}
    assert list(repo.read([], oid)[0]) == ["missing/sparse.py", "present.py"]


def test_non_git_boundaries(tmp_path):
    root = tmp_path / "project"
    for name in ["main.py", "other/tests/test_a.py", ".tox/work.py", "env2/pyvenv.cfg", "env2/lib/work.py"]:
        file = root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.touch()
    (root / "large.py").write_bytes(bytes(2 * 1024 * 1024 + 1))
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "private.py").touch()
    try:
        (root / "escape").symlink_to(outside, target_is_directory=True)
        (root / "link.py").symlink_to(outside / "private.py")
    except OSError:
        if os.name != "nt":
            raise
    for place in [outside, root / "escape"]:
        if place.exists():
            with pytest.raises(ValueError, match="inside"):
                Repository.open(place, root)
    files, issues = Repository.open(root).read(["**/tests/**"])
    assert files == {"main.py": b""}
    assert [issue["path"] for issue in issues] == ["large.py"]
    assert matches("base.py", ["**/*.py"]) and matches("src/a/test1.py", ["src/**/test?.py"])
    assert not matches("docs/test12.py", ["**/test?.py"]) and not matches("docs/src/a.py", ["src/**"])


def test_history_renames_merges_venvs_and_deletions(tree):
    tree.write("src/a.py", "initial")
    tree.write("src/virtual/pyvenv.cfg", "")
    tree.write("src/virtual/ignored.py", "initial")
    first = tree.commit()
    tree.git("branch", "topic")
    tree.write("outside.py", "ignored")
    tree.commit()
    tree.write("src/virtual/ignored.py", "updated")
    tree.commit()
    tree.git("checkout", "-q", "topic")
    tree.git("mv", "src/a.py", "src/b.py")
    topic = tree.commit()
    tree.git("checkout", "-q", "main")
    tree.git("merge", "-q", "--no-ff", "-m", "merge", "topic")
    merge = tree.git("rev-parse", "HEAD")
    (tree.root / "src/b.py").unlink()
    deleted = tree.commit()
    repo = Repository.open(tree.root / "src")
    assert [(r["id"], r["paths"]) for r in repo.history([])["rows"]] == [
        (deleted, ["b.py"]),
        (merge, ["a.py", "b.py"]),
        (first, ["a.py"]),
    ]
    assert [r["id"] for r in repo.history([], revision=topic)["rows"]] == [topic, first]
    assert repo.history([], since="2999-01-01")["rows"] == []
    assert repo.resolve("topic", True) == topic


def test_shallow_boundary_and_missing_blobs_are_gaps(tree, tmp_path):
    for i in range(3):
        tree.write("a.py", str(i))
        tree.commit()
    clone = tmp_path / "shallow"
    tree.git("clone", "-q", "--depth=2", "--no-local", tree.root, clone)
    history = Repository.open(clone).history([])
    assert history["shallow"] and [r["id"] for r in history["rows"]] == [tree.git("rev-parse", "HEAD")]
    # Exercise a real partial clone. Local repositories may pack loose objects
    # during maintenance, so deleting individual object files is unreliable.
    tree.git("config", "uploadpack.allowFilter", "true")
    partial = tmp_path / "partial"
    tree.git("clone", "-q", "--no-local", "--no-checkout", "--filter=blob:none", tree.root, partial)
    tree.git("-C", partial, "config", "protocol.file.allow", "always")
    previous = tree.git("rev-parse", "HEAD~1")
    blob = tree.git("rev-parse", previous + ":a.py")

    def missing():
        return tree.git("-C", partial, "rev-list", "--objects", "--missing=print", "HEAD").splitlines()

    assert "?" + blob in missing()
    files, issues = Repository.open(partial).read([], previous)
    assert not files and [i["path"] for i in issues] == ["a.py"]
    assert tree.git("cat-file", "-t", blob) == "blob"
    assert "?" + blob in missing()


def test_environment_and_filters(tree, monkeypatch):
    tree.write("subject.py", "content")
    tree.write(".gitattributes", "subject.py filter=marker\n")
    oid = tree.commit()
    tree.git("config", "filter.marker.smudge", "exit 1")
    tree.git("config", "filter.marker.required", "true")
    tree.git("config", "core.fsmonitor", "unexpected-monitor")
    monkeypatch.setenv("GIT_DIR", str(tree.root / "missing"))
    repo = Repository.open(tree.root)
    assert repo.read([])[0] == repo.read([], oid)[0] == {"subject.py": b"content"}
    assert repo.resolve() == oid


def test_unmerged_index(tree):
    tree.write("conflict.py", "original")
    oid = tree.commit()
    blob = tree.git("rev-parse", "HEAD:conflict.py")
    tree.git("update-index", "--force-remove", "conflict.py")
    tree.git(
        "update-index",
        "--index-info",
        data=f"100644 {blob} 1\tconflict.py\n100644 {blob} 2\tconflict.py\n".encode(),
    )
    repo = Repository.open(tree.root)
    assert "conflict.py" in repo.read([], oid)[0]
    files, issues = repo.read([])
    assert not files and len(issues) == 1 and "unresolved" in issues[0]["message"]


def test_timeline_limits(tree):
    for i in range(31):
        tree.write("change.py", f"x = {i}\n")
        tree.commit()
    tree.write("README.md", "docs")
    tree.commit()
    repo = Repository.open(tree.root)
    recent = repo.history([])["rows"]
    assert len(recent) == 30 and recent[0]["id"] == tree.git("rev-parse", "HEAD~1")
    assert len(repo.history([], 300, "2000-01-01", "2100-01-01")["rows"]) == 31
