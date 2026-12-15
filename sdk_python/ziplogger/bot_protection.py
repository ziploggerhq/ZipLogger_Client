"""ZipLogger Bot Protection for Python web servers (WSGI: Flask, Django; ASGI: FastAPI, Starlette, Django ASGI).

The decision is local: a short-lived verification token (ES256 JWS) issued by ZipLogger is checked
against the public keys in the site's protection policy, which this module downloads with a secret
``botprotect`` API key and keeps current from a daemon thread. Nothing on the request path waits on
ZipLogger.

The rules (path normalisation, pattern matching, rule priority, token validation, the decision) are
the same as the Node.js, ASP.NET Core and WordPress implementations; tests/bot-protection-conformance.json
pins them across all of them.

Usage (WSGI)::

    from ziplogger.bot_protection import BotProtectionMiddleware
    app.wsgi_app = BotProtectionMiddleware(app.wsgi_app, api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])

Usage (ASGI)::

    from ziplogger.bot_protection import BotProtectionASGIMiddleware
    app = BotProtectionASGIMiddleware(app, api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])

Token signatures are verified with the ``cryptography`` package: ``pip install "ziplogger[bot-protection]"``.
The rest of the ``ziplogger`` package does not need it.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import functools
import hashlib
import hmac
import inspect
import ipaddress
import itertools
import json
import logging
import math
import os
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterable, List, Mapping, NamedTuple, Optional, Sequence, Tuple, Union

__all__ = [
    "BotProtectionMiddleware",
    "BotProtectionASGIMiddleware",
    "BotProtection",
    "Decision",
    "Claims",
    "evaluate",
    "select_rule",
    "validate_token",
    "hash_user_agent",
    "normalize_path",
    "path_views",
    "matches_pattern",
    "is_file_type",
    "identify_bot",
    "cidr_contains",
    "CrawlerVerifier",
    "DecisionRecorder",
    "PolicyClient",
]

POLICY_FORMAT = 1
ISSUER = "ziplogger"
TOKEN_TYPE = "zlbv"
SKEW_SECONDS = 60
MAX_TOKEN_LENGTH = 2048
SESSION_HEADER = "x-ziplogger-session"
AUTOMATION_HEADER = "x-ziplogger-automation"
DEFAULT_ENDPOINT = "https://app.ziplogger.ai"
DEFAULT_ALWAYS_ALLOW_PATHS = ("/health", "/healthz", "/favicon.ico", "/robots.txt")
BLOCK_PAGE_CSP = (
    "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; "
    "frame-ancestors 'none'; base-uri 'none'"
)
_INSTALL_HINT = (
    'ZipLogger Bot Protection verifies ES256 tokens with the "cryptography" package, which is not installed. '
    'Install the extra: pip install "ziplogger[bot-protection]"'
)

_log = logging.getLogger("ziplogger.bot_protection")


def _library_version() -> str:
    try:
        from . import __version__

        return str(__version__)
    except Exception:  # pragma: no cover
        return "0.0.0"


def _now_ms() -> float:
    return time.time() * 1000.0


# ---------------------------------------------------------------------------------------------
# Small JavaScript-compatible helpers (the reference implementation is Node.js)


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _lt(a: Any, b: Any) -> bool:
    """``a < b`` that is False, like JavaScript, when either side is missing or not a number."""
    return _is_num(a) and _is_num(b) and a < b


def _ge(a: Any, b: Any) -> bool:
    return _is_num(a) and _is_num(b) and a >= b


def _js_str(v: Any) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _str_or_empty(v: Any) -> str:
    """``String(v ?? '')``."""
    return "" if v is None else _js_str(v)


def _num_text(v: Any) -> str:
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _reject_constant(name: str) -> Any:
    raise ValueError("invalid JSON constant " + name)


def _json_loads(text: Union[str, bytes]) -> Any:
    """``JSON.parse``: NaN and Infinity are not JSON."""
    return json.loads(text, parse_constant=_reject_constant)


def _json_dumps(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


_ISO = re.compile(
    r"\s*([+-]\d{6}|\d{4})-(\d{2})-(\d{2})"
    r"(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?"
    r"\s*([Zz]|[+-]\d{2}:?\d{2})?\s*"
)
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _parse_iso_ms(text: Any) -> Optional[int]:
    """``Date.parse`` for ISO 8601 timestamps; None where JavaScript gives NaN. No offset means UTC."""
    if not isinstance(text, str):
        return None
    m = _ISO.fullmatch(text)
    if not m:
        return None
    try:
        dt = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4) or 0),
                      int(m.group(5) or 0), int(m.group(6) or 0), tzinfo=timezone.utc)
    except ValueError:
        return None
    ms = (dt - _EPOCH) // timedelta(milliseconds=1)
    if m.group(7):
        ms += int((m.group(7) + "00")[:3])
    tz = m.group(8)
    if tz and tz not in ("Z", "z"):
        digits = tz[1:].replace(":", "")
        offset = int(digits[:2]) * 60 + int(digits[2:])
        ms -= (offset if tz[0] == "+" else -offset) * 60000
    return ms


def _iso(ms: float) -> str:
    """``new Date(ms).toISOString()``."""
    whole = int(math.floor(ms))
    dt = _EPOCH + timedelta(milliseconds=whole)
    return dt.strftime("%Y-%m-%dT%H:%M:%S") + ".%03dZ" % (whole % 1000)


def _encode_uri_component(s: str) -> str:
    return urllib.parse.quote(s, safe="!~*'()")


def _form_encode(s: str) -> str:
    """URLSearchParams serialisation: space as '+', only ``*-._`` and alphanumerics left as they are."""
    return urllib.parse.quote_plus(s, safe="*").replace("~", "%7E")


_PCT = re.compile(r"%(?![0-9A-Fa-f]{2})")


def _decode_uri_component(s: str) -> str:
    """``decodeURIComponent``: raises ValueError on a malformed escape or invalid UTF-8."""
    if _PCT.search(s):
        raise ValueError("malformed escape")
    return urllib.parse.unquote(s, encoding="utf-8", errors="strict")


# ---------------------------------------------------------------------------------------------
# Paths and patterns

# Paths are read up to this many characters (query string not counted). A longer one is not matched against patterns:
# it is never excluded and every rule applies to it.
MAX_PATH_LENGTH = 2048

_ORIGIN = re.compile(r"[A-Za-z][A-Za-z0-9+.\-]*://[^/?#\\]*")
_SPECIAL = re.compile(r"(?:%[0-9A-Fa-f]{2})+|[\x00-\x1f\x7f*]")
_ASCII_LOWER = {c: c + 32 for c in range(ord("A"), ord("Z") + 1)}
# One per choice in path_views: does the path have the character the choice is about?
_CHOICES = tuple(re.compile(p, re.IGNORECASE) for p in (
    "#", ";|%3b", r"\\|%5c", r"\.|%2e", "%2f|%5c|%25", r"[\x00-\x1f\x7f]|%[01][0-9a-f]|%7f"))


class PathViews(NamedTuple):
    """The readings of one request's path, the canonical one first (never empty), and whether it was too long to read."""

    all: Tuple[str, ...]
    truncated: bool


def _decode_path(text: str, keep_separators: bool, keep_controls: bool, is_pattern: bool = False) -> str:
    """Percent-decodes and lower-cases ASCII letters. Stays an escape (lower-case hex): a byte sequence that is not
    valid UTF-8, ``%2F %5C %25`` when ``keep_separators``, and ``%2A`` (a star is the wildcard only when written bare in
    a pattern; in a path it is ``%2a``). A control character becomes an escape, or is dropped."""

    def replace(m: "re.Match[str]") -> str:
        found = m.group()
        if found == "*":
            return "*" if is_pattern else "%2a"
        # surrogateescape: a byte that is not part of a valid UTF-8 sequence comes back as U+DC80..U+DCFF.
        chars = bytes.fromhex(found.replace("%", "")).decode("utf-8", "surrogateescape") if found[0] == "%" else found
        out = []
        for c in chars:
            o = ord(c)
            if o < 0x20 or o == 0x7F:
                if keep_controls:
                    out.append("%%%02x" % o)
            elif o == 0x2A or (keep_separators and c in "/\\%"):
                out.append("%%%02x" % o)
            elif 0xDC80 <= o <= 0xDCFF:
                out.append("%%%02x" % (o - 0xDC00))
            else:
                out.append(c)
        return "".join(out)

    return _SPECIAL.sub(replace, text).translate(_ASCII_LOWER)


def _path_view(path: str, cut_fragment: bool, keep_parameters: bool, backslash_separates: bool, resolve_dots: bool,
               keep_separators: bool, keep_controls: bool) -> str:
    if cut_fragment:
        path = path.split("#", 1)[0]
    text = _decode_path(path, keep_separators, keep_controls)
    if backslash_separates:
        text = text.replace("\\", "/")
    segments: List[str] = []
    for seg in text.split("/"):
        if not keep_parameters:
            seg = seg.split(";", 1)[0]
        if not seg:
            continue
        if resolve_dots:
            if seg == ".":
                continue
            if seg == "..":
                if segments:
                    segments.pop()
                continue
        segments.append(seg)
    return "/" + "/".join(segments)


