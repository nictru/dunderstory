"""Require a single stable version and matching, verified Python and VS Code artifacts."""

import json
import os
import re
import sys
import tomllib
from configparser import ConfigParser
from email.parser import BytesParser
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile


def check_release(manifest, event, ref, artifact=None):
    version = manifest["version"]
    identity = ("NicoTrummer", "dunderstory", version)
    if (manifest["publisher"], manifest["name"], version) != identity:
        raise ValueError("Expected NicoTrummer.dunderstory")
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("Use a stable major.minor.patch version")
    if event == "push":
        if ref != f"refs/tags/v{version}":
            raise ValueError(f"Expected tag v{version} for this package.json")
    elif (event, ref) != ("workflow_dispatch", "refs/heads/main"):
        raise ValueError("Only release tags and manual checks on main are supported")

    filename = f"dunderstory-{version}.vsix"
    if artifact is not None:
        if artifact.name != filename:
            raise ValueError(f"Expected artifact {filename}")
        with ZipFile(artifact) as archive:
            package = json.loads(archive.read("extension/package.json"))
            xml = ElementTree.fromstring(archive.read("extension.vsixmanifest"))
        if (package["publisher"], package["name"], package["version"]) != identity:
            raise ValueError("Packaged extension does not match package.json")
        node = xml.find("./{*}Metadata/{*}Identity")
        if node is None or (node.get("Publisher"), node.get("Id"), node.get("Version")) != identity:
            raise ValueError("VSIX identity does not match package.json")
    return filename


def release_manifest(root: Path):
    manifest = json.loads((root / "packages/vscode/package.json").read_text(encoding="utf-8"))
    project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    workspace = json.loads((root / "package.json").read_text(encoding="utf-8"))
    if (
        manifest["name"] != project["name"]
        or manifest["version"] != project["version"]
        or workspace["version"] != project["version"]
    ):
        raise ValueError("The workspace, extension and Python project must share a version")
    return manifest


def check_wheel(version: str, wheel: Path, vsix: Path):
    if wheel.name != f"dunderstory-{version}-py3-none-any.whl":
        raise ValueError("Unexpected Python wheel filename")
    info = f"dunderstory-{version}.dist-info"
    with ZipFile(wheel) as archive:
        metadata = BytesParser().parsebytes(archive.read(f"{info}/METADATA"), headersonly=True)
        if (metadata["Name"], metadata["Version"]) != ("dunderstory", version):
            raise ValueError("Python wheel metadata does not match the release")
        entry = ConfigParser()
        entry.read_string(archive.read(f"{info}/entry_points.txt").decode())
        if entry.get("console_scripts", "dunderstory", fallback="") != "dunderstory.cli:main":
            raise ValueError("Missing dunderstory console entry point")
        for module in ("cli", "bridge", "project", "scanner"):
            archive.getinfo(f"dunderstory/{module}.py")
    with ZipFile(vsix) as archive:
        embedded = [name for name in archive.namelist() if name.endswith(".whl")]
        if (
            embedded != [f"extension/dist/python/{wheel.name}"]
            or archive.read(embedded[0]) != wheel.read_bytes()
        ):
            raise ValueError("VSIX and PyPI wheels differ")


if __name__ == "__main__":
    manifest = release_manifest(Path(__file__).resolve().parents[1])
    artifact = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    filename = check_release(manifest, os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], artifact)
    wheel = f"dunderstory-{manifest['version']}-py3-none-any.whl"
    if artifact:
        check_wheel(manifest["version"], Path(sys.argv[2]), artifact)
    print(f"Verified {filename} and {wheel} for {os.environ['GITHUB_REF']}")
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"filename={filename}", file=output)
            print(f"wheel={wheel}", file=output)
