#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Runtime payloads for the Python-served NEXUS Space.

Byte-for-byte port of ``src/lib/nexus/source-identity.ts``. The parity test
``scripts/space-runtime-parity.test.mjs`` runs both implementations on the same
inputs, so any change here must be made in the TypeScript source as well.
"""
from __future__ import annotations

import json
import socket
import ssl
from email.message import Message
from urllib.parse import urlsplit, urljoin, parse_qs
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

SOURCE_REPOSITORY = "szl-holdings/nexus"
HF_REPOSITORY = "SZLHOLDINGS/nexus"
DEPLOYMENT_AUTHORITY = "szl-holdings/.github/.github/workflows/publish-nexus-space.yml"
UNAVAILABLE = "UNAVAILABLE"
RUNTIME = "PYTHON_STDLIB_STATIC_WEB_AUDIO"

_EXACT_GIT_REVISION = re.compile(r"[0-9a-f]{40}")
_ZERO_REVISION = "0" * 40
# String.prototype.trim(): ECMAScript WhiteSpace plus LineTerminator. Differs from
# str.strip(), which keeps U+FEFF and also removes U+001C..U+001F and U+0085.
_JS_TRIM = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def normalize_source_revision(raw: object) -> str:
    value = ("" if raw is None else str(raw)).strip(_JS_TRIM).lower()
    if not _EXACT_GIT_REVISION.fullmatch(value) or value == _ZERO_REVISION:
        return UNAVAILABLE
    return value


def read_source_revision(path: str | os.PathLike[str]) -> str:
    try:
        # Like Node readFileSync(path, "utf8"): bad bytes become U+FFFD, newlines stay.
        with open(path, encoding="utf-8", errors="replace", newline="") as handle:
            return handle.read()
    except OSError:
        return UNAVAILABLE


def build_info(raw_revision: object) -> dict:
    source_revision = normalize_source_revision(raw_revision)
    return {
        "schema": "szl.nexus-source-binding/v2",
        "source_repository": SOURCE_REPOSITORY,
        "source_revision": source_revision,
        "hf_repository": HF_REPOSITORY,
        "deployment_authority": DEPLOYMENT_AUTHORITY,
        "source_bound": source_revision != UNAVAILABLE,
        "runtime": RUNTIME,
        "frontend": "REACT_TANSTACK_WEB_AUDIO",
        "audio_execution": "BROWSER_LOCAL_USER_GESTURE",
        "deterministic_python_reference": "SOURCE_ONLY",
        "energy": UNAVAILABLE,
        "uniqueness": "Conjecture 1",
    }


def runtime_health(raw_revision: object) -> dict:
    info = build_info(raw_revision)
    return {
        "schema": "szl.nexus-runtime-health/v1",
        "ok": True,
        "status": "ok" if info["source_bound"] else "degraded",
        "ready": info["source_bound"],
        "service": "nexus",
        "source_repository": info["source_repository"],
        "source_revision": info["source_revision"],
        "source_bound": info["source_bound"],
        "runtime": info["runtime"],
        "frontend": info["frontend"],
        "audio": "USER_GESTURE_REQUIRED",
        "state_storage": "BROWSER_INDEXEDDB",
        "accounts_required": False,
        "external_effectors": False,
        "energy": info["energy"],
        "uniqueness": info["uniqueness"],
    }


ENDPOINTS = [
    # A11oy's /wires + /hatun-mcp surfaces declare this product MCP transport.
    # Distinct from the retired standalone Python Hatun deployment.
    {"id": "hatun", "label": "Hatun product gateway", "url": "https://szlholdings-a11oy.hf.space/mcp/"},
    {"id": "anatomy", "label": "Anatomy", "url": "https://szlholdings-anatomy.hf.space/healthz"},
    {"id": "nexus-space", "label": "NEXUS runtime", "url": "https://szlholdings-nexus.hf.space/api/build-info"},
]

FETCH_REDIRECT_LIMIT = 20
MAX_PROBE_BYTES = 64 * 1024
HATUN_INITIALIZE = {
    "jsonrpc": "2.0", "id": "nexus-probe", "method": "initialize",
    "params": {"protocolVersion": "2024-11-05", "capabilities": {},
               "clientInfo": {"name": "nexus-probe", "version": "1"}},
}


_TRANSPORT_SLOTS = threading.BoundedSemaphore(16)
_TRANSPORT_CONTEXT = threading.local()


def _remaining_transport_time() -> float:
    deadline, cancelled = _TRANSPORT_CONTEXT.budget
    remaining = deadline - time.monotonic()
    if cancelled.is_set() or remaining <= 0:
        raise TimeoutError("response missed the deadline")
    return remaining


# RFC 9112 bounded supported subset. A validated chunk is buffered before
# its bytes can reach the SSE/JSON parser, including the chunk-data CRLF.
_MAX_HEADER_BYTES = 65536
_MAX_HEADER_LINE = 8192
_MAX_HEADER_COUNT = 100
_MAX_CHUNK_LINE = 32
_MAX_CHUNKS = 1024
_MAX_WIRE_BYTES = 512 * 1024
_MAX_SINGLE_CHUNK = 128 * 1024
_HEADER_TOKEN = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+")


def _connect(host, port, tls):
    _remaining_transport_time()
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    _remaining_transport_time()
    last_error = None
    for family, kind, protocol, _, address in addresses[:8]:
        sock = socket.socket(family, kind, protocol)
        try:
            sock.settimeout(_remaining_transport_time())
            sock.connect(address)
            _remaining_transport_time()
            if tls:
                context = ssl.create_default_context()
                # Do not depend on varying Python/OpenSSL default protocol floors.
                # Retain any explicitly stricter TLS 1.3 minimum and the default
                # certificate/hostname checks in both branches.
                if context.minimum_version == ssl.TLSVersion.TLSv1_3:
                    context.minimum_version = ssl.TLSVersion.TLSv1_3
                else:
                    context.minimum_version = ssl.TLSVersion.TLSv1_2
                sock = context.wrap_socket(sock, server_hostname=host,
                                           do_handshake_on_connect=False)
                sock.settimeout(_remaining_transport_time())
                sock.do_handshake()
            _remaining_transport_time()
            return sock
        except OSError as exc:
            last_error = exc
            sock.close()
            _remaining_transport_time()
        except BaseException:
            sock.close()
            raise
    raise last_error or ConnectionError("no transport address")


class _RawResponse:
    def __init__(self, sock):
        self.sock = sock
        self.buffer = bytearray()
        self.pending = bytearray()
        self.wire_bytes = 0
        self.chunks = 0
        self.finished = False
        self.headers = Message()
        line = self._line()
        match = re.fullmatch(rb"HTTP/(1\.[01]) ([0-9]{3})(?: [\x20-\x7e]*)?\r\n", line)
        if not match:
            raise ConnectionError("invalid HTTP status")
        self.version = match[1]
        self.status = int(match[2])
        total = len(line)
        for count in range(_MAX_HEADER_COUNT + 1):
            line = self._line()
            total += len(line)
            if total > _MAX_HEADER_BYTES:
                raise ConnectionError("header budget")
            if line == b"\r\n":
                break
            if count == _MAX_HEADER_COUNT:
                raise ConnectionError("header count")
            name, sep, value = line[:-2].partition(b":")
            if not sep or not _HEADER_TOKEN.fullmatch(name) or any(b < 32 and b != 9 or b >= 127 for b in value):
                raise ConnectionError("invalid header")
            self.headers[name.decode("ascii")] = value.strip(b" \t").decode("ascii")
        self.length = None
        self.chunked = False

    def admit(self):
        lengths = self.headers.get_all("Content-Length") or []
        transfers = self.headers.get_all("Transfer-Encoding") or []
        if self.headers.get_all("Trailer") or len(lengths) > 1 or len(transfers) > 1 or (lengths and transfers):
            raise ConnectionError("ambiguous framing")
        if self.headers.get_all("Content-Encoding") not in (None, ["identity"]):
            raise ConnectionError("unsupported content encoding")
        if self.status in (204, 205):
            if transfers or (lengths and lengths[0] != "0"):
                raise ConnectionError("bodyless status framing")
            self.length = 0
        elif transfers:
            if self.version != b"1.1" or transfers[0].lower() != "chunked":
                raise ConnectionError("unsupported transfer encoding")
            self.chunked = True
        elif lengths:
            raw = lengths[0]
            if not raw.isascii() or not raw.isdigit():
                raise ConnectionError("invalid length")
            digits = raw.lstrip("0") or "0"
            if len(digits) > 7:
                raise _ProbeTooLarge()
            self.length = int(digits)
            if self.length > _MAX_WIRE_BYTES:
                raise _ProbeTooLarge()
        else:
            raise ConnectionError("explicit response framing required")

    def _fill(self):
        budget = _MAX_WIRE_BYTES - self.wire_bytes
        if budget <= 0:
            raise _ProbeTooLarge()
        self.sock.settimeout(_remaining_transport_time())
        block = self.sock.recv(min(4096, budget))
        _remaining_transport_time()
        if not block:
            raise ConnectionError("incomplete response")
        self.wire_bytes += len(block)
        self.buffer.extend(block)

    def _line(self, limit=_MAX_HEADER_LINE):
        while True:
            end = self.buffer.find(b"\n")
            if end >= 0:
                if end + 1 > limit:
                    raise ConnectionError("wire line too long")
                line = bytes(self.buffer[:end+1])
                del self.buffer[:end+1]
                if not line.endswith(b"\r\n") or b"\r" in line[:-2]:
                    raise ConnectionError("invalid wire line")
                return line
            if len(self.buffer) >= limit:
                raise ConnectionError("wire line too long")
            self._fill()

    def _exact(self, count):
        while len(self.buffer) < count:
            self._fill()
        result = bytes(self.buffer[:count])
        del self.buffer[:count]
        return result

    def read1(self, size):
        if self.finished:
            return b""
        if not self.chunked:
            if not self.length:
                self.finished = True
                return b""
            result = self._exact(min(self.length, size))
            self.length -= len(result)
            return result
        if not self.pending:
            line = self._line(_MAX_CHUNK_LINE)
            raw = line[:-2]
            if not re.fullmatch(rb"[0-9A-Fa-f]+", raw):
                raise ConnectionError("unsupported chunk size or extension")
            count = int(raw, 16)
            if count == 0:
                if self._line() != b"\r\n":
                    raise ConnectionError("unsupported trailer")
                self.finished = True
                return b""
            self.chunks += 1
            if self.chunks > _MAX_CHUNKS or count > _MAX_SINGLE_CHUNK:
                raise _ProbeTooLarge()
            body = self._exact(count)
            if self._exact(2) != b"\r\n":
                raise ConnectionError("invalid chunk delimiter")
            self.pending.extend(body)
        result = bytes(self.pending[:size])
        del self.pending[:size]
        return result

    def close(self):
        self.sock.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class _RawOpener:
    def open(self, request, timeout=None):
        if isinstance(request, str):
            request = urllib.request.Request(request)
        method = request.get_method()
        data = request.data or b""
        if method not in ("GET", "POST") or (method == "GET" and data) or len(data) > MAX_PROBE_BYTES:
            raise ConnectionError("unsupported request")
        url = request.full_url
        for followed in range(FETCH_REDIRECT_LIMIT + 1):
            if any(ord(ch) <= 32 or ord(ch) == 127 for ch in url):
                raise ConnectionError("invalid URL")
            parts = urlsplit(url)
            if (parts.scheme not in ("http", "https") or not parts.hostname
                    or parts.username is not None or parts.password is not None or parts.fragment):
                raise ConnectionError("unsupported URL")
            host = parts.hostname.encode("idna").decode("ascii")
            port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
            authority = f"[{host}]" if ":" in host else host
            if parts.port is not None:
                authority += f":{port}"
            target = (parts.path or "/") + (("?" + parts.query) if parts.query else "")
            if not port or not target.startswith("/") or target.startswith("//") or any(ord(c) < 33 or ord(c) >= 127 for c in target + authority):
                raise ConnectionError("invalid request target")
            fields = f"{method} {target} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nAccept-Encoding: identity\r\n"
            if method == "POST":
                fields += f"Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {len(data)}\r\n"
            sock = _connect(host, port, parts.scheme == "https")
            try:
                sock.settimeout(_remaining_transport_time())
                sock.sendall((fields + "\r\n").encode("ascii") + data)
                response = _RawResponse(sock)
                if response.status in (301, 302, 303, 307, 308):
                    locations = response.headers.get_all("Location") or []
                    if method != "GET" or followed == FETCH_REDIRECT_LIMIT or len(locations) != 1:
                        raise ConnectionError("redirect rejected")
                    url = urljoin(url, locations[0])
                    sock.close()
                    continue
                if not 200 <= response.status < 300:
                    raise urllib.error.HTTPError(url, response.status, "HTTP error", response.headers, None)
                response.admit()
                return response
            except BaseException:
                sock.close()
                raise
        raise ConnectionError("redirect count exceeded")


_OPENER = _RawOpener()


class _NotJson(ValueError):
    pass


def _reject_constant(name: str) -> object:
    raise _NotJson(name)


def _is_timeout(exc: BaseException) -> bool:
    reason = getattr(exc, "reason", None)
    return isinstance(exc, TimeoutError) or isinstance(reason, TimeoutError)


class _ProbeTooLarge(ValueError):
    pass


class _InvalidMCPResponse(ValueError):
    pass


def _unique_mcp_object(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise _NotJson("duplicate object key")
        result[key] = value
    return result


# Count nesting in one pass over bounded wire text, before invoking the
# recursive JSON parser. Ignore structure inside strings; malformed string
# syntax is rejected by json.loads, and the scan itself is linear.
_MCP_MAX_DEPTH = 128


def _parse_mcp_json(text: str) -> object:
    depth = 0
    in_string = escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "{[":
            depth += 1
            if depth > _MCP_MAX_DEPTH:
                raise _NotJson("MCP JSON nesting limit")
        elif char in "}]":
            depth -= 1
    # JSON syntax and decoded-key uniqueness, including escaped equivalents.
    return json.loads(text, parse_constant=_reject_constant, object_pairs_hook=_unique_mcp_object)


class _MCPEventStream:
    """Incremental SSE framing with a byte budget through the decisive event."""

    def __init__(self):
        self.size = 0
        self.line = bytearray()
        self.data: list[str] = []
        self.event = ""
        self.skip_lf = False
        self.first_line = True

    def feed(self, chunk: bytes) -> bytes | None:
        for byte in chunk:
            self.size += 1
            if self.size > MAX_PROBE_BYTES:
                raise _ProbeTooLarge()
            if self.skip_lf:
                self.skip_lf = False
                if byte == 10:
                    continue
            if byte not in (10, 13):
                self.line.append(byte)
                continue
            self.skip_lf = byte == 13
            line = self.line.decode("utf-8", errors="replace")
            self.line.clear()
            if self.first_line and line.startswith("\ufeff"):
                line = line[1:]
            self.first_line = False
            if not line:
                data, event = self.data, self.event
                self.data, self.event = [], ""
                if event == "error":
                    raise _InvalidMCPResponse()
                if not data or event not in ("", "message"):
                    continue
                payload = "\n".join(data)
                try:
                    message = _parse_mcp_json(payload)
                except ValueError:
                    raise _InvalidMCPResponse() from None
                if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
                        or "error" in message):
                    raise _InvalidMCPResponse()
                if message.get("id") == HATUN_INITIALIZE["id"]:
                    return payload.encode("utf-8")
                if (("id" in message and (isinstance(message["id"], bool)
                        or not isinstance(message["id"], (str, int, float))))
                        or ("id" not in message if "result" in message else not isinstance(message.get("method"), str))):
                    raise _InvalidMCPResponse()
            elif not line.startswith(":"):
                field, _, value = line.partition(":")
                if value.startswith(" "):
                    value = value[1:]
                if field == "data":
                    self.data.append(value)
                elif field == "event":
                    self.event = value
        return None


def _read_response(url: str | urllib.request.Request, timeout_s: float, *, mcp: bool = False, deadline: float | None = None):
    """Bound the entire response by wall-clock time and actual body bytes.

    At most 16 workers are admitted without a wait queue. DNS/native work
    may outlive callers, retaining its slot; late connection/write and
    result acceptance are fenced. Bytes sent before a timeout cannot be recalled.
    """
    local_deadline = time.monotonic() + timeout_s
    deadline = local_deadline if deadline is None else min(deadline, local_deadline)
    done = threading.Event()
    cancelled = threading.Event()
    outcome: dict = {}
    if not _TRANSPORT_SLOTS.acquire(blocking=False):
        raise TimeoutError("transport capacity unavailable")

    def attempt() -> None:
        _TRANSPORT_CONTEXT.budget = (deadline, cancelled)
        try:
            _remaining_transport_time()
            with _OPENER.open(url, timeout=timeout_s) as response:
                sse = _MCPEventStream() if mcp and response.headers.get(
                    "Content-Type", ""
                ).split(";", 1)[0].strip().lower() == "text/event-stream" else None
                body = bytearray()
                while True:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("response missed the deadline")
                    consumed = sse.size if sse else len(body)
                    chunk = response.read1(min(4096, MAX_PROBE_BYTES + 1 - consumed))
                    _remaining_transport_time()
                    if not chunk:
                        if sse:
                            raise _InvalidMCPResponse()  # EOF does not dispatch an unfinished event.
                        # read1(), unlike read(), permits premature EOF. A valid
                        # JSON prefix must not qualify an incomplete response.
                        if response.length is not None and response.length > 0:
                            raise ConnectionError("incomplete response body")
                        break
                    if sse:
                        message = sse.feed(chunk)
                        if message is not None:
                            body = bytearray(message)
                            break
                        continue
                    body.extend(chunk)
                    if len(body) > MAX_PROBE_BYTES:
                        raise _ProbeTooLarge()
                _remaining_transport_time()
                outcome["result"] = (response.status, bytes(body))
        except Exception as exc:  # noqa: BLE001 - re-raised in the caller
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
            outcome["error"] = exc
        finally:
            del _TRANSPORT_CONTEXT.budget
            _TRANSPORT_SLOTS.release()
            done.set()

    try:
        threading.Thread(target=attempt, daemon=True).start()
    except BaseException:
        _TRANSPORT_SLOTS.release()
        raise
    if not done.wait(max(0.0, deadline - time.monotonic())) or time.monotonic() >= deadline:
        cancelled.set()
        raise TimeoutError("response missed the deadline")
    if "error" in outcome:
        raise outcome["error"]
    return outcome["result"]


def _probe_one(endpoint: dict, timeout_s: float, now_ms: Callable[[], int], *, deadline: float | None = None) -> dict:
    """Mirror probeOne(): bound headers and body by one deadline and byte limit."""
    at = now_ms()
    head = {"id": endpoint["id"], "label": endpoint["label"]}
    if "unavailable" in endpoint:
        return {**head, "status": "UNAVAILABLE", "detail": endpoint["unavailable"], "at": at}
    hatun = endpoint["id"] == "hatun"
    try:
        request = urllib.request.Request(
            endpoint["url"], data=dumps(HATUN_INITIALIZE), method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
        ) if hatun else endpoint["url"]
        status, raw_body = (_read_response(request, timeout_s, mcp=hatun) if deadline is None
                            else _read_response(request, timeout_s, mcp=hatun, deadline=deadline))
    except urllib.error.HTTPError as exc:
        exc.close()
        return {**head, "status": "UNAVAILABLE", "detail": f"HTTP {exc.code}", "at": at}
    except Exception as exc:  # noqa: BLE001 - every other failure is unreachable
        detail = ("response too large" if isinstance(exc, _ProbeTooLarge) else
                  "A11oy MCP handshake unavailable" if isinstance(exc, _InvalidMCPResponse) else
                  "timeout" if _is_timeout(exc) else "cors or unreachable")
        return {**head, "status": "UNAVAILABLE", "detail": detail, "at": at}
    nexus = endpoint["id"] == "nexus-space"
    anatomy = endpoint["id"] == "anatomy"
    unavailable = (
        "runtime source identity unavailable" if nexus else
        "anatomy transport contract unavailable" if anatomy else
        "A11oy MCP handshake unavailable" if hatun else f"HTTP {status}"
    )
    detail = unavailable
    live = not nexus and not anatomy and not hatun
    try:
        # json.loads(bytes) also accepts UTF-16/32 and can decode
        # invalid Unicode. Network MCP JSON is UTF-8 only (RFC 8259 §8.1).
        # Accept one optional UTF-8 BOM, matching TextDecoder.
        wire_json = raw_body.decode("utf-8-sig") if hatun else raw_body
        body = _parse_mcp_json(wire_json) if hatun else json.loads(wire_json, parse_constant=_reject_constant)
        if body is None:
            raise _NotJson("null")  # TS reads a property of null and lands in its catch
        fields = body if isinstance(body, dict) else {}
        if nexus:
            revision = fields.get("source_revision")
            live = (
                fields.get("schema") == "szl.nexus-source-binding/v2"
                and fields.get("source_repository") == SOURCE_REPOSITORY
                and fields.get("hf_repository") == HF_REPOSITORY
                and fields.get("deployment_authority") == DEPLOYMENT_AUTHORITY
                and fields.get("source_bound") is True
                and isinstance(revision, str)
                and revision != UNAVAILABLE
                and normalize_source_revision(revision) == revision
                and fields.get("runtime") == RUNTIME
                and fields.get("energy") == UNAVAILABLE
                and fields.get("uniqueness") == "Conjecture 1"
            )
            detail = "source-bound Python runtime" if live else "runtime source identity unavailable"
        elif anatomy:
            # Transport for a read-only snapshot, not scientific/model qualification.
            live = (
                fields.get("service") == "anatomy-space"
                and fields.get("organ") == "anatomy"
                and fields.get("status") == "ok"
                and fields.get("transport_state") == "REACHABLE"
                and fields.get("authority_state") == "READ_ONLY"
                and fields.get("evidence_state") == "SNAPSHOT"
                and fields.get("verification_state") == "STRUCTURAL_ONLY"
            )
            detail = "read-only transport; snapshot evidence" if live else unavailable
        elif hatun:
            result = fields.get("result")
            result = result if isinstance(result, dict) else {}
            server = result.get("serverInfo")
            server = server if isinstance(server, dict) else {}
            capabilities = result.get("capabilities")
            capabilities = capabilities if isinstance(capabilities, dict) else {}
            tools = capabilities.get("tools")
            live = (
                fields.get("jsonrpc") == "2.0" and fields.get("id") == HATUN_INITIALIZE["id"]
                and "error" not in fields and result.get("protocolVersion") == "2024-11-05"
                and server.get("name") == "szl-a11oy-mcp" and server.get("version") == "1.1.0"
                and isinstance(tools, dict)
                and ("listChanged" not in tools or isinstance(tools["listChanged"], bool))
            )
            detail = "A11oy MCP transport; signing unverified" if live else unavailable
        elif isinstance(fields.get("status"), str):
            detail = fields["status"]
        elif isinstance(fields.get("evidenceState"), str):
            detail = fields["evidenceState"]
        elif isinstance(fields.get("sdk"), str):
            detail = fields["sdk"]
    except Exception:  # noqa: BLE001 - invalid service contracts must remain unavailable
        detail = unavailable
    return {**head, "status": "LIVE" if live else "UNAVAILABLE", "detail": detail, "at": at}


def probe_estate(
    timeout_s: float = 2.8,
    endpoints: list[dict] | None = None,
    now_ms: Callable[[], int] = lambda: int(time.time() * 1000),
    deadline: float | None = None,
) -> list[dict]:
    targets = ENDPOINTS if endpoints is None else endpoints
    def probe(endpoint):
        budget = timeout_s if deadline is None else min(timeout_s, deadline - time.monotonic())
        if budget <= 0:
            return {"id": endpoint["id"], "label": endpoint["label"],
                    "status": UNAVAILABLE, "detail": "timeout", "at": now_ms()}
        return (_probe_one(endpoint, budget, now_ms) if deadline is None
                else _probe_one(endpoint, budget, now_ms, deadline=deadline))
    with ThreadPoolExecutor(max_workers=max(1, len(targets))) as pool:
        return list(pool.map(probe, targets))


PROBE_OBSERVATION_SCHEMA = "szl.nexus-probe-observation/v1"
PROBE_OBSERVATION_TRANSPORT = "PYTHON_STRICT_HTTP_V1"
PROBE_OBSERVATION_TTL_MS = 10000
_GENERATION = re.compile(r"[0-9a-f]{32}")
_ISSUED = re.compile(r"[0-9]{13}")


class ProbeObservationGate:
    """Source-bound, process-local admission for one generation, no retry queue."""

    def __init__(self, now_ms=None, monotonic=None):
        self._now = now_ms or (lambda: int(time.time() * 1000))
        self._monotonic = monotonic or time.monotonic
        self._slots = threading.BoundedSemaphore(4)
        self._lock = threading.Lock()
        self._seen = {}

    def observe(self, method, query, read_revision, probe=None):
        unavailable = {"schema": PROBE_OBSERVATION_SCHEMA, "state": "UNAVAILABLE",
                       "scope": "TRANSPORT_ONLY_SIGNING_UNVERIFIED"}
        if method != "GET":
            return 405, unavailable
        try:
            if not isinstance(query, str) or len(query) > 256:
                raise ValueError("query budget")
            params = parse_qs(query, keep_blank_values=True, strict_parsing=True,
                              errors="strict", max_num_fields=4)
            if set(params) != {"generation", "issued_at", "deadline_at", "source_revision"} or any(len(v) != 1 for v in params.values()):
                raise ValueError("query cardinality")
            generation, issued_raw, deadline_raw, expected = (params[k][0] for k in
                                                ("generation", "issued_at", "deadline_at", "source_revision"))
            if (not _GENERATION.fullmatch(generation) or not _ISSUED.fullmatch(issued_raw) or not _ISSUED.fullmatch(deadline_raw)
                    or normalize_source_revision(expected) != expected or expected == UNAVAILABLE):
                raise ValueError("invalid identity")
            issued, client_deadline = int(issued_raw), int(deadline_raw)
            if not 0 < client_deadline - issued <= 5000:
                raise ValueError("invalid request budget")
        except (ValueError, UnicodeError):
            return 400, unavailable
        started = self._now()
        start_mono = self._monotonic()
        # Conservative +/-2 s clock-skew envelope: subtract the full possible
        # server-behind offset. Outside that assumption no wall-clock identity
        # proves the client deadline; refuse unservable/stale requests.
        admitted_until = client_deadline - 2000
        if not -2000 <= started - issued <= PROBE_OBSERVATION_TTL_MS or started >= admitted_until:
            return 409, unavailable
        deadline_mono = start_mono + (admitted_until - started) / 1000
        if normalize_source_revision(read_revision()) != expected:
            return 409, unavailable
        # Monotonic retention outlasts the maximum admissible timestamp window.
        # Expired same-query replay is refused by the wall-clock issue check.
        with self._lock:
            self._seen = {k: expiry for k, expiry in self._seen.items() if expiry > start_mono}
            if generation in self._seen:
                return 409, unavailable
            if len(self._seen) >= 256:
                return 503, unavailable
            self._seen[generation] = start_mono + 30
        if not self._slots.acquire(blocking=False):
            return 503, unavailable
        try:
            budget = min(2.8, deadline_mono - self._monotonic())
            if budget <= 0:
                return 503, unavailable
            rows = (probe or probe_estate)(timeout_s=budget, deadline=deadline_mono)
            completed = self._now()
            if (not started <= completed <= started + 4000
                    or completed > admitted_until or self._monotonic() >= deadline_mono
                    or normalize_source_revision(read_revision()) != expected):
                return 503, unavailable
            # Scope: the exact fixed endpoint inventory plus time-bound rows.
            # Result must be ordinary probe output, never a proof/signing verdict.
            expected_rows = {e["id"]: e["label"] for e in ENDPOINTS}
            if (type(rows) is not list or len(rows) != len(expected_rows)
                    or any(type(row) is not dict or set(row) != {"id", "label", "status", "detail", "at"}
                           or type(row["id"]) is not str or expected_rows.get(row["id"]) != row["label"]
                           or row["status"] not in ("LIVE", "UNAVAILABLE") or type(row["detail"]) is not str
                           or type(row["at"]) is not int or not started <= row["at"] <= completed
                           for row in rows)
                    or len({row["id"] for row in rows}) != len(expected_rows)):
                return 503, unavailable
            return 200, {
                "schema": PROBE_OBSERVATION_SCHEMA,
                "transport": PROBE_OBSERVATION_TRANSPORT,
                "scope": "TRANSPORT_ONLY_SIGNING_UNVERIFIED",
                "source_repository": SOURCE_REPOSITORY,
                "source_revision": expected,
                "generation": generation,
                "issued_at": issued,
                "deadline_at": client_deadline,
                "started_at": started,
                "completed_at": completed,
                "probes": rows,
            }
        except Exception:
            return 503, unavailable
        finally:
            self._slots.release()


def dumps(payload: object) -> bytes:
    """Serialize like JavaScript ``JSON.stringify`` for these payloads."""
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def main(argv: list[str]) -> int:
    commands = {"build-info": build_info, "health": runtime_health}
    if len(argv) == 2 and argv[0] in commands:
        sys.stdout.buffer.write(dumps(commands[argv[0]](argv[1])))
        return 0
    if len(argv) == 3 and argv[0] == "probes":
        sys.stdout.buffer.write(dumps(probe_estate(float(argv[2]), json.loads(argv[1]))))
        return 0
    print("usage: nexus_runtime.py build-info|health <revision> | probes <endpoints-json> <timeout-s>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
