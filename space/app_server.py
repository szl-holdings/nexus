#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""HTTP server for the Python-only NEXUS Space runtime.

Serves the prerendered browser workstation from a static directory and answers
the read-only runtime API (/api/build-info, /health, /healthz, /api/probes).
Response codes and headers follow what the previous Nitro runtime sent: unknown
paths and non-GET methods are 404 HTML, hashed /assets/* are immutable. It mints
no receipts, holds no credentials and has no external effectors.
"""
from __future__ import annotations

import hashlib
import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nexus_runtime as rt  # noqa: E402
from static_assets import BundleError, MAX_FILE_BYTES, StaticBundleVerifier, _read  # noqa: E402

API_JSON_HEADERS = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
}
IMMUTABLE = "public, max-age=31536000, immutable"
UNVERIFIED = (503, {"content-type": "text/plain; charset=utf-8", "cache-control": "no-store"},
              b"STATIC_BUNDLE_UNVERIFIED")
REDIRECTED_API_PATHS = ("/api/build-info", "/health", "/healthz")


class NexusHandler(BaseHTTPRequestHandler):
    server_version = "nexus"
    sys_version = ""

    def do_GET(self) -> None:  # noqa: N802
        self._respond(*self._route(), head=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self._respond(*self._route(), head=True)

    def _fall_through(self) -> None:
        self._respond(*self._not_found(), head=False)

    def __getattr__(self, name: str):
        # Every other method falls through to 404 like Nitro, not the stdlib 501 page.
        if name.startswith("do_"):
            return self._fall_through
        raise AttributeError(name)

    def end_headers(self) -> None:
        # Every response says nosniff, including the stdlib's own error pages.
        self.send_header("x-content-type-options", "nosniff")
        super().end_headers()

    def _route(self) -> tuple[int, dict[str, str], bytes]:
        try:
            url = urlsplit(self.path)
        except ValueError:
            # urllib.parse rejects malformed authorities before route matching.
            return 400, {"content-type": "text/plain; charset=utf-8",
                         "cache-control": "no-store"}, b"Bad Request"
        path = url.path
        canonical = "/" + "/".join(segment for segment in path.split("/") if segment)
        if canonical != path and canonical in REDIRECTED_API_PATHS:
            # Nitro (TanStack Start) answers extra slashes with a 307 to the clean path.
            return 307, {"location": canonical + (f"?{url.query}" if url.query else "")}, b""
        if path == "/api/build-info":
            return 200, dict(API_JSON_HEADERS), rt.dumps(rt.build_info(self._revision()))
        if path in ("/health", "/healthz"):
            health = rt.runtime_health(self._revision())
            health["static_bundle"] = self.server.static_verifier.snapshot()
            health["ready"] = health["source_bound"] and health["static_bundle"]["ready"]
            health["ok"] = health["ready"]
            health["status"] = "ok" if health["ready"] else "degraded"
            return (200 if health["ready"] else 503), dict(API_JSON_HEADERS), rt.dumps(health)
        if canonical == "/api/probes":
            if self.command != "GET":
                return 405, dict(API_JSON_HEADERS), b""
            if url.query:
                status, payload = self.server.probe_observations.observe(
                    self.command, url.query, self._revision)
                return status, dict(API_JSON_HEADERS), rt.dumps(payload)
            # Legacy array retains shape but cannot bypass generation admission
            # or initiate any upstream probe without a bounded request identity.
            rows = [{"id": e["id"], "label": e["label"], "status": rt.UNAVAILABLE,
                     "detail": "strict source-bound transport unavailable", "at": 0}
                    for e in rt.ENDPOINTS]
            return 200, dict(API_JSON_HEADERS), rt.dumps(rows)
        return self._static(path)

    def _revision(self) -> str:
        return rt.read_source_revision(self.server.source_file)

    def _static(self, path: str) -> tuple[int, dict[str, str], bytes]:
        root: Path = self.server.static_dir
        relative = "index.html" if path == "/" else unquote(path).lstrip("/")
        if "\x00" in relative:
            return self._not_found()
        candidate = root / relative
        try:
            resolved = candidate.resolve()
            if not resolved.is_relative_to(root) or not resolved.is_file():
                return self._not_found()
        except OSError:  # e.g. a path segment longer than the filesystem allows
            return self._not_found()
        # Admit, read (O_NOFOLLOW) and hash only the requested name: through a
        # symlink, another listed file's digest would vouch for these bytes.
        if resolved != candidate:
            return UNVERIFIED
        # Reject unlisted or stale assets before opening the file. The periodic
        # manifest check does not bound a file that grows between checks.
        name = candidate.relative_to(root).as_posix()
        expected = self.server.static_verifier.expected_digest(name)
        if expected is None:
            return UNVERIFIED
        try:
            body = _read(candidate, MAX_FILE_BYTES)
        except (OSError, BundleError):
            return UNVERIFIED
        # Recheck admission and hash the bytes actually served.
        if (self.server.static_verifier.expected_digest(name) != expected
                or hashlib.sha256(body).hexdigest() != expected):
            return UNVERIFIED
        headers = {"content-type": _content_type(candidate)}
        if candidate.is_relative_to(root / "assets"):
            headers["cache-control"] = IMMUTABLE
        return 200, headers, body

    def _not_found(self) -> tuple[int, dict[str, str], bytes]:
        body = b"Not Found"
        expected = self.server.static_verifier.expected_digest("index.html")
        index = self.server.static_dir / "index.html"
        try:
            shell = _read(index, MAX_FILE_BYTES) if expected and index.is_file() else None
        except (OSError, BundleError):
            shell = None
        if (shell is not None and self.server.static_verifier.expected_digest("index.html") == expected
                and hashlib.sha256(shell).hexdigest() == expected):
            body = shell
        return 404, {"content-type": "text/html; charset=utf-8"}, body

    def _respond(self, status: int, headers: dict[str, str], body: bytes, head: bool) -> None:
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if not head:
            self.wfile.write(body)


def _content_type(path: Path) -> str:
    kind = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return f"{kind}; charset=utf-8" if kind.startswith("text/") else kind


class NexusHTTPServer(ThreadingHTTPServer):
    def server_close(self):
        if hasattr(self, "static_verifier"):
            self.static_verifier.stop()
        super().server_close()


def make_server(host: str, port: int, static_dir: Path, source_file: Path) -> ThreadingHTTPServer:
    verifier = StaticBundleVerifier(Path(static_dir).resolve())
    server = NexusHTTPServer((host, port), NexusHandler)
    server.daemon_threads = True
    server.static_dir = Path(static_dir).resolve()
    server.source_file = Path(source_file)
    server.static_verifier = verifier
    server.probe_observations = rt.ProbeObservationGate()
    verifier.start()
    return server


def main() -> int:
    server = make_server(
        os.environ.get("HOST", "0.0.0.0"),
        int(os.environ.get("PORT", "7860")),
        Path(os.environ.get("NEXUS_STATIC_DIR", "/app/static")),
        Path(os.environ.get("SOURCE_GITHUB_SHA_FILE", "/app/SOURCE_GITHUB_SHA")),
    )
    print(f"nexus runtime listening on {server.server_address[0]}:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
