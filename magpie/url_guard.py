#!/usr/bin/env python3
"""The URL guard of every outbound fetch Magpie makes.

Magpie fetches URLs that did **not** come from the app itself:

* a **reference image** the user typed or pasted (``kind == "url"`` in
  ``task_queue``),
* the **result URL** the upstream hands back in its response.

Both are attacker-controllable: a user (or a model relaying a
user-supplied URL) can point Magpie at ``http://169.254.169.254/`` and
read the cloud metadata, or at ``http://127.0.0.1:8899/`` and reach a
service that is only supposed to be reachable from the user's own
machine. The result URL is just as dangerous: a compromised or hostile
upstream can return ``http://127.0.0.1:6379/`` and the bytes are then
written into the library as if they were a picture.

So every outbound fetch goes through :func:`validate_outbound_url`
first. The rules:

* only ``http`` and ``https`` — ``file://``, ``ftp://``, ``gopher://``
  and friends are rejected outright;
* the host has to resolve to a **public** address — the loopback,
  link-local, private and reserved ranges are refused;
* the port has to be a normal web port (or an explicitly allowed one);
* a hostname that does not resolve at all is refused.

The DNS answer is what is checked, so a public hostname that resolves to
a private address (a DNS-rebinding style attack) is refused too. The
check is done **at connect time** by the caller, so the answer is as
fresh as the request.

The module uses only the standard library — no new dependency.
"""

import ipaddress
import socket

try:
    from urllib.parse import urlsplit
except ImportError:  # pragma: no cover - Python 2 is not supported
    from urlparse import urlsplit


# The schemes an outbound fetch may use.
ALLOWED_SCHEMES = ("http", "https")

# The ports a fetch may use. 80/443 are the web ports; the others are
# the ones the image gateways actually use.
ALLOWED_PORTS = frozenset({
    80, 443, 8080, 8443, 3000, 5000, 8000, 8888, 9000,
})

# A hostname that resolves to one of these is refused.
_RESERVED_V4 = (
    ipaddress.ip_network("0.0.0.0/8"),          # "this network"
    ipaddress.ip_network("10.0.0.0/8"),         # private
    ipaddress.ip_network("100.64.0.0/10"),      # carrier-grade NAT
    ipaddress.ip_network("127.0.0.0/8"),        # loopback
    ipaddress.ip_network("169.254.0.0/16"),     # link-local (cloud metadata)
    ipaddress.ip_network("172.16.0.0/12"),      # private
    ipaddress.ip_network("192.0.0.0/24"),       # IETF protocol assignments
    ipaddress.ip_network("192.0.2.0/24"),       # documentation
    ipaddress.ip_network("192.168.0.0/16"),     # private
    ipaddress.ip_network("198.51.100.0/24"),    # documentation
    ipaddress.ip_network("203.0.113.0/24"),     # documentation
    ipaddress.ip_network("224.0.0.0/4"),        # multicast
    ipaddress.ip_network("240.0.0.0/4"),        # reserved
)

# The RFC 2544 benchmarking range.  It is special because **proxies use
# it as a placeholder**: Clash's "fake-ip" DNS mode answers *every*
# hostname with an address in this range, and the proxy itself maps the
# address back to the real host when the request comes in.
#
# So a hostname resolving here says nothing about whether the target is
# public.  See :func:`_is_reserved` for how that is handled.
_FAKE_IP_V4 = ipaddress.ip_network("198.18.0.0/15")


class UnsafeURLError(ValueError):
    """The URL must not be fetched.

    It carries a message the user can act on — the UI shows it as the
    error of the task.
    """


def _is_reserved(ip, via_proxy=False):
    """Whether the address is one Magpie must not reach.

    ``via_proxy`` says the request will be handed to a **proxy** (the
    system proxy / Clash), which changes what a resolved address means:

    * ``198.18.0.0/15`` — the fake-ip range.  Clash's fake-ip DNS mode
      answers **every** hostname with an address in this range, and the
      proxy maps it back to the real host.  A hostname resolving here
      therefore tells us nothing about the target, and refusing it would
      break every download on a machine behind such a proxy — the picture
      is generated but never comes back.

      So when the request goes through a proxy, this range is allowed.
      It stays refused on a direct connection, where the address really
      is what would be connected to.

    * Everything else — ``127.0.0.0/8``, ``169.254.0.0/16``,
      ``10.0.0.0/8`` … — is refused **either way**.  A proxy does not
      make those safe: the request would still reach the cloud metadata
      endpoint or a service on the user's own machine.  That is the
      actual SSRF this guard exists to stop, and the fake-ip exception
      must not weaken it.
    """
    if isinstance(ip, ipaddress.IPv6Address):
        # The IPv6 equivalents of the reserved IPv4 ranges.
        if ip.is_loopback or ip.is_link_local or ip.is_private:
            return True
        if ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            return True
        # ``::ffff:127.0.0.1`` — an IPv4-mapped address.
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            return _is_reserved(mapped, via_proxy=via_proxy)
        return False
    if via_proxy and ip in _FAKE_IP_V4:
        return False
    if ip in _FAKE_IP_V4:
        # A direct connection to the fake-ip range would reach a
        # placeholder that nothing is listening on — the request can only
        # fail.  Refuse it with a clear message rather than letting it
        # hang until the timeout.
        return True
    for network in _RESERVED_V4:
        if ip in network:
            return True
    return False


