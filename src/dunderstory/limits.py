"""Shared input limits and failures, available before native dependencies are loaded."""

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