def path_views(*targets: Optional[str]) -> PathViews:
    """Every distinct reading of a request's path, the canonical one first.

    The middleware cannot know how the application's router reads an unusual path: whether ``%2F`` separates segments,
    whether ``..`` is resolved, whether ``;x=1`` is dropped, whether ``\\`` is a slash, whether ``#`` ends the path.
    Each choice is a reading. A rule applies when it matches any reading; an exclusion only when it covers every one,
    so writing a path differently can only bring a request under more protection. An ordinary path has one reading.
    Each target is the request target or path as some layer saw it."""
    views: List[str] = []
    truncated = False
    for target in targets:
        if target is None:
            continue
        path = str(target)
        m = _ORIGIN.match(path)  # an absolute-form target: http://host/path
        if m:
            path = path[m.end():]
        if path[:1] not in ("/", "\\"):
            path = "/" + path
        path = path.split("?", 1)[0]
        if len(path) > MAX_PATH_LENGTH:
            truncated = True
            path = path[:MAX_PATH_LENGTH]
        # A choice is only tried when the path has the character it is about: otherwise both give the same reading.
        for choice in itertools.product(*((True, False) if p.search(path) else (True,) for p in _CHOICES)):
            view = _path_view(path, *choice)
            if view not in views:
                views.append(view)
    return PathViews(tuple(views) or ("/",), truncated)


def normalize_path(path: Optional[str]) -> str:
    """The canonical reading of a path: what is recorded and reported. Never empty."""
    return path_views(path).all[0]


class _CharFlags(dict):
    """``str.translate`` table: one character becomes '1', every other '0'."""

    def __init__(self, char: str):
        super().__init__({ord(char): "1"})

    def __missing__(self, key: int) -> str:
        self[key] = "0"
        return "0"


def _glob_row(pattern: str, text: str) -> int:
    """``*`` matches anything but ``/``, ``**`` matches anything. Bit j of the result says whether the whole pattern
    matches text[:j]. One integer operation per pattern character over the whole text: no backtracking, and fast
    enough in Python for the longest path."""
    backwards = text[::-1]
    full = (1 << (len(text) + 1)) - 1
    masks: Dict[str, int] = {}

    def at(char: str) -> int:
        """Bit j: text[j - 1] is this character."""
        mask = masks.get(char)
        if mask is None:
            mask = masks[char] = int(backwards.translate(_CharFlags(char)) or "0", 2) << 1
        return mask

    row = 1
    i = 0
    while i < len(pattern) and row:
        if pattern.startswith("**", i):
            row = full & ~((row & -row) - 1)  # every position from the first match on
            i += 2
            continue
        if pattern[i] == "*":
            inside = full & ~1 & ~at("/")
            start = (row << 1) & inside
            row |= start | (((start + inside) ^ inside) & inside)  # the carry runs to the end of each segment
        else:
            row = (row << 1) & at(pattern[i])
        i += 1
    return row


def _glob(pattern: str, text: str) -> bool:
    return bool(_glob_row(pattern, text) >> len(text) & 1)


def _glob_prefix(prefix: str, path: str) -> bool:
    """The prefix matches the path, or a leading run of its whole segments."""
    row = _glob_row(prefix, path)
    if row >> len(path) & 1:
        return True
    i = path.find("/", 1)
    while i >= 0:
        if row >> i & 1:
            return True
        i = path.find("/", i + 1)
    return False


@functools.lru_cache(maxsize=2048)
def _canonical_pattern(pattern: str) -> str:
    """The pattern as it is compared: read the way a path is, escapes decoded and ASCII letters lower-cased."""
    p = _decode_path(pattern, True, True, is_pattern=True)
    return p.rstrip("/") if len(p) > 1 and p.endswith("/") and not p.endswith("*/") else p


def matches_pattern(pattern: Any, normalized_path: str) -> bool:
    """Whether one reading of a path (see path_views) matches a rule pattern. ``/x/*`` and ``/x/**`` cover ``/x`` too."""
    p = _canonical_pattern(_js_str(pattern))
    if p.endswith("/**") or p.endswith("/*"):
        prefix = p[: p.rfind("/")]
        if not prefix:
            return True
        if "*" not in prefix:
            return normalized_path == prefix or normalized_path.startswith(prefix + "/")
        return normalized_path.startswith(prefix[: prefix.index("*")]) and _glob_prefix(prefix, normalized_path)
    if "*" not in p:
        return normalized_path == p
    head = p[: p.index("*")]
    tail = p[p.rindex("*") + 1:]
    # Most patterns are told apart here, without the full comparison.
    if len(normalized_path) < len(head) + len(tail) or not normalized_path.startswith(head) or not normalized_path.endswith(tail):
        return False
    return _glob(p, normalized_path)


_FILE_TYPE = re.compile(r"\*+(?:\.[A-Za-z0-9]+)+")


def is_file_type(pattern: Any) -> bool:
    """A pattern that names a file type (``/**.js``, ``/static/*.css``): its last segment is only wildcards and
    extensions. As an exclusion it covers fetching such a file (GET, HEAD) and nothing else."""
    return _FILE_TYPE.fullmatch(_js_str(pattern).rsplit("/", 1)[-1]) is not None


def _excluded(exclusions: Any, methods: Sequence[str], view: str) -> bool:
    """Whether an exclusion covers one reading. ``methods``: every method the request may be handled as."""
    reads = all(m in ("GET", "HEAD") for m in methods)
    return any((reads or not is_file_type(x)) and matches_pattern(x, view) for x in exclusions or [])


def _specificity(pattern: Any) -> int:
    return sum(1 for c in _js_str(pattern) if c != "*")


# ---------------------------------------------------------------------------------------------
# Declared bots


@dataclass(frozen=True)
class Bot:
    name: str
    token: str
    lower: str
    category: str
    verify_domains: Tuple[str, ...]


def _bot(name: str, token: str, category: str, verify_domains: Sequence[str]) -> Bot:
    return Bot(name, token, token.lower(), category, tuple(verify_domains))


BOTS: Tuple[Bot, ...] = tuple(_bot(*b) for b in (
    # Not googleusercontent.com: every Google Cloud VM has a matching *.bc.googleusercontent.com PTR record.
    ("Googlebot", "Googlebot", "search_engine", ["googlebot.com", "google.com"]),
    ("Google-InspectionTool", "Google-InspectionTool", "search_engine", ["google.com"]),
    ("AdsBot-Google", "AdsBot-Google", "search_engine", ["google.com"]),
    ("Bingbot", "bingbot", "search_engine", ["search.msn.com"]),
    ("Applebot", "Applebot", "search_engine", ["applebot.apple.com"]),
    ("YandexBot", "YandexBot", "search_engine", ["yandex.ru", "yandex.net", "yandex.com"]),
    ("Baiduspider", "Baiduspider", "search_engine", ["baidu.com", "baidu.jp"]),
    ("Yahoo Slurp", "Slurp", "search_engine", ["crawl.yahoo.net"]),
    ("DuckDuckBot", "DuckDuckBot", "search_engine", []),
    ("PetalBot", "PetalBot", "search_engine", ["petalsearch.com"]),
    ("SeznamBot", "SeznamBot", "search_engine", ["seznam.cz"]),
    ("GPTBot", "GPTBot", "ai_crawler", []),
    ("OAI-SearchBot", "OAI-SearchBot", "ai_crawler", []),
    ("ChatGPT-User", "ChatGPT-User", "ai_crawler", []),
    ("ClaudeBot", "ClaudeBot", "ai_crawler", []),
    ("Claude-User", "Claude-User", "ai_crawler", []),
    ("Claude-SearchBot", "Claude-SearchBot", "ai_crawler", []),
    ("anthropic-ai", "anthropic-ai", "ai_crawler", []),
    ("PerplexityBot", "PerplexityBot", "ai_crawler", []),
    ("Perplexity-User", "Perplexity-User", "ai_crawler", []),
    ("Amazonbot", "Amazonbot", "ai_crawler", ["crawl.amazonbot.amazon"]),
    ("CCBot", "CCBot", "ai_crawler", []),
    ("Bytespider", "Bytespider", "ai_crawler", []),
    ("Meta-ExternalAgent", "meta-externalagent", "ai_crawler", []),
    ("cohere-ai", "cohere-ai", "ai_crawler", []),
    ("Diffbot", "Diffbot", "ai_crawler", []),
    ("YouBot", "YouBot", "ai_crawler", []),
    ("UptimeRobot", "UptimeRobot", "monitoring", []),
    ("Pingdom", "Pingdom", "monitoring", []),
    ("StatusCake", "StatusCake", "monitoring", []),
    ("Site24x7", "Site24x7", "monitoring", []),
    ("Better Stack", "Better Uptime", "monitoring", []),
    ("Datadog Synthetics", "DatadogSynthetics", "monitoring", []),
    ("New Relic Synthetics", "NewRelicSynthetics", "monitoring", []),
    ("Checkly", "Checkly", "monitoring", []),
    ("ZipLogger Synthetics", "ZipLogger-Synthetics", "monitoring", []),
    ("Lighthouse", "Lighthouse", "monitoring", []),
    ("GTmetrix", "GTmetrix", "monitoring", []),
    ("Facebook preview", "facebookexternalhit", "link_preview", []),
    ("Twitterbot", "Twitterbot", "link_preview", []),
    ("LinkedInBot", "LinkedInBot", "link_preview", []),
    ("Slackbot", "Slackbot", "link_preview", []),
    ("Discordbot", "Discordbot", "link_preview", []),
    ("WhatsApp", "WhatsApp/", "link_preview", []),
    ("TelegramBot", "TelegramBot", "link_preview", []),
    ("Headless Chrome", "HeadlessChrome", "automated_browser", []),
    ("PhantomJS", "PhantomJS", "automated_browser", []),
    ("Scrapy", "Scrapy", "scraper", []),
    ("curl", "curl/", "scraper", []),
    ("Wget", "Wget/", "scraper", []),
    ("python-requests", "python-requests", "scraper", []),
    ("python-httpx", "python-httpx", "scraper", []),
    ("aiohttp", "aiohttp", "scraper", []),
    ("urllib", "Python-urllib", "scraper", []),
    ("Go http client", "Go-http-client", "scraper", []),
    ("Java http client", "Java/", "scraper", []),
    ("Apache HttpClient", "Apache-HttpClient", "scraper", []),
    ("OkHttp", "okhttp", "scraper", []),
    ("axios", "axios/", "scraper", []),
    ("node-fetch", "node-fetch", "scraper", []),
    ("undici", "undici", "scraper", []),
    ("libwww-perl", "libwww-perl", "scraper", []),
))


