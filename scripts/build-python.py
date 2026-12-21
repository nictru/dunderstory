"""Build the public wheel and package that same artifact for the editor."""

import json
import re
import shutil
import subprocess
import tomllib
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VSCODE = ROOT / "packages/vscode"
OUTPUT = VSCODE / "dist/python"


# One universal VSIX. The host fetches just its pinned uv wheel on first use.
PYTHON = "3.14.11"
# Keys are the system and architecture names used by uv's CPython catalog.
HOST_WHEELS = {
    "macos-aarch64-none": "macosx_11_0_arm64",
    "macos-x86_64-none": "macosx_10_12_x86_64",
    "windows-x86_64-none": "win_amd64",
    "windows-x86-none": "win32",
    "linux-x86_64-gnu": "manylinux_2_17_x86_64",
    "linux-x86_64-musl": "musllinux_1_1_x86_64",
    "linux-aarch64-gnu": "manylinux_2_17_aarch64",
    "linux-aarch64-musl": "musllinux_1_1_aarch64",
    "linux-armv7-gnueabihf": "manylinux_2_17_armv7l",
    "linux-powerpc64le-gnu": "manylinux_2_17_ppc64le",
    "linux-s390x-gnu": "manylinux_2_17_s390x",
    "linux-riscv64gc-gnu": "manylinux_2_31_riscv64",
}


def runtime_manifest(uv: dict) -> dict:
    by_tag = defaultdict(list)
    for wheel in uv["wheels"]:
        tags = wheel["url"].rsplit("-", 1)[1].removesuffix(".whl").split(".")
        for tag in tags:
            by_tag[tag].append((len(tags), wheel))
    hosts = {}
    for host, tag in HOST_WHEELS.items():
        if tag not in by_tag:
            raise ValueError(f"No locked uv wheel for {host}")
        # Prefer the most specific wheel when several share a tag.
        _, wheel = min(by_tag[tag], key=lambda item: item[0])
        if not wheel["url"].startswith("https://files.pythonhosted.org/packages/") or not re.fullmatch(
            "sha256:[0-9a-f]{64}", wheel["hash"]
        ):
            raise ValueError(f"Invalid uv download for {host}")
        hosts[host] = {"url": wheel["url"], "size": wheel["size"], "sha256": wheel["hash"][7:]}
    return {"uv": uv["version"], "python": PYTHON, "hosts": hosts}


def wheel_targets(native: dict) -> dict[str, list[str]]:
    """Preflight the managed interpreter before uv selects a wheel."""
    targets: dict[str, list[str]] = defaultdict(list)
    for wheel in native["wheels"]:
        _, _, abi, platforms = wheel["url"].removesuffix(".whl").rsplit("-", 3)
        targets[abi].extend(platforms.split("."))
    return targets


def build():
    manifest = json.loads((VSCODE / "package.json").read_text(encoding="utf-8"))
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    if any(manifest[key] != project[key] for key in ("name", "version")):
        raise ValueError("The extension and Python project must share their name and version.")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    subprocess.run(["uv", "build", "--wheel", "--out-dir", "dist"], cwd=ROOT, check=True)
    wheel = f"{project['name']}-{project['version']}-py3-none-any.whl"
    shutil.copyfile(ROOT / "dist" / wheel, OUTPUT / wheel)
    shutil.copyfile(VSCODE / "bootstrap.py", OUTPUT / "bootstrap.py")
    # Only the console entry point imports Typer.
    requirements = subprocess.check_output(
        [
            "uv",
            "export",
            "--locked",
            "--no-dev",
            "--no-emit-project",
            "--no-header",
            "--no-annotate",
            "--prune",
            "typer",
            "--format",
            "requirements.txt",
        ],
        cwd=ROOT,
    )
    (OUTPUT / "requirements.txt").write_bytes(requirements)
    lock = tomllib.loads((ROOT / "uv.lock").read_text(encoding="utf-8"))
    packages = {p["name"]: p for p in lock["package"]}
    (OUTPUT / "platforms.json").write_text(
        json.dumps(wheel_targets(packages["complexipy"])), encoding="utf-8"
    )
    (OUTPUT / "runtime.json").write_text(json.dumps(runtime_manifest(packages["uv"])), encoding="utf-8")


if __name__ == "__main__":
    build()
