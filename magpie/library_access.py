#!/usr/bin/env python3

import os
import platform
import tempfile
from pathlib import Path

try:
    from .defaults import default_library_dir
except ImportError:
    from defaults import default_library_dir


def _normalize_lib_dir(lib_dir: str) -> str:
    return os.path.abspath(os.path.expanduser(lib_dir))


def _macos_pictures_hint(lib_dir: str) -> list[str]:
    pictures_dir = str(Path.home() / "Pictures")
    if not lib_dir.startswith(pictures_dir):
        return []
    return [
        "macOS usually blocks this when the app that launched Magpie does not have access to the Pictures folder.",
        "Open System Settings -> Privacy & Security -> Files and Folders, then enable Pictures Folder for the app that launches Magpie.",
        "If the app is not listed there, add it under Full Disk Access, restart the app, then run Magpie again.",
        "Examples of the launching app: Codex, Trae, Terminal, or iTerm.",
    ]


def format_library_access_error(lib_dir: str, exc: BaseException) -> str:
    lib_dir = _normalize_lib_dir(lib_dir)
    lines = [
        f"FAIL: Magpie cannot write to the library at {lib_dir}.",
        "      Install/start completed, but importing images will fail until this is fixed.",
    ]
    if platform.system() == "Darwin":
        lines.extend(f"      {line}" for line in _macos_pictures_hint(lib_dir))
    else:
        lines.append("      Make sure the current user and the app launching Magpie can create files there.")
    lines.append(f"      Original error: {exc}")
    return "\n".join(lines)


def ensure_library_access(lib_dir: str) -> str:
    lib_dir = _normalize_lib_dir(lib_dir)
    images_dir = os.path.join(lib_dir, "images")
    try:
        os.makedirs(images_dir, exist_ok=True)
        with tempfile.TemporaryFile(dir=images_dir):
            pass
    except OSError as exc:
        raise RuntimeError(format_library_access_error(lib_dir, exc)) from exc
    return lib_dir


def main() -> int:
    import sys

    lib_dir = sys.argv[1] if len(sys.argv) > 1 else default_library_dir()
    try:
        ensure_library_access(lib_dir)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"OK: Library write access { _normalize_lib_dir(lib_dir) }")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