def identify_bot(user_agent: Optional[str]) -> Optional[Bot]:
    """The bot a user agent names, if any. A user agent is a label, never proof."""
    if not user_agent or not str(user_agent).strip():
        return None
    ua = str(user_agent).lower()
    for bot in BOTS:
        if bot.lower in ua:
            return bot
    return None


# ---------------------------------------------------------------------------------------------
# IP networks

_DIGITS = re.compile(r"[0-9]+")


def _parse_ip(text: Any) -> Optional[bytes]:
    if not isinstance(text, str):
        return None
    s = text.strip()
    if s.startswith("[") and s.endswith("]"):
        s = s[1:-1]
    zone = s.find("%")
    if zone >= 0:
        s = s[:zone]
    try:
        return ipaddress.ip_address(s).packed
    except ValueError:
        return None


def _to_v4_if_mapped(b: Optional[bytes]) -> Optional[bytes]:
    if b is not None and len(b) == 16 and b[:10] == b"\x00" * 10 and b[10] == 0xFF and b[11] == 0xFF:
        return b[12:]
    return b


def cidr_contains(cidr: Any, ip: Union[str, bytes, None]) -> bool:
    """Whether ``ip`` is inside ``cidr`` (IPv4 or IPv6; IPv4-mapped IPv6 compares as IPv4)."""
    if not cidr or not isinstance(cidr, str):
        return False
    parts = cidr.strip().split("/")
    network = _parse_ip(parts[0])
    addr = _parse_ip(ip) if isinstance(ip, str) else (bytes(ip) if isinstance(ip, (bytes, bytearray)) else None)
    if not network or not addr:
        return False
    max_bits = len(network) * 8
    prefix = max_bits
    if len(parts) == 2:
        if not _DIGITS.fullmatch(parts[1]):
            return False
        prefix = int(parts[1])
        if prefix < 0 or prefix > max_bits:
            return False
    elif len(parts) != 1:
        return False
    addr = _to_v4_if_mapped(addr)
    if len(network) == 16 and len(_to_v4_if_mapped(network)) == 4:
        network = _to_v4_if_mapped(network)
        prefix = max(0, prefix - 96)
    if len(addr) != len(network):
        return False
    full = prefix // 8
    if addr[:full] != network[:full]:
        return False
    rest = prefix % 8
    if rest == 0:
        return True
    mask = (0xFF << (8 - rest)) & 0xFF
    return (addr[full] & mask) == (network[full] & mask)


# ---------------------------------------------------------------------------------------------
# Verification tokens

_B64URL = re.compile(r"[A-Za-z0-9_-]*")


def _from_base64url(s: Any) -> bytes:
    if not isinstance(s, str) or not _B64URL.fullmatch(s) or len(s) % 4 == 1:
        raise ValueError("bad base64url")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _utf8(s: str) -> bytes:
    return s.encode("utf-8", "surrogatepass")


def hash_user_agent(user_agent: Optional[str]) -> str:
    """The token's browser binding: first 16 bytes of SHA-256 of the User-Agent, base64url."""
    return _base64url(hashlib.sha256(_utf8(_str_or_empty(user_agent))).digest()[:16])


def _fixed_equals(a: Any, b: Any) -> bool:
    """Constant-time string comparison."""
    return hmac.compare_digest(_utf8(_str_or_empty(a)), _utf8(_str_or_empty(b)))


_crypto: Optional[Dict[str, Any]] = None


def _require_crypto() -> Dict[str, Any]:
    global _crypto
    if _crypto is None:
        try:
            from cryptography.exceptions import InvalidSignature
            from cryptography.hazmat.primitives import hashes
            from cryptography.hazmat.primitives.asymmetric import ec
            from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
        except ImportError as e:
            raise ImportError(_INSTALL_HINT) from e
        _crypto = {"ec": ec, "hashes": hashes, "encode": encode_dss_signature, "invalid": InvalidSignature}
    return _crypto


_key_cache: Dict[str, Any] = {}
_key_cache_lock = threading.Lock()


def _public_key(k: Mapping[str, Any]) -> Any:
    cid = "%s:%s:%s" % (k.get("kid"), k.get("x"), k.get("y"))
    with _key_cache_lock:
        key = _key_cache.get(cid)
    if key is None:
        c = _require_crypto()
        x = _from_base64url(k.get("x"))
        y = _from_base64url(k.get("y"))
        if len(x) != 32 or len(y) != 32:
            raise ValueError("a P-256 coordinate is 32 bytes")
        ec = c["ec"]
        key = ec.EllipticCurvePublicNumbers(int.from_bytes(x, "big"), int.from_bytes(y, "big"), ec.SECP256R1()).public_key()
        with _key_cache_lock:
            if len(_key_cache) > 64:
                _key_cache.clear()
            _key_cache[cid] = key
    return key


