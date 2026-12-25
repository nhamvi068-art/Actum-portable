"""Actum MCP image manager (internal package: magpie)."""

import sys

__version__ = "0.1.0"


def _force_utf8_streams():
    """Make console output safe on legacy Windows code pages (e.g. GBK).

    Magpie prints emoji (🐦, ✅, ⚠️) in several CLI paths. On a GBK console
    those characters raise ``UnicodeEncodeError`` and abort the program — for
    example the gallery banner crashed server startup before uvicorn ran.
    Reconfiguring the streams to UTF-8 with a replacement fallback keeps the
    output readable and never fatal.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            pass


_force_utf8_streams()
