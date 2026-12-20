"""Validate a Marketplace release before CI and again on the downloaded VSIX."""

import json
import os
import re
import sys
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


if __name__ == "__main__":
    artifact = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    filename = check_release(
        json.loads(Path("package.json").read_text(encoding="utf-8")),
        os.environ["GITHUB_EVENT_NAME"],
        os.environ["GITHUB_REF"],
        artifact,
    )
    print(f"Verified {filename} for {os.environ['GITHUB_REF']}")
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"filename={filename}", file=output)