def _verify_es256(k: Mapping[str, Any], signing_input: bytes, signature: bytes) -> bool:
    c = _require_crypto()
    der = c["encode"](int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big"))
    try:
        _public_key(k).verify(der, signing_input, c["ec"].ECDSA(c["hashes"].SHA256()))
        return True
    except c["invalid"]:
        return False


@dataclass
class Claims:
    """The claims of a verification token."""

    version: Any
    issuer: Any
    tenant: Any
    site: Any
    session: Any
    classification: Any
    human_score: Any
    category: Any
    user_agent_hash: Any
    issued_at: Any
    expires_at: Any
    id: Any


_STR_CLAIMS = ("iss", "tid", "site", "sid", "cls", "cat", "uah", "jti")


def _int_claim_ok(c: Mapping[str, Any], name: str) -> bool:
    if name not in c:
        return True
    v = c[name]
    if not _is_num(v):
        return False
    return isinstance(v, int) or (math.isfinite(v) and v.is_integer())


def _coalesce(v: Any, default: Any) -> Any:
    return default if v is None else v


def _read_claims(text: str) -> Claims:
    c = _json_loads(text)
    if not isinstance(c, dict):
        raise ValueError("claims")
    for f in _STR_CLAIMS:
        if f in c and c[f] is not None and not isinstance(c[f], str):
            raise ValueError(f)
    if not _int_claim_ok(c, "v") or not _int_claim_ok(c, "iat") or not _int_claim_ok(c, "exp"):
        raise ValueError("numbers")
    if "hs" in c and not _is_num(c["hs"]):
        raise ValueError("hs")
    return Claims(
        version=c["v"] if "v" in c else 1,
        issuer=c["iss"] if "iss" in c else ISSUER,
        tenant=_coalesce(c.get("tid"), ""),
        site=_coalesce(c.get("site"), ""),
        session=_coalesce(c.get("sid"), ""),
        classification=c["cls"] if "cls" in c else "unknown",
        human_score=_coalesce(c.get("hs"), 0),
        category=c.get("cat"),
        user_agent_hash=_coalesce(c.get("uah"), ""),
        issued_at=_coalesce(c.get("iat"), 0),
        expires_at=_coalesce(c.get("exp"), 0),
        id=_coalesce(c.get("jti"), ""),
    )


def validate_token(token: Any, policy: Mapping[str, Any], user_agent: Optional[str], session_id: Optional[str],
                   now_ms: float) -> Tuple[str, Optional[Claims]]:
    """Validates a verification token against a policy and the request it came with.

    Returns ``(status, claims)`` where status is one of: missing, valid, malformed, bad_signature,
    unknown_key, expired, not_yet_valid, wrong_tenant, wrong_site, wrong_session, wrong_browser, revoked.
    ``session_id`` None means the token is not session-bound (a cookie); anything else, '' included, must
    be the token's own session. Raises ImportError only when ``cryptography`` is not installed.
    """
    _require_crypto()
    if not isinstance(token, str) or not token.strip():
        return "missing", None
    if len(token) > MAX_TOKEN_LENGTH:
        return "malformed", None
    parts = token.split(".")
    if len(parts) != 3:
        return "malformed", None
    try:
        header = _json_loads(_from_base64url(parts[0]).decode("utf-8", "replace"))
        if not isinstance(header, dict):
            return "malformed", None
        # Only ES256: "none", HS256 with the public key as a secret and every other confusion stop here.
        if header.get("alg") != "ES256" or header.get("typ") != TOKEN_TYPE:
            return "malformed", None
        kid = header.get("kid")
        if kid is not None and not isinstance(kid, str):
            return "malformed", None
    except Exception:
        return "malformed", None

    key = None
    if kid is not None:
        for k in policy.get("keys") or []:
            if isinstance(k, dict) and k.get("kid") == kid:
                key = k
                break
    if key is None:
        return "unknown_key", None

    try:
        signature = _from_base64url(parts[2])
    except Exception:
        return "malformed", None
    if len(signature) != 64:
        return "bad_signature", None
    try:
        ok = _verify_es256(key, _utf8(parts[0] + "." + parts[1]), signature)
    except Exception:
        ok = False
    if not ok:
        return "bad_signature", None

    try:
        c = _read_claims(_from_base64url(parts[1]).decode("utf-8", "replace"))
    except Exception:
        return "malformed", None
    if c.issuer != ISSUER or not _is_num(c.version) or c.version != 1:
        return "malformed", None

    now = math.floor(now_ms / 1000)
    if c.expires_at + SKEW_SECONDS < now:
        return "expired", c
    if c.issued_at - SKEW_SECONDS > now:
        return "not_yet_valid", c
    if not _fixed_equals(c.tenant, policy.get("tenant")):
        return "wrong_tenant", c
    if not _fixed_equals(c.site, policy.get("site")):
        return "wrong_site", c
    revoked_before = policy.get("revokedBefore")
    if revoked_before:
        before_ms = _parse_iso_ms(revoked_before)
        if before_ms is not None and c.issued_at < math.floor(before_ms / 1000):
            return "revoked", c
    if c.id in (policy.get("revokedTokenIds") or []):
        return "revoked", c
    if not _fixed_equals(c.user_agent_hash, hash_user_agent(user_agent)):
        return "wrong_browser", c
    if session_id is not None and not _fixed_equals(c.session, session_id):
        return "wrong_session", c
    return "valid", c


# ---------------------------------------------------------------------------------------------
# The decision


@dataclass
class Decision:
    """What the middleware decided for one request. ``action`` is allow, challenge, block or unavailable;
    ``outcome`` is what is reported (allowed, challenged, blocked, would_challenge, would_block, unavailable)."""

    action: str
    intended: str
    rule: Optional[Dict[str, Any]]
    outcome: str
    reason: str
    token_status: str
    claims: Optional[Claims]
    normalized_path: str


def _is_active(rule: Mapping[str, Any]) -> bool:
    return rule.get("mode") in ("monitor", "enforce")


def _methods(method: Optional[str], others: Optional[Iterable[str]] = None) -> List[str]:
    """The request's methods, upper-case, the real one first. ``others``: what a method override asks for."""
    out = [_js_str(method or "GET").upper()]
    for o in others or []:
        u = _js_str(o or "").upper()
        if u and u not in out:
            out.append(u)
    return out


def _covers(rule: Mapping[str, Any], methods: Sequence[str]) -> bool:
    """Whether the rule's method list is empty or names one of the request's methods."""
    named = [_js_str(x).upper() for x in rule.get("methods") or []]
    # HEAD is a GET without the body (servers route it to GET handlers), so a GET rule covers it too.
    return not named or any(m in named or (m == "HEAD" and "GET" in named) for m in methods)


def select_rule(policy: Mapping[str, Any], method: Union[str, Sequence[str], None],
                normalized_path: str) -> Optional[Dict[str, Any]]:
    """The rule that covers one reading of a path, or None: lowest priority, then most specific pattern, then the older
    rule. ``method`` is one method, or a list of every method the request may be handled as."""
    best = None
    best_specificity = -1
    methods = _methods(method) if method is None or isinstance(method, str) else method
    for rule in policy.get("rules") or []:
        if not _is_active(rule) or not _covers(rule, methods):
            continue
        spec = -1
        patterns = rule.get("patterns")
        if rule.get("scope") == "website" and not patterns:
            patterns = ["/**"]
        for p in patterns or []:
            if matches_pattern(p, normalized_path):
                spec = max(spec, _specificity(p))
        if spec < 0:
            continue
        if _excluded(rule.get("exclusions"), methods, normalized_path):
            continue
        if (best is None or _lt(rule.get("priority"), best.get("priority"))
                or (rule.get("priority") == best.get("priority") and spec > best_specificity)
                or (rule.get("priority") == best.get("priority") and spec == best_specificity
                    and _lt(rule.get("order"), best.get("order")))):
            best = rule
            best_specificity = spec
    return best


def _is_trusted_automation(policy: Mapping[str, Any], request: Mapping[str, Any]) -> bool:
    secret = request.get("automation_secret")
    client_ip = request.get("client_ip")
    for t in policy.get("trustedAutomation") or []:
        if t.get("secretHash") and secret:
            digest = hashlib.sha256(_utf8(_js_str(secret))).hexdigest()
            if _fixed_equals(digest, _js_str(t.get("secretHash")).lower()):
                return True
        cidrs = t.get("cidrs") or []
        if cidrs and client_ip and any(cidr_contains(c, client_ip) for c in cidrs):
            contains = t.get("userAgentContains")
            if not contains or _js_str(contains).lower() in _str_or_empty(request.get("user_agent")).lower():
                return True
    return False


def _unknown_action(rule: Mapping[str, Any]) -> str:
    if rule.get("unknownPolicy") == "allow":
        return "allow"
    if rule.get("unknownPolicy") == "block":
        return "block"
    return "challenge"


def _allow_decision(path: str, rule: Optional[Dict[str, Any]], reason: str) -> Decision:
    return Decision("allow", "allow", rule, "allowed", reason, "missing", None, path)


def _finish(path: str, rule: Dict[str, Any], intended: str, reason: str, status: str,
            claims: Optional[Claims]) -> Decision:
    enforce = rule.get("mode") == "enforce"
    action = intended if enforce else "allow"
    outcome = "allowed"
    if intended == "block":
        outcome = "blocked" if enforce else "would_block"
    elif intended == "challenge":
        outcome = "challenged" if enforce else "would_challenge"
    elif intended == "unavailable":
        outcome = "unavailable" if enforce else "would_block"
    return Decision(action, intended, rule, outcome, reason, status, claims, path)


def _readings(policy: Mapping[str, Any], methods: Sequence[str],
              views: PathViews) -> List[Tuple[Optional[Dict[str, Any]], str]]:
    """What each reading of the path comes under, in order: a rule (each rule once), or None with the reason. A path too
    long to read comes under every rule that covers its methods."""
    if views.truncated:
        rules = [(r, "") for r in policy.get("rules") or [] if _is_active(r) and _covers(r, methods)]
        return rules or [(None, "no_rule")]
    out: List[Tuple[Optional[Dict[str, Any]], str]] = []
    for view in views.all:
        if _excluded(policy.get("exclusions"), methods, view):
            rule, reason = None, "excluded"
        else:
            rule = select_rule(policy, methods, view)
            reason = "" if rule is not None else "no_rule"
        if not any(r is rule and why == reason for r, why in out):
            out.append((rule, reason))
    return out


def _applicable_rules(policy: Mapping[str, Any], methods: Sequence[str], views: PathViews) -> List[Dict[str, Any]]:
    """The rules evaluate() would judge the request by (none while protection is off)."""
    return [r for r, _ in _readings(policy, methods, views) if r is not None] if policy.get("enabled") else []


def _severity(d: Decision) -> int:
    """How strict a verdict is: the higher one wins between two readings of the same path."""
    if d.action != "allow":
        return 4 if d.action == "challenge" else 5  # block, unavailable
    if d.outcome == "would_block":
        return 3
    if d.outcome == "would_challenge":
        return 2
    return 1 if d.rule is not None else 0


def evaluate(policy: Mapping[str, Any], request: Mapping[str, Any], now_ms: float, verification_available: bool = True,
             verified_crawler_category: Optional[str] = None) -> Decision:
    """Decides one request. Pure: the same policy, request, clock and availability always give the same answer.

    ``request`` keys: method, path, other_paths, other_methods, user_agent, client_ip, token, session_id,
    automation_secret. ``other_paths``: the same path as other layers see it; ``other_methods``: what else the
    application may handle the request as (a method override). Every reading of the path (path_views) is judged on its
    own and the strictest verdict is the answer.
    ``verified_crawler_category``: the category of a crawler verified by DNS, or None.
    """
    views = path_views(request.get("path"), *(request.get("other_paths") or ()))
    path = views.all[0]
    if not policy.get("enabled"):
        return _allow_decision(path, None, "protection_off")
    strictest: Optional[Decision] = None
    for rule, reason in _readings(policy, _methods(request.get("method"), request.get("other_methods")), views):
        d = (_allow_decision(path, None, reason) if rule is None
             else _judge(policy, request, rule, path, now_ms, verification_available, verified_crawler_category))
        if strictest is None or _severity(d) > _severity(strictest):
            strictest = d
    assert strictest is not None  # there is always at least one reading
    return strictest


def _judge(policy: Mapping[str, Any], request: Mapping[str, Any], rule: Dict[str, Any], path: str, now_ms: float,
           verification_available: bool, verified_crawler_category: Optional[str]) -> Decision:
    """The verdict of one rule on the request."""
    if _is_trusted_automation(policy, request):
        return _allow_decision(path, rule, "trusted_automation")
    allow_categories = rule.get("allowCategories") or []
    if allow_categories and verified_crawler_category and verified_crawler_category in allow_categories:
        return _allow_decision(path, rule, "verified_crawler")

    status, claims = validate_token(request.get("token"), policy, request.get("user_agent"), request.get("session_id"), now_ms)
    if status == "valid" and claims is not None:
        if claims.classification == "human" and _ge(claims.human_score, rule.get("humanThreshold")):
            return _finish(path, rule, "allow", "verified_human", status, claims)
        if (claims.classification == "bot" and _is_num(claims.human_score)
                and _ge(1 - claims.human_score, rule.get("botThreshold"))):
            return _finish(path, rule, "block", "bot", status, claims)
        intended = _unknown_action(rule)
        reason = "below_threshold"
    else:
        reason = "unverified" if status == "missing" else "expired_token" if status == "expired" else "invalid_token"
        intended = _unknown_action(rule)
    if intended != "allow" and not verification_available:
        if rule.get("failMode") == "closed":
            return _finish(path, rule, "unavailable", "fail_closed", status, claims)
        return _finish(path, rule, "allow", "fail_open", status, claims)
    return _finish(path, rule, intended, reason, status, claims)


# ---------------------------------------------------------------------------------------------
# Crawler verification (reverse DNS + forward confirmation)

_dns_executor: Optional[concurrent.futures.ThreadPoolExecutor] = None
_dns_executor_lock = threading.Lock()


def _executor() -> concurrent.futures.ThreadPoolExecutor:
    global _dns_executor
    with _dns_executor_lock:
        if _dns_executor is None:
            _dns_executor = concurrent.futures.ThreadPoolExecutor(max_workers=8, thread_name_prefix="ziplogger-bp-dns")
        return _dns_executor


def _system_reverse(ip: str) -> List[str]:
    return [socket.gethostbyaddr(ip)[0]]


def _system_lookup(host: str) -> List[str]:
    return list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, None)))