def resolve_addresses(host, port=80):
    """Every address the host resolves to.

    Returns a list of ``(family, sockaddr)`` tuples, the same shape
    :func:`socket.getaddrinfo` produces.
    """
    try:
        return socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, UnicodeError, OSError) as exc:
        raise UnsafeURLError(f"无法解析主机名：{host}（{exc}）")


def validate_outbound_url(url, allowed_ports=None, allow_private=False,
                          via_proxy=False):
    """Check that ``url`` may be fetched, and return its parts.

    Raises :class:`UnsafeURLError` when the URL must not be fetched.
    Returns ``(scheme, host, port, path)`` when it is safe.

    ``allow_private`` turns the address check off — it exists for the
    *user's own* gateway (a local OpenAI-compatible server on
    ``127.0.0.1`` is a perfectly normal setup), and it is never set for
    a URL that came from an upstream response.

    ``via_proxy`` says the request will be handed to a proxy.  It only
    relaxes the **fake-ip** range (``198.18.0.0/15``) — see
    :func:`_is_reserved` for why, and for why every other internal
    range stays refused.
    """
    if not url or not isinstance(url, str):
        raise UnsafeURLError("URL 为空")

    try:
        parts = urlsplit(url.strip())
    except ValueError as exc:
        raise UnsafeURLError(f"URL 无法解析：{exc}")

    scheme = (parts.scheme or "").lower()
    if scheme not in ALLOWED_SCHEMES:
        raise UnsafeURLError(
            "不支持的 URL 协议：%s（只允许 http/https）" % (scheme or "无"))

    host = parts.hostname
    if not host:
        raise UnsafeURLError("URL 里没有主机名")
    host = host.strip().strip(".").lower()
    if not host:
        raise UnsafeURLError("URL 里没有主机名")

    try:
        port = parts.port
    except ValueError:
        raise UnsafeURLError("URL 的端口不合法")
    if port is None:
        port = 443 if scheme == "https" else 80

    ports = allowed_ports if allowed_ports is not None else ALLOWED_PORTS
    if ports is not None and port not in ports:
        raise UnsafeURLError(
            "不允许的端口：%s（只允许 %s）"
            % (port, ", ".join(str(p) for p in sorted(ports))))

    if allow_private:
        return scheme, host, port, parts.path or "/"

    # A literal address is checked directly; a name is resolved first.
    literal = None
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None

    if literal is not None:
        if _is_reserved(literal, via_proxy=via_proxy):
            raise UnsafeURLError(
                "拒绝访问内网地址：%s" % host)
        return scheme, host, port, parts.path or "/"

    answers = resolve_addresses(host, port)
    if not answers:
        raise UnsafeURLError("主机名没有解析到任何地址：%s" % host)
    for family, _type, _proto, _canon, sockaddr in answers:
        address = sockaddr[0]
        try:
            ip = ipaddress.ip_address(address)
        except ValueError:
            raise UnsafeURLError("无法解析地址：%s" % address)
        if _is_reserved(ip, via_proxy=via_proxy):
            raise UnsafeURLError(
                "拒绝访问内网地址：%s（%s）" % (host, address))

    return scheme, host, port, parts.path or "/"


def is_safe_outbound_url(url, allowed_ports=None, allow_private=False,
                         via_proxy=False):
    """The boolean form of :func:`validate_outbound_url`."""
    try:
        validate_outbound_url(
            url, allowed_ports=allowed_ports, allow_private=allow_private,
            via_proxy=via_proxy)
    except UnsafeURLError:
        return False
    return True


__all__ = [
    "ALLOWED_PORTS",
    "ALLOWED_SCHEMES",
    "UnsafeURLError",
    "is_safe_outbound_url",
    "resolve_addresses",
    "validate_outbound_url",
]
