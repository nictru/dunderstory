"""Exercise the artifact as an end user would, without an editable install or Node."""

import json
import os
import shutil
import subprocess
import sys
import tomllib
from email.parser import BytesParser
from pathlib import Path
from runpy import run_path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]


def test_installed_wheel_via_uvx(tmp_path):
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    version = project["version"]
    wheel = ROOT / "dist" / f"dunderstory-{version}-py3-none-any.whl"
    with ZipFile(wheel) as archive:
        assert all(
            name.startswith(("dunderstory/", f"dunderstory-{version}.dist-info/"))
            for name in archive.namelist()
        )
        assert "dunderstory/cli.py" in archive.namelist() and "dunderstory/bridge.py" in archive.namelist()
        metadata = BytesParser().parsebytes(archive.read(f"dunderstory-{version}.dist-info/METADATA"))
        assert not any(item.startswith("uv") for item in metadata.get_all("Requires-Dist"))
        assert not any(name.endswith((".wasm", ".ts", ".pyc", ".js")) for name in archive.namelist())
    root = tmp_path / "Café 商店"
    shutil.copytree(ROOT / "fixtures/shop-project", root)
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("PYTHONPATH", "VIRTUAL_ENV", "UV_PROJECT_ENVIRONMENT")
    }
    env["PYTHONIOENCODING"] = "cp1252"

    def run(*args):
        return subprocess.check_output(
            [
                "uv",
                "--no-config",
                "tool",
                "run",
                "--isolated",
                "--python",
                sys.executable,
                "--from",
                str(wheel),
                "dunderstory",
                *args,
            ],
            cwd=root,
            env=env,
            text=True,
            encoding="utf8",
            timeout=90,
        )

    assert run("--version").strip() == version
    output = json.loads(run("health", "--format", "json"))
    assert output["subjects"][0]["qualifiedName"] == root.name
    assert output["filesParsed"] == 5 and output["metrics"]["cognitive"] == 0
    assert any(f["rule"] == "unused" and f["source"]["startLine"] == 17 for f in output["findings"])
    assert "Order.total → " in run("impact", "discount")
    assert "## Measurements" in run("report")
    assert not (root / "src/shop/EXECUTED").exists()
    assert not (root / ".venv").exists()


def test_extension_and_public_wheel_are_identical():
    release = run_path(str(ROOT / "scripts/check-release.py"))
    version = release["release_manifest"](ROOT)["version"]
    wheel = ROOT / "dist" / f"dunderstory-{version}-py3-none-any.whl"
    vsix = ROOT / f"dunderstory-{version}.vsix"
    release["check_wheel"](version, wheel, vsix)


def test_locked_platform_preflight():
    scope = run_path(str(ROOT / "packages/vscode/dist/python/bootstrap.py"))
    supported = scope["supported"]
    assert supported("cp311", "macosx-11.0-arm64", "arm64", "")
    assert supported("cp314", "linux-aarch64", "aarch64", "glibc")
    assert not supported("cp315", "linux-aarch64", "aarch64", "glibc")
    assert supported("cp315", "linux-x86_64", "x86_64", "glibc")
    assert not supported("cp315", "linux-x86_64", "x86_64", "musl")
    assert supported("cp314", "win-amd64", "AMD64", "")
    assert not supported("cp314", "win-arm64", "ARM64", "")


def test_managed_runtime_uses_the_locked_uv_wheels_and_supported_cpython_targets():
    bundle = ROOT / "packages/vscode/dist/python"
    manifest = json.loads((bundle / "runtime.json").read_text())
    lock = tomllib.loads((ROOT / "uv.lock").read_text(encoding="utf-8"))
    uv = next(package for package in lock["package"] if package["name"] == "uv")
    wheels = {wheel["url"]: wheel for wheel in uv["wheels"]}
    assert manifest["uv"] == uv["version"]
    major, minor, patch = manifest["python"].split(".")
    assert (major, minor) == ("3", "14") and patch.isdecimal()
    platforms = json.loads((bundle / "platforms.json").read_text())[f"cp{major}{minor}"]
    targets = run_path(str(ROOT / "scripts/build-python.py"))["HOST_WHEELS"]
    assert manifest["hosts"].keys() == targets.keys()
    for host, item in manifest["hosts"].items():
        locked = wheels[item["url"]]
        assert item["size"] == locked["size"]
        assert f"sha256:{item['sha256']}" == locked["hash"]
        assert targets[host] in item["url"]
        assert targets[host].replace("musllinux_1_1", "musllinux_1_2") in platforms
