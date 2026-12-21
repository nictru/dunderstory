import json
from pathlib import Path
from runpy import run_path
from zipfile import ZipFile

import pytest

check_release = run_path(str(Path(__file__).resolve().parents[2] / "scripts/check-release.py"))[
    "check_release"
]
PACKAGE = {"publisher": "NicoTrummer", "name": "dunderstory", "version": "1.20.3"}


def test_release_tag_and_manual_check():
    assert check_release(PACKAGE, "push", "refs/tags/v1.20.3") == "dunderstory-1.20.3.vsix"
    assert check_release(PACKAGE, "workflow_dispatch", "refs/heads/main") == "dunderstory-1.20.3.vsix"


@pytest.mark.parametrize(
    "event, ref",
    [
        ("push", "refs/heads/main"),
        ("push", "refs/tags/v1.20.4"),
        ("push", "refs/tags/v1.20.3-rc.1"),
        ("workflow_dispatch", "refs/tags/v1.20.3"),
        ("pull_request", "refs/heads/main"),
    ],
)
def test_wrong_ref_or_event(event, ref):
    with pytest.raises(ValueError):
        check_release(PACKAGE, event, ref)


@pytest.mark.parametrize(
    "changes",
    [
        {"publisher": "other"},
        {"name": "other"},
        {"version": "1.20.3-rc.1"},
        {"version": "1.02.3"},
    ],
)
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


def test_wrong_python_wheel_or_embedded_bytes(tmp_path):
    check_wheel = run_path(str(Path(__file__).resolve().parents[2] / "scripts/check-release.py"))[
        "check_wheel"
    ]
    wheel = tmp_path / "dunderstory-1.20.3-py3-none-any.whl"
    vsix = tmp_path / "dunderstory-1.20.3.vsix"
    info = "dunderstory-1.20.3.dist-info"
    for version, entry, expected in [
        ("0.2.0", "main", "metadata"),
        ("1.20.3", "wrong", "console"),
        ("1.20.3", "main", "differ"),
    ]:
        with ZipFile(wheel, "w") as archive:
            archive.writestr(f"{info}/METADATA", f"Name: dunderstory\nVersion: {version}\n")
            archive.writestr(
                f"{info}/entry_points.txt", f"[console_scripts]\ndunderstory = dunderstory.cli:{entry}\n"
            )
            for module in ("cli", "bridge", "scanner", "project"):
                archive.writestr(f"dunderstory/{module}.py", "")
        with ZipFile(vsix, "w") as archive:
            archive.writestr(f"extension/dist/python/{wheel.name}", b"unrelated artifact")
        with pytest.raises(ValueError, match=expected):
            check_wheel("1.20.3", wheel, vsix)