class CrawlerVerifier:
    """Confirms a declared crawler by reverse DNS then forward DNS. Cached: 12 h verified, 30 min not, 1 min when
    DNS gave no answer (a timeout, no name: that says nothing about the address).

    ``reverse(ip) -> [names]`` and ``lookup(host) -> [addresses]`` default to the system resolver; each
    lookup is given ``timeout`` seconds (1.5 by default). They may be plain or ``async`` functions.
    """

    def __init__(self, reverse: Optional[Callable[[str], Any]] = None, lookup: Optional[Callable[[str], Any]] = None,
                 now: Optional[Callable[[], float]] = None, timeout: float = 1.5):
        self.reverse = reverse or _system_reverse
        self.lookup = lookup or _system_lookup
        self.now = now or _now_ms
        self.timeout = timeout
        self.cache: Dict[str, Tuple[Optional[str], float]] = {}
        self._lock = threading.Lock()

    def _begin(self, user_agent: Optional[str], ip: Optional[str]):
        """(done, category) when no lookup is needed, else (False, (bot, addr, key, plain))."""
        bot = identify_bot(user_agent)
        if bot is None or not bot.verify_domains or not ip:
            return True, None
        addr = _to_v4_if_mapped(_parse_ip(ip))
        if not addr:
            return True, None
        key = bot.name + "|" + addr.hex()
        with self._lock:
            hit = self.cache.get(key)
        if hit is not None and hit[1] > self.now():
            return True, hit[0]
        plain = ".".join(str(b) for b in addr) if len(addr) == 4 else ip
        return False, (bot, addr, key, plain)

    @staticmethod
    def _matches_domain(bot: Bot, names: Any) -> Optional[str]:
        first = names[0] if names else ""
        host = _str_or_empty(first)
        if host.endswith("."):
            host = host[:-1]
        host = host.lower()
        if host and any(host == d or host.endswith("." + d) for d in bot.verify_domains):
            return host
        return None

    @staticmethod
    def _confirms(found: Any, addr: bytes) -> bool:
        for a in found or []:
            text = a.get("address", a) if isinstance(a, dict) else a
            b = _to_v4_if_mapped(_parse_ip(text))
            if b is not None and b == addr:
                return True
        return False

    def _store(self, key: str, category: Optional[str], answered: bool) -> Optional[str]:
        with self._lock:
            if len(self.cache) > 10000:
                self.cache.clear()
            self.cache[key] = (category, self.now() + (12 * 3600e3 if category else 30 * 60e3 if answered else 60e3))
        return category

    def _call(self, fn: Callable[[str], Any], arg: str) -> Any:
        if inspect.iscoroutinefunction(fn):
            return asyncio.run(asyncio.wait_for(fn(arg), self.timeout))
        return _executor().submit(fn, arg).result(timeout=self.timeout)

    async def _call_async(self, fn: Callable[[str], Any], arg: str) -> Any:
        if inspect.iscoroutinefunction(fn):
            return await asyncio.wait_for(fn(arg), self.timeout)
        loop = asyncio.get_running_loop()
        return await asyncio.wait_for(loop.run_in_executor(_executor(), fn, arg), self.timeout)

    def verify(self, user_agent: Optional[str], ip: Optional[str]) -> Optional[str]:
        """The category of a crawler whose claimed identity checks out by DNS, or None. Blocks up to 2 x timeout."""
        done, state = self._begin(user_agent, ip)
        if done:
            return state
        bot, addr, key, plain = state
        category, answered = None, False
        try:
            names = self._call(self.reverse, plain)
            answered = bool(names)
            host = self._matches_domain(bot, names)
            if host:
                found = self._call(self.lookup, host)
                answered = bool(found)
                if self._confirms(found, addr):
                    category = bot.category
        except Exception:
            category, answered = None, False
        return self._store(key, category, answered)

    async def verify_async(self, user_agent: Optional[str], ip: Optional[str]) -> Optional[str]:
        """verify() without blocking the event loop."""
        done, state = self._begin(user_agent, ip)
        if done:
            return state
        bot, addr, key, plain = state
        category, answered = None, False
        try:
            names = await self._call_async(self.reverse, plain)
            answered = bool(names)
            host = self._matches_domain(bot, names)
            if host:
                found = await self._call_async(self.lookup, host)
                answered = bool(found)
                if self._confirms(found, addr):
                    category = bot.category
        except Exception:
            category, answered = None, False
        return self._store(key, category, answered)


# ---------------------------------------------------------------------------------------------
# Decision counters and samples


class DecisionRecorder:
    """Aggregates decisions between reports: counters per rule/minute/outcome/reason (at most 5000),
    up to 200 samples of non-allowed decisions, token status buckets, and the last 20 errors."""

    MAX_COUNTERS = 5000
    MAX_SAMPLES = 200
    MAX_ERRORS = 20

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.errors: List[Dict[str, str]] = []
        self.unsent_errors: List[Dict[str, str]] = []
        self._reset()

    def _reset(self) -> None:
        self.counters: Dict[Tuple[str, int, str, str], int] = {}
        self.samples: List[Dict[str, Any]] = []
        self.tokens: Dict[str, int] = {}

    def _count(self, key: Tuple[str, int, str, str], n: int) -> None:
        if len(self.counters) < self.MAX_COUNTERS or key in self.counters:
            self.counters[key] = self.counters.get(key, 0) + n

    def record(self, d: Decision, method: Any, now_ms: float) -> None:
        minute = int(math.floor(now_ms / 60000))
        rule_id = _coalesce(d.rule.get("id"), "") if d.rule else ""
        with self._lock:
            self._count((rule_id, minute, d.outcome, d.reason), 1)
            if d.rule:
                s = d.token_status
                bucket = s if s in ("valid", "missing", "expired") else "invalid"
                self.tokens[bucket] = self.tokens.get(bucket, 0) + 1
            if d.outcome != "allowed" and len(self.samples) < self.MAX_SAMPLES:
                c = d.claims
                self.samples.append({
                    "ruleId": rule_id, "at": _iso(now_ms), "method": _js_str(method)[:8], "path": d.normalized_path[:256],
                    "outcome": d.outcome, "reason": d.reason,
                    "sessionId": c.session if c else None,
                    "classification": c.classification if c else None,
                    "humanScore": c.human_score if c else None,
                })

    def error(self, message: Any, now_ms: float) -> None:
        e = {"at": _iso(now_ms), "message": str(message)[:300]}
        with self._lock:
            self.errors.append(e)
            if len(self.errors) > self.MAX_ERRORS:
                self.errors.pop(0)
            self.unsent_errors.append(e)
            if len(self.unsent_errors) > self.MAX_ERRORS:
                self.unsent_errors.pop(0)

    def drain(self) -> Dict[str, Any]:
        with self._lock:
            report = {
                "counters": [
                    {"ruleId": k[0], "minute": _iso(k[1] * 60000), "outcome": k[2], "reason": k[3], "count": n}
                    for k, n in self.counters.items()
                ],
                "samples": self.samples, "tokens": self.tokens, "errors": self.unsent_errors,
            }
            self._reset()
            self.unsent_errors = []
        return report

    def restore(self, report: Mapping[str, Any]) -> None:
        with self._lock:
            for c in report.get("counters") or []:
                minute_ms = _parse_iso_ms(c.get("minute"))
                if minute_ms is None:
                    continue
                self._count((c.get("ruleId"), int(math.floor(minute_ms / 60000)), c.get("outcome"), c.get("reason")),
                            c.get("count") or 0)
            room = max(0, self.MAX_SAMPLES - len(self.samples))
            self.samples.extend(list(report.get("samples") or [])[:room])
            for k, v in (report.get("tokens") or {}).items():
                self.tokens[k] = self.tokens.get(k, 0) + v
            room = max(0, self.MAX_ERRORS - len(self.unsent_errors))
            self.unsent_errors.extend(list(report.get("errors") or [])[:room])


# ---------------------------------------------------------------------------------------------
# Policy client


def _close_quietly(response: Any) -> None:
    try:
        response.close()
    except Exception:
        pass


def _is_policy(value: Any) -> bool:
    f = value.get("format") if isinstance(value, dict) else None
    return _is_num(f) and f == POLICY_FORMAT


