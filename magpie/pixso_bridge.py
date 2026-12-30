#!/usr/bin/env python3
"""Controlled CORS + token bridge for the local Pixso web plugin.

Magpie's gallery deliberately refuses cross-origin *mutating* requests
(``gallery.block_cross_origin_requests``) to avoid CSRF from random web
pages. The Pixso plugin UI, however, runs in its own iframe (a local
``plugin-cli`` dev-server during development, or a ``data:`` iframe with
origin ``"null"`` once packaged) and needs to call both read endpoints and
``POST /api/upload-references`` to save selected canvas layers.

This module keeps that protection intact for everyone else:

- Only loopback origins (``http://127.0.0.1:<port>`` / ``http://localhost:<port>``)
  and the packaged plugin's ``null`` origin may opt into the bridge.
- Every bridged *write* must present ``X-Magpie-Bridge-Token``, a stable
  random token stored in the library directory (``.pixso-bridge-token``).
  A page on localhost without the token still cannot mutate the library.
- CORS response headers are only added when the request's Origin is on the
  allowlist, and ``Vary: Origin`` is always set on bridged responses so
  caches never leak the token-granted headers to another origin.
"""

import hmac
import os
import secrets

BRIDGE_TOKEN_HEADER = "X-Magpie-Bridge-Token"
BRIDGE_TOKEN_FILE = ".pixso-bridge-token"
ALLOWED_METHODS = "GET, POST, OPTIONS"
ALLOWED_HEADERS = f"Content-Type, {BRIDGE_TOKEN_HEADER}"

# The endpoints the Pixso material panel needs to reach. Prefix entries
# ending in ``/`` are exact-path plus children; entries without a slash are
# exact matches only so ``/api/tags`` does not implicitly cover
# ``/api/tags/rename`` or ``/api/images/{id}/delete``.
BRIDGED_READ_PATHS = (
    "/api/images",
    "/api/tags",
    "/api/folders",
    "/api/last-import",
    "/api/pixso-bridge/token",
    "/api/pixso-bridge/folder-context",
    "/api/pixso-bridge/models",
    "/api/tasks",
)
BRIDGED_READ_PREFIXES = (
    "/api/images/",
    "/api/thumb/",
    "/api/file/",
    "/api/tasks/",
)
BRIDGED_WRITE_PATHS = (
    "/api/upload-references",
    "/api/pixso-bridge/folder-context",
    "/api/tasks",
)


def is_bridge_origin(origin):
    """Whether ``origin`` belongs to the local Pixso plugin UI.

    Both the dev-server (``http://127.0.0.1:<port>``, any local port —
    ``plugin-cli`` picks a free one) and packaged plugins (``origin: null``)
    are accepted as *potential* bridge origins. The token check below is
    what actually authorizes writes.
    """
    if not origin or origin == "null":
        return origin == "null"
    if not origin.startswith(("http://127.0.0.1:", "http://localhost:")):
        return False
    port = origin.rsplit(":", 1)[-1]
    return port.isdigit()


def is_bridged_path(path):
    """Whether ``path`` is part of the Pixso bridge surface."""
    return (
        path in BRIDGED_WRITE_PATHS
        or path in BRIDGED_READ_PATHS
        or any(path.startswith(prefix) for prefix in BRIDGED_READ_PREFIXES)
    )


def is_bridged_write(path):
    return path in BRIDGED_WRITE_PATHS


def bridge_token(lib_path):
    """Read or create the stable bridge token for this library.

    Stored outside the database beside ``library.db``. Recycled on restart
    so the user only has to paste it into the Pixso panel once; deleting
    the file rotates the token and revokes old plugin copies.
    """
    if not lib_path:
        return ""
    os.makedirs(lib_path, exist_ok=True)
    token_path = os.path.join(lib_path, BRIDGE_TOKEN_FILE)
    try:
        with open(token_path, "r", encoding="utf-8") as handle:
            token = handle.read().strip()
            if token:
                return token
    except FileNotFoundError:
        pass
    token = secrets.token_hex(24)
    # Exclusive create so two Magpie processes racing on first boot agree
    # on one token.
    try:
        fd = os.open(token_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(token)
        return token
    except FileExistsError:
        with open(token_path, "r", encoding="utf-8") as handle:
            return handle.read().strip()


def check_bridge_token(request, lib_path):
    """Constant-time comparison of the token supplied by the plugin."""
    expected = bridge_token(lib_path)
    supplied = request.headers.get(BRIDGE_TOKEN_HEADER, "")
    return bool(expected) and hmac.compare_digest(expected, supplied)


def cors_headers(origin):
    """CORS headers for an allowed bridge origin, plus ``Vary: Origin``."""
    headers = {"Vary": "Origin"}
    if is_bridge_origin(origin):
        headers["Access-Control-Allow-Origin"] = origin
        headers["Access-Control-Allow-Methods"] = ALLOWED_METHODS
        headers["Access-Control-Allow-Headers"] = ALLOWED_HEADERS
    return headers
