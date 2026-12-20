import json
from pathlib import Path
from runpy import run_path
from zipfile import ZipFile

import pytest

check_release = run_path(str(Path(__file__).resolve().parents[2] / "scripts/check-release.py"))["check_release"]
PACKAGE = {"publisher": "NicoTrummer", "name": "dunderstory", "version": "1.20.3"}


def test_release_tag_and_manual_check():
    assert check_release(PACKAGE, "push", "refs/tags/v1.20.3") == "dunderstory-1.20.3.vsix"
    assert check_release(PACKAGE, "workflow_dispatch", "refs/heads/main") == "dunderstory-1.20.3.vsix"


@pytest.mark.parametrize("event, ref", [
    ("push", "refs/heads/main"),
    ("push", "refs/tags/v1.20.4"),
    ("push", "refs/tags/v1.20.3-rc.1"),
    ("workflow_dispatch", "refs/tags/v1.20.3"),
    ("pull_request", "refs/heads/main"),
])
def test_wrong_ref_or_event(event, ref):
    with pytest.raises(ValueError):
        check_release(PACKAGE, event, ref)


@pytest.mark.parametrize("changes", [
    {"publisher": "other"}, {"name": "other"}, {"version": "1.20.3-rc.1"}, {"version": "1.02.3"},
])
def test_wrong_extension_or_unstable_version(changes):
    with pytest.raises(ValueError):
        check_release(PACKAGE | changes, "workflow_dispatch", "refs/heads/main")


@pytest.mark.parametrize("wrong_json, wrong_xml", [(True, False), (False, True), (False, False)])
def test_downloaded_package_identity(tmp_path, wrong_json, wrong_xml):
    vsix = tmp_path / "dunderstory-1.20.3.vsix"
    with ZipFile(vsix, "w") as archive:
        package = PACKAGE | {"version": "0.2.0"} if wrong_json else PACKAGE
        archive.writestr("extension/package.json", json.dumps(package))
        publisher = "Other" if wrong_xml else PACKAGE["publisher"]
        archive.writestr(
            "extension.vsixmanifest",
            f'<PackageManifest xmlns="urn:test"><Metadata><Identity Publisher="{publisher}" '
            'Id="dunderstory" Version="1.20.3"/></Metadata></PackageManifest>',
        )
    args = PACKAGE, "push", "refs/tags/v1.20.3", vsix
    if wrong_json or wrong_xml:
        with pytest.raises(ValueError):
            check_release(*args)
    else:
        assert check_release(*args) == vsix.name
