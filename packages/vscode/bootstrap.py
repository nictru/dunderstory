"""Run the bundled wheel with isolated, hash-locked dependencies on the workspace host."""

from __future__ import annotations

import hashlib
import json
import platform
import signal
import subprocess
import sys
import sysconfig
import tempfile
from importlib.machinery import EXTENSION_SUFFIXES
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCK = HERE / "requirements.txt"
MAX_BYTES = 192 << 20


def supported(abi: str, system: str, arch: str, libc: str) -> bool:
    targets = json.loads((HERE / "platforms.json").read_text(encoding="utf-8")).get(abi, [])
    if system.startswith("win"):
        return system.replace("-", "_") in targets
    if system.startswith("macosx"):
        return any(t.startswith("macosx_") and t.endswith("_" + arch) for t in targets)
    if system.startswith("linux"):
        family = "manylinux" if libc == "glibc" else "musllinux"
        return any(t.startswith(family) and t.endswith("_" + arch) for t in targets)
    return False


def probe(storage: Path) -> None:
    major, minor, patch = sys.version_info[:3]
    abi = f"cp{major}{minor}" + ("t" if sysconfig.get_config_var("Py_GIL_DISABLED") else "")
    system = sysconfig.get_platform()
    arch = system.removeprefix("linux-") if system.startswith("linux-") else platform.machine()
    libc = platform.libc_ver()[0] if system.startswith("linux-") else ""
    print(
        json.dumps(
            [
                f"{major}.{minor}.{patch}",
                supported(abi, system, arch, libc),
                system,
                ready(dependency_path(storage)),
            ]
        )
    )


def install(directory: Path, uv: Path) -> None:
    if not uv.is_absolute():
        raise ValueError("Dunderstory needs an absolute path to its private uv.")
    cmd = [
        str(uv),
        "--no-config",
        "--no-python-downloads",
        "--no-cache",
        "--no-progress",
        "pip",
        "install",
        "--python",
        sys.executable,
        "--require-hashes",
        "--no-deps",
        "--only-binary=:all:",
        "--target",
        str(directory),
        "-r",
        str(LOCK),
    ]
    try:
        subprocess.run(
            cmd,
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=90,
        )
        # Load native modules before committing the cache. Use a separate process
        # so that Windows can rename the directory after the DLLs are unloaded.
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-S",
                "-B",
                "-c",
                "import sys; sys.path.insert(0, sys.argv[1]); import griffe; from complexipy import code_complexity",
                str(directory),
            ],
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(
            "Dunderstory could not install or load Griffe and Complexipy. "
            "Check PyPI access and disk space on the workspace host, then retry."
        ) from exc


def dependency_path(storage: Path) -> Path:
    if not storage.is_absolute():
        raise ValueError("Dunderstory needs an absolute extension storage directory.")
    abi = f"{sys.implementation.cache_tag}-{sysconfig.get_platform()}-{sysconfig.get_config_var('SOABI')}"
    key = hashlib.sha256(abi.encode() + LOCK.read_bytes()).hexdigest()[:24]
    return storage / "python" / key


def ready(target: Path) -> bool:
    entries = (".ready", "griffe/__init__.py", "complexipy/__init__.py")
    return all((target / file).is_file() for file in entries) and any(
        (target / "complexipy" / f"_complexipy{suffix}").is_file() for suffix in EXTENSION_SUFFIXES
    )


def dependencies(storage: Path, uv: Path) -> Path:
    target = dependency_path(storage)
    if not ready(target):
        root = target.parent
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as staging:
            libs = Path(staging) / "packages"
            install(libs, uv)
            (libs / ".ready").touch()
            try:
                if target.exists() and not ready(target):
                    target.rename(Path(staging) / "incomplete")
                libs.rename(target)
            except OSError:
                # Another window may have finished installing the same locked set.
                if not ready(target):
                    raise
    return target


def main() -> int:
    try:
        payload = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(payload) > MAX_BYTES:
            raise ValueError("Dunderstory request exceeds the size limit.")
        request = json.loads(payload)
        del payload
        if not isinstance(request, dict) or request.get("v") != 1:
            raise ValueError("Invalid Dunderstory request.")
        if request.get("operation") in ("snapshot", "analyze"):
            sys.path.insert(0, str(dependencies(Path(sys.argv[1]), Path(sys.argv[2]))))
        (wheel,) = HERE.glob("dunderstory-*-py3-none-any.whl")
        sys.path.insert(0, str(wheel))
        from dunderstory.bridge import dispatch
        from dunderstory.limits import ScanError

        try:
            result = dispatch(request)
        except ScanError as exc:
            raise ValueError(str(exc)) from exc
        response = {"v": 1, "result": result}
        code = 0
    except (ValueError, OSError, RuntimeError) as exc:
        response = {
            "v": 1,
            "error": {"code": "runner", "message": str(exc) or "Could not read the workspace."},
        }
        code = 1
    except ImportError:
        response = {
            "v": 1,
            "error": {
                "code": "runner",
                "message": "Could not load the Dunderstory engine. Verify the extension installation and Python interpreter.",
            },
        }
        code = 1
    except Exception:
        response = {
            "v": 1,
            "error": {"code": "runner", "message": "Dunderstory could not process this analysis request."},
        }
        code = 1
    sys.stdout.buffer.write(
        json.dumps(response, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    )
    return code


def terminate(_signum, _frame):
    # Unwind subprocess.run and the staging directory on a canceled first scan.
    raise SystemExit(130)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    if sys.argv[1:2] == ["--probe"]:
        probe(Path(sys.argv[2]))
    elif sys.argv[1:2] == ["--prepare"]:
        try:
            dependencies(Path(sys.argv[2]), Path(sys.argv[3]))
        except (ValueError, OSError, RuntimeError) as exc:
            raise SystemExit(str(exc)) from None
    else:
        raise SystemExit(main())