class PolicyClient:
    """Downloads the protection policy (ETag, 304), keeps the last good one (optionally in a cache file),
    and posts the aggregated decisions. ``start()`` runs both from a daemon thread."""

    def __init__(self, api_key: Optional[str], endpoint: str = DEFAULT_ENDPOINT, recorder: Optional[DecisionRecorder] = None,
                 policy_cache_path: Optional[Union[str, "os.PathLike[str]"]] = None, kind: str = "python",
                 logger: Optional[logging.Logger] = None, now: Optional[Callable[[], float]] = None,
                 instance_id: Optional[str] = None, timeout: float = 10.0):
        self.api_key = api_key
        self.endpoint = endpoint
        self.recorder = recorder or DecisionRecorder()
        self.policy_cache_path = os.fspath(policy_cache_path) if policy_cache_path else None
        self.kind = (kind or "python")[:20]
        self.logger = logger or _log
        self.now = now or _now_ms
        self.timeout = timeout
        self.instance_id = instance_id or "%s-%s" % (socket.gethostname(), secrets.token_hex(3))
        self.policy: Optional[Dict[str, Any]] = None
        self.etag: Optional[str] = None
        self.last_success = -math.inf
        self.last_report = self.now()
        self.last_error: Optional[str] = None
        self.ready = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._pid: Optional[int] = None
        self._start_lock = threading.Lock()
        self._load_cache()

    @property
    def configured(self) -> bool:
        k = self.api_key
        if not k or str(k).startswith("__SET_VIA"):
            return False
        try:
            u = urllib.parse.urlsplit(str(self.endpoint))
        except ValueError:
            return False
        return u.scheme in ("http", "https") and bool(u.netloc)

    @property
    def verification_available(self) -> bool:
        """Verification is reachable: the policy was fetched or confirmed unchanged recently."""
        p = self.policy
        if not p:
            return False
        after = p.get("unavailableAfterSeconds") or 180
        return self.now() - self.last_success <= max(60, after) * 1000

    def url(self, path: str) -> str:
        return str(self.endpoint).rstrip("/") + path

    def set_policy(self, policy: Dict[str, Any], fresh: bool = True) -> None:
        self.policy = policy
        if fresh:
            self.last_success = self.now()

    def _headers(self) -> Dict[str, str]:
        return {"X-Api-Key": str(self.api_key), "User-Agent": "ziplogger-python/" + _library_version()}

    def refresh(self) -> None:
        # Freshness counts from when the policy was asked for, not from when the answer arrived: a fetch that started
        # before an outage and completes during it must not make the policy look newer than what ZipLogger last said.
        asked_at = self.now()
        headers = self._headers()
        headers.update({"X-ZipLogger-Instance": self.instance_id, "Accept": "application/json"})
        # Echo the server's ETag: it changes with every edit and whenever the published keys change.
        if self.policy is not None and self.etag:
            headers["If-None-Match"] = self.etag
        try:
            request = urllib.request.Request(self.url("/bot/v1/policy"), headers=headers, method="GET")
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as res:
                    status = res.status
                    body = res.read()
                    etag = res.headers.get("ETag")
            except urllib.error.HTTPError as e:
                _close_quietly(e)
                if e.code == 304:
                    self._success(asked_at)
                    return
                self._fail("policy fetch answered %d" % e.code)
                return
            if status == 304:
                self._success(asked_at)
                return
            if not 200 <= status < 300:
                self._fail("policy fetch answered %d" % status)
                return
            policy = _json_loads(body.decode("utf-8"))
            if not _is_policy(policy) or not policy.get("site"):
                self._fail("policy response was not a policy this version understands")
                return
            self.policy = policy
            self.etag = etag
            self._success(asked_at)
            self._save_cache(body)
        except Exception as e:
            reason = getattr(e, "reason", None)
            self._fail("policy fetch failed: " + str(reason if reason is not None else e))

    def report(self) -> None:
        report = self.recorder.drain()
        self.last_report = self.now()
        report.update({
            "instanceId": self.instance_id, "kind": self.kind, "version": _library_version(), "host": socket.gethostname(),
            "policyVersion": _coalesce((self.policy or {}).get("version"), 0),
        })
        headers = self._headers()
        headers["Content-Type"] = "application/json"
        try:
            request = urllib.request.Request(self.url("/bot/v1/report"), data=_json_dumps(report), headers=headers, method="POST")
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as res:
                    res.read()
            except urllib.error.HTTPError as e:
                _close_quietly(e)
                if e.code >= 500:
                    self.recorder.restore(report)
        except Exception:
            self.recorder.restore(report)

    def _refresh_delay(self) -> float:
        seconds = (self.policy or {}).get("refreshSeconds")
        return min(600, max(5, seconds if _is_num(seconds) else 30))

    def _loop(self, first: bool) -> None:
        if first:
            try:
                self.refresh()
            finally:
                self.ready.set()
        while not self._stop.wait(self._refresh_delay()):
            try:
                self.refresh()
                seconds = (self.policy or {}).get("reportSeconds")
                if self.now() - self.last_report >= max(15, seconds if _is_num(seconds) else 60) * 1000:
                    self.report()
            except Exception:  # pragma: no cover - refresh and report do not raise
                self.logger.exception("ZipLogger Bot Protection: the policy thread failed; it keeps running.")

    def start(self, refresh_first: bool = True) -> None:
        """Starts the daemon thread: first refresh at once (``ready`` is set after it), then poll."""
        with self._start_lock:
            if not self.configured:
                self.ready.set()
                return
            if self._thread is not None and self._pid == os.getpid():
                return
            self._stop = threading.Event()
            self._pid = os.getpid()
            self._thread = threading.Thread(target=self._loop, args=(refresh_first,), name="ziplogger-bot-protection",
                                            daemon=True)
            self._thread.start()

    def ensure_running(self) -> None:
        """A forked worker (gunicorn --preload, uWSGI without lazy-apps) inherits the policy but not the thread
        that keeps it current: start the thread again in the child. Called on every request; cheap."""
        if self._thread is not None and self._pid != os.getpid() and not self._stop.is_set():
            self.start()

    def stop(self) -> None:
        """Stops polling and sends what is left (a final report)."""
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=self.timeout + 1)
        if self.configured:
            self.report()

    def _success(self, asked_at: float) -> None:
        # Two fetches can overlap (the poller and a manual refresh): keep the later one.
        if asked_at > self.last_success:
            self.last_success = asked_at
        self.last_error = None

    def _fail(self, message: str) -> None:
        self.last_error = message
        self.recorder.error(message, self.now())
        self.logger.warning("ZipLogger Bot Protection: %s. The last known policy stays in force.", message)

    def _load_cache(self) -> None:
        p = self.policy_cache_path
        if not p or not os.path.exists(p):
            return
        try:
            with open(p, "rb") as f:
                policy = _json_loads(f.read().decode("utf-8"))
            # Enforced, but not proof that ZipLogger is reachable: last_success stays unset.
            if _is_policy(policy):
                self.policy = policy
        except Exception as e:
            self.logger.warning("ZipLogger Bot Protection: the policy cache %s could not be read: %s", p, e)

    def _save_cache(self, body: bytes) -> None:
        p = self.policy_cache_path
        if not p:
            return
        try:
            with open(p + ".tmp", "wb") as f:
                f.write(body)
            os.replace(p + ".tmp", p)
        except Exception as e:
            self.logger.warning("ZipLogger Bot Protection: the policy cache %s could not be written: %s", p, e)


# ---------------------------------------------------------------------------------------------
# The framework-neutral middleware


# Characters that stay literal when a decoded path is re-encoded (RFC 3986 pchar without '%').
_PATH_SAFE = "/!$&'()*+,;=:@"


def _encode_path(path: str, encoding: str) -> str:
    """Re-encodes the decoded path a WSGI/ASGI server hands over, so path_views sees a raw path.

    The application routes on the decoded path, so the rules are matched against that same path: an
    encoded slash (%2F) is already a separator here, exactly as it is for the application's router."""
    try:
        raw = path.encode(encoding)
    except UnicodeEncodeError:
        raw = path.encode("utf-8", "surrogateescape")
    return urllib.parse.quote(raw, safe=_PATH_SAFE)


class _Request:
    __slots__ = ("method", "path", "query", "headers", "remote", "secure")

    def __init__(self, method: str, path: str, query: str, headers: Callable[[str], Optional[str]],
                 remote: Optional[str], secure: bool):
        self.method = method
        self.path = path  # already re-encoded, starts with '/'
        self.query = query
        self.headers = headers
        self.remote = remote
        self.secure = secure

    def header(self, name: str) -> Optional[str]:
        return self.headers(name.lower())

    @property
    def original_url(self) -> str:
        return self.path + ("?" + self.query if self.query else "")


class _Response:
    __slots__ = ("status", "headers", "body")

    def __init__(self, status: int, headers: List[Tuple[str, str]], body: bytes = b""):
        self.status = status
        self.headers = headers
        self.body = body


_REASONS = {200: "OK", 302: "Found", 401: "Unauthorized", 403: "Forbidden", 503: "Service Unavailable"}


