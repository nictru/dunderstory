import subprocess
from pathlib import Path

import pytest


class Worktree:
    def __init__(self, root: Path):
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        self.git("init", "-q", "--initial-branch=main")
        self.git("config", "user.name", "Dunderstory")
        self.git("config", "user.email", "dunderstory@example.com")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.autocrlf", "false")

    def git(self, *args, data=None) -> str:
        return subprocess.check_output(["git", "-C", self.root, *args], input=data).decode().strip()

    def write(self, path: str, text: str) -> Path:
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8", newline="\n")
        return file

    def commit(self, message="change") -> str:
        self.git("add", "-A")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")


@pytest.fixture
def tree(tmp_path):
    return Worktree(tmp_path / "project")