def _parse_cookies(header: Optional[str]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for part in (header or "").split(";"):
        i = part.find("=")
        if i <= 0:
            continue
        k = part[:i].strip()
        if k not in out:
            v = part[i + 1:].strip()
            try:
                out[k] = _decode_uri_component(v)
            except ValueError:
                out[k] = v
    return out


def _wants_html(req: _Request) -> bool:
    return "text/html" in (req.header("accept") or "").lower() or req.header("sec-fetch-mode") == "navigate"


def _session_from(req: _Request) -> Optional[str]:
    """The browser session, from the SDK's header or its W3C baggage entry."""
    direct = (req.header(SESSION_HEADER) or "").strip()
    if direct and len(direct) <= 128:
        return direct
    for entry in (req.header("baggage") or "").split(","):
        kv = entry.split(";")[0].split("=")
        if len(kv) >= 2 and kv[0].strip() == "session.id":
            try:
                v = _decode_uri_component("=".join(kv[1:]).strip())
            except ValueError:
                return None
            return v if 0 < len(v) <= 128 else None
    return None


def _hops(trust_proxy: Any) -> int:
    if trust_proxy is True:
        return 1
    if isinstance(trust_proxy, int) and not isinstance(trust_proxy, bool) and trust_proxy > 0:
        return trust_proxy
    return 0


def _is_secure(req: _Request, trust_proxy: Any) -> bool:
    if req.secure:
        return True
    return bool(trust_proxy) and (req.header("x-forwarded-proto") or "").split(",")[0].strip() == "https"


def _client_ip(req: _Request, trust_proxy: Any) -> Optional[str]:
    """Without trust_proxy, the socket address. With it, X-Forwarded-For read from the RIGHT: each proxy appends
    the address it received the request from, so the left-most entries are whatever the client sent."""
    remote = req.remote or None
    hops = _hops(trust_proxy)
    if not hops:
        return remote
    entries = [s.strip() for s in (req.header("x-forwarded-for") or "").split(",") if s.strip()]
    if not entries:
        return remote
    return entries[max(0, len(entries) - hops)]


def _overridden_methods(req: _Request, method: str) -> List[str]:
    """The method a POST asks to be handled as (X-HTTP-Method-Override, read by method-override middleware and by many
    API gateways), so a rule for PUT or DELETE covers it as well."""
    if method != "POST":
        return []
    values = ",".join(req.header(h) or "" for h in ("x-http-method-override", "x-http-method", "x-method-override")).split(",")
    return [v for v in map(str.strip, values) if re.fullmatch("[A-Za-z]{1,16}", v)]


def _safe_local_path(path: str) -> str:
    """A path on this site: leading slashes and backslashes collapse to one, so //evil.example cannot redirect off-site."""
    return "/" + (path or "").lstrip("/\\")


def _absolute_url(req: _Request, trust_proxy: Any) -> str:
    host = (req.header("x-forwarded-host") if trust_proxy else None) or req.header("host") or "localhost"
    scheme = "https" if _is_secure(req, trust_proxy) else "http"
    return "%s://%s%s" % (scheme, host.split(",")[0].strip(), req.original_url)


def _verify_url(policy: Mapping[str, Any], req: _Request, trust_proxy: Any) -> str:
    base = _js_str(policy.get("verifyUrl"))
    sep = "&" if "?" in base else "?"
    return base + sep + "return=" + _encode_uri_component(_absolute_url(req, trust_proxy))


def _html_encode(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&#39;"))


def _json_response(status: int, body: Mapping[str, Any], extra: Sequence[Tuple[str, str]] = ()) -> _Response:
    headers = [("Content-Type", "application/json; charset=utf-8"), ("Cache-Control", "no-store")]
    headers.extend(extra)
    return _Response(status, headers, _json_dumps(body))


def _redirect(location: str, extra: Sequence[Tuple[str, str]] = ()) -> _Response:
    headers = list(extra)
    headers.extend([("Location", location), ("Cache-Control", "no-store")])
    return _Response(302, headers)


def _form_pairs(query: str) -> List[Tuple[str, str]]:
    """URLSearchParams parsing: '&'-separated, '+' is a space, percent escapes decoded (invalid UTF-8 replaced)."""
    pairs: List[Tuple[str, str]] = []
    for part in query.split("&"):
        if not part:
            continue
        k, _, v = part.partition("=")
        pairs.append((urllib.parse.unquote_plus(k, errors="replace"), urllib.parse.unquote_plus(v, errors="replace")))
    return pairs


class BotProtection:
    """The middleware's engine, shared by the WSGI and ASGI adapters. Use those instead of this class.

    Options (keyword arguments):

    - ``api_key`` (required): a workspace key with the ``botprotect`` scope. Secret; server-side only.
    - ``endpoint``: ZipLogger base URL (default https://app.ziplogger.ai).
    - ``policy_cache_path``: file for the last good policy, so a restart while ZipLogger is unreachable still enforces it.
    - ``fail_mode_without_policy``: ``"open"`` (default) or ``"closed"`` before any policy was ever loaded.
    - ``always_allow_paths``: never evaluated (default /health, /healthz, /favicon.ico, /robots.txt).
    - ``verify_crawlers`` (default True), ``diagnostic_headers`` (default False).
    - ``trust_proxy`` (default False: the client IP is the socket address; True behind one proxy you control,
      or the number of proxy hops; X-Forwarded-For is read from the right).
    - ``logger``: a ``logging.Logger`` (default ``logging.getLogger("ziplogger.bot_protection")``).
    """

    def __init__(self, api_key: Optional[str] = None, *, endpoint: str = DEFAULT_ENDPOINT,
                 policy_cache_path: Optional[Union[str, "os.PathLike[str]"]] = None, fail_mode_without_policy: str = "open",
                 always_allow_paths: Iterable[str] = DEFAULT_ALWAYS_ALLOW_PATHS, verify_crawlers: bool = True,
                 diagnostic_headers: bool = False, trust_proxy: Union[bool, int] = False,
                 logger: Optional[logging.Logger] = None, kind: str = "python", auto_start: bool = True,
                 now: Optional[Callable[[], float]] = None, instance_id: Optional[str] = None,
                 recorder: Optional[DecisionRecorder] = None, client: Optional[PolicyClient] = None,
                 crawler_verifier: Optional[CrawlerVerifier] = None):
        _require_crypto()
        self.fail_mode_without_policy = fail_mode_without_policy
        self.always_allow_paths = list(always_allow_paths)
        self.verify_crawlers = verify_crawlers
        self.diagnostic_headers = diagnostic_headers
        self.trust_proxy = trust_proxy
        self.logger = logger or _log
        self.now = now or _now_ms
        self.recorder = recorder or DecisionRecorder()
        self.client = client or PolicyClient(api_key, endpoint, self.recorder, policy_cache_path, kind, self.logger,
                                             self.now, instance_id)
        self.crawlers = crawler_verifier or CrawlerVerifier(now=self.now)
        if auto_start:
            if self.client.configured:
                self.client.start()
            else:
                self.client.ready.set()
                self.logger.warning("ZipLogger Bot Protection is not configured (api_key); no rule is enforced.")
        else:
            self.client.ready.set()

    @property
    def ready(self) -> threading.Event:
        """Set once the first policy fetch finished (successfully or not)."""
        return self.client.ready

    def close(self) -> None:
        """Stops the policy thread and sends a final report."""
        self.client.stop()

    def _handle(self, req: _Request):
        """A generator: may yield ``(user_agent, client_ip)`` for a DNS crawler check and receive the category.
        Returns ``(response or None, extra headers for a passed-through response, decision or None)``."""
        policy = self.client.policy
        raw_path = req.original_url
        views = path_views(raw_path)
        # Never evaluated: only when every reading of the path is on the list.
        if not views.truncated and all(any(matches_pattern(p, v) for p in self.always_allow_paths) for v in views.all):
            return None, [], None

        if policy is None:
            if self.client.configured and self.fail_mode_without_policy == "closed":
                self.recorder.error("no protection policy loaded; failing closed", self.now())
                return _json_response(503, {"error": "verification_unavailable"}, [("Retry-After", "30")]), [], None
            return None, [], None

        # Returning from the verification page: move the token from the URL into an HttpOnly cookie, reload clean.
        method = (req.method or "GET").upper()
        if method == "GET" and "?" in raw_path:
            param = _js_str(policy.get("tokenParam")).lower()
            pairs = _form_pairs(req.query)
            values = [v for k, v in pairs if k.lower() == param]
            if len(values) == 1:
                status, claims = validate_token(values[0], policy, req.header("user-agent"), None, self.now())
                extra: List[Tuple[str, str]] = []
                # Only a human token is handed over in a link (the verification page issues nothing else); accepting a
                # bot token here would let anyone lock a visitor out by sending them a link carrying one.
                if status == "valid" and claims is not None and claims.classification == "human":
                    max_age = max(1, claims.expires_at - math.floor(self.now() / 1000))
                    secure = "; Secure" if _is_secure(req, self.trust_proxy) else ""
                    extra.append(("Set-Cookie", "%s=%s; Path=/; Max-Age=%s; HttpOnly; SameSite=Lax%s"
                                  % (_js_str(policy.get("cookieName")), values[0], _num_text(max_age), secure)))
                rest = "&".join(_form_encode(k) + "=" + _form_encode(v) for k, v in pairs if k.lower() != param)
                return _redirect(_safe_local_path(req.path) + ("?" + rest if rest else ""), extra), [], None

        try:
            authz = (req.header(_js_str(policy.get("headerName"))) or "").strip()
            from_header = authz[7:].strip() if authz[:7].lower() == "bearer " else authz
            token = from_header or _parse_cookies(req.header("cookie")).get(_js_str(policy.get("cookieName"))) or None
            request = {
                "method": method, "path": raw_path, "other_methods": _overridden_methods(req, method),
                "user_agent": req.header("user-agent") or "",
                "client_ip": _client_ip(req, self.trust_proxy), "token": token,
                # Session binding applies to a token the SDK sends with its own session (header); a cookie may come
                # from the hosted verification page, whose session is not the one the site's own fetches name in
                # baggage. A header token without a session is refused: the SDK always sends both.
                "session_id": _coalesce(_session_from(req), "") if from_header else None,
                "automation_secret": req.header(AUTOMATION_HEADER) or "",
            }
            # DNS only when it can change the outcome: a rule applies here and lets some crawler category through.
            crawler_category = None
            claimed = identify_bot(request["user_agent"])
            if self.verify_crawlers and claimed is not None and claimed.verify_domains:
                rules = _applicable_rules(policy, _methods(method, request["other_methods"]), views)
                if any(r.get("allowCategories") for r in rules):
                    crawler_category = yield (request["user_agent"], request["client_ip"])
            decision = evaluate(policy, request, self.now(), self.client.verification_available, crawler_category)
            self.recorder.record(decision, method, self.now())
        except Exception as e:
            # A bug here must not take the site down: let the request through and make the error visible.
            self.logger.error("ZipLogger Bot Protection could not evaluate %s; the request was allowed.", raw_path,
                              exc_info=True)
            self.recorder.error("evaluation failed: " + type(e).__name__, self.now())
            return None, [], None

        headers: List[Tuple[str, str]] = []
        if self.diagnostic_headers:
            headers.append(("X-ZipLogger-Protection", "%s; %s" % (decision.outcome, decision.reason)))

        if decision.action == "allow":
            return None, headers, decision
        scope = decision.rule.get("scope") if decision.rule else None
        if decision.action == "challenge":
            url = _verify_url(policy, req, self.trust_proxy)
            if scope != "api" and _wants_html(req) and method == "GET":
                return _redirect(url, headers), [], decision
            headers.append(("WWW-Authenticate", "ZipLogger-Verification"))
            return _json_response(401, {"error": "bot_verification_required", "verifyUrl": url}, headers), [], decision
        if decision.action == "block":
            page = policy.get("blockPageHtml")
            if scope != "api" and _wants_html(req) and page:
                body = _js_str(page).replace("{{verifyUrl}}", _html_encode(_verify_url(policy, req, self.trust_proxy)))
                headers.extend([
                    ("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "no-store"),
                    # The block page carries no script; this makes sure nothing injected into it could run.
                    ("Content-Security-Policy", BLOCK_PAGE_CSP), ("X-Content-Type-Options", "nosniff"),
                ])
                return _Response(403, headers, body.encode("utf-8")), [], decision
            return _json_response(403, {"error": "automated_traffic_blocked"}, headers), [], decision
        headers.append(("Retry-After", "30"))
        return _json_response(503, {"error": "verification_unavailable"}, headers), [], decision

    def handle(self, req: _Request):
        """Runs the decision synchronously (DNS checks block for at most the verifier's timeout)."""
        try:
            self.client.ensure_running()
            gen = self._handle(req)
            try:
                args = next(gen)
                while True:
                    try:
                        category = self.crawlers.verify(*args)
                    except Exception as e:
                        args = gen.throw(e)
                        continue
                    args = gen.send(category)
            except StopIteration as stop:
                return stop.value
        except Exception:
            self.logger.error("ZipLogger Bot Protection failed; the request was allowed.", exc_info=True)
            return None, [], None

    async def handle_async(self, req: _Request):
        """Runs the decision on the event loop; a DNS check runs in a thread pool."""
        try:
            self.client.ensure_running()
            gen = self._handle(req)
            try:
                args = next(gen)
                while True:
                    try:
                        category = await self.crawlers.verify_async(*args)
                    except Exception as e:
                        args = gen.throw(e)
                        continue
                    args = gen.send(category)
            except StopIteration as stop:
                return stop.value
        except Exception:
            self.logger.error("ZipLogger Bot Protection failed; the request was allowed.", exc_info=True)
            return None, [], None


# ---------------------------------------------------------------------------------------------
# WSGI


def _wsgi_headers(environ: Mapping[str, Any]) -> Callable[[str], Optional[str]]:
    def get(name: str) -> Optional[str]:
        key = name.upper().replace("-", "_")
        if key in ("CONTENT_TYPE", "CONTENT_LENGTH"):
            v = environ.get(key)
        else:
            v = environ.get("HTTP_" + key)
        return None if v is None else str(v)

    return get


class BotProtectionMiddleware:
    """WSGI middleware (Flask, Django, any WSGI app)::

        app.wsgi_app = BotProtectionMiddleware(app.wsgi_app, api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])

    The decision is in ``environ["ziplogger.bot_protection"]`` for the wrapped application.
    ``ready`` is set after the first policy fetch; ``close()`` stops the policy thread and sends a final report.
    See :class:`BotProtection` for the options.
    """

    def __init__(self, app: Callable[..., Any], api_key: Optional[str] = None, **options: Any):
        options.setdefault("kind", "python-wsgi")
        self.app = app
        self.protection = BotProtection(api_key, **options)
        self.client = self.protection.client
        self.recorder = self.protection.recorder
        self.ready = self.protection.ready

    def close(self) -> None:
        self.protection.close()

    def __call__(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        try:
            path = _encode_path((environ.get("SCRIPT_NAME") or "") + (environ.get("PATH_INFO") or ""), "latin-1") or "/"
            req = _Request(
                method=str(environ.get("REQUEST_METHOD") or "GET"),
                path=path if path.startswith("/") else "/" + path,
                query=str(environ.get("QUERY_STRING") or ""),
                headers=_wsgi_headers(environ),
                remote=environ.get("REMOTE_ADDR") or None,
                secure=environ.get("wsgi.url_scheme") == "https",
            )
            response, extra, decision = self.protection.handle(req)
        except Exception:
            self.protection.logger.error("ZipLogger Bot Protection failed; the request was allowed.", exc_info=True)
            response, extra, decision = None, [], None

        if response is not None:
            headers = list(response.headers)
            headers.append(("Content-Length", str(len(response.body))))
            start_response("%d %s" % (response.status, _REASONS.get(response.status, "")), headers)
            return [response.body]

        if decision is not None:
            environ["ziplogger.bot_protection"] = decision
        if not extra:
            return self.app(environ, start_response)

        def start_with_headers(status: str, headers: List[Tuple[str, str]], exc_info: Any = None) -> Any:
            return start_response(status, list(headers) + extra, exc_info)

        return self.app(environ, start_with_headers)


# ---------------------------------------------------------------------------------------------
# ASGI

_JOINED_HEADERS = {"x-forwarded-for": ", ", "x-forwarded-proto": ", ", "x-forwarded-host": ", ", "baggage": ", ",
                   "accept": ", ", "cookie": "; "}


def _asgi_headers(raw: Iterable[Tuple[bytes, bytes]]) -> Callable[[str], Optional[str]]:
    values: Dict[str, List[str]] = {}
    for k, v in raw or []:
        values.setdefault(bytes(k).decode("latin-1").lower(), []).append(bytes(v).decode("latin-1"))

    def get(name: str) -> Optional[str]:
        found = values.get(name)
        if not found:
            return None
        sep = _JOINED_HEADERS.get(name)
        return sep.join(found) if sep else found[0]

    return get


class BotProtectionASGIMiddleware:
    """ASGI middleware (FastAPI, Starlette, Django ASGI)::

        app = BotProtectionASGIMiddleware(app, api_key=os.environ["ZIPLOGGER_BOTPROTECT_KEY"])
        # or, in FastAPI/Starlette: app.add_middleware(BotProtectionASGIMiddleware, api_key=...)

    Only ``http`` requests are evaluated; ``lifespan`` and ``websocket`` pass through untouched. The decision is
    in ``scope["ziplogger.bot_protection"]``. See :class:`BotProtection` for the options.
    """

    def __init__(self, app: Callable[..., Any], api_key: Optional[str] = None, **options: Any):
        options.setdefault("kind", "python-asgi")
        self.app = app
        self.protection = BotProtection(api_key, **options)
        self.client = self.protection.client
        self.recorder = self.protection.recorder
        self.ready = self.protection.ready

    def close(self) -> None:
        self.protection.close()

    async def __call__(self, scope: Dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        try:
            path = _encode_path(scope.get("path") or "/", "utf-8")
            client = scope.get("client")
            req = _Request(
                method=str(scope.get("method") or "GET"),
                path=path if path.startswith("/") else "/" + path,
                query=bytes(scope.get("query_string") or b"").decode("latin-1"),
                headers=_asgi_headers(scope.get("headers") or []),
                remote=client[0] if client else None,
                secure=scope.get("scheme") in ("https", "wss"),
            )
            response, extra, decision = await self.protection.handle_async(req)
        except Exception:
            self.protection.logger.error("ZipLogger Bot Protection failed; the request was allowed.", exc_info=True)
            response, extra, decision = None, [], None

        if response is not None:
            headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in response.headers]
            headers.append((b"content-length", str(len(response.body)).encode("ascii")))
            await send({"type": "http.response.start", "status": response.status, "headers": headers})
            await send({"type": "http.response.body", "body": response.body})
            return

        if decision is not None:
            scope = dict(scope)
            scope["ziplogger.bot_protection"] = decision
        if not extra:
            await self.app(scope, receive, send)
            return
        encoded = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in extra]

        async def send_with_headers(message: Dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                message = dict(message)
                message["headers"] = list(message.get("headers") or []) + encoded
            await send(message)

        await self.app(scope, receive, send_with_headers)
