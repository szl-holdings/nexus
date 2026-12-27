# SPDX-License-Identifier: Apache-2.0
"""space/app_server.py: static workstation plus the runtime API, matching Nitro."""
import hashlib
import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request

import pytest

import app_server
import nexus_runtime as rt

SHA = "0123456789abcdef0123456789abcdef01234567"
INDEX = b"<!DOCTYPE html><html><body>nexus</body></html>"
ASSET = b"console.log(1)"
CHUNK = b"export const chunk = 2"
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Site(str):
    pass


@pytest.fixture()
def site(tmp_path, monkeypatch):
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_bytes(INDEX)
    (static / "assets" / "app-abc123.js").write_bytes(ASSET)
    (static / "assets" / "chunk-def456.js").write_bytes(CHUNK)
    (static / "favicon.svg").write_bytes(b"<svg/>")
    files = [
        {"path": path.relative_to(static).as_posix(), "size": path.stat().st_size,
         "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
        for path in sorted(static.rglob("*")) if path.is_file()
    ]
    (static / "nexus-static-manifest.json").write_text(
        json.dumps({"schema": "szl.nexus-static-manifest/v1", "files": files}))
    (tmp_path / "secret.txt").write_text("outside")
    source = tmp_path / "SOURCE_GITHUB_SHA"
    source.write_text(SHA + "\n")
    monkeypatch.setattr(rt, "probe_estate", lambda *a, **k: [{"id": "x", "label": "X", "status": "LIVE", "detail": "ok", "at": 1}])
    server = app_server.make_server("127.0.0.1", 0, static, source)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    address = Site(f"http://127.0.0.1:{server.server_address[1]}")
    address.server = server
    yield address
    server.shutdown()
    server.server_close()


def fetch(url, method="GET"):
    try:
        with OPENER.open(urllib.request.Request(url, method=method), timeout=5) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


API_HEADERS = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
}


def test_build_info_and_health_match_runtime(site):
    for path, payload in (
        ("/api/build-info", rt.build_info(SHA + "\n")),
        ("/healthz", rt.runtime_health(SHA + "\n")),
        ("/health", rt.runtime_health(SHA + "\n")),
        ("/healthz?probe=1", rt.runtime_health(SHA + "\n")),
    ):
        status, headers, body = fetch(site + path)
        assert status == 200, path
        actual = json.loads(body)
        if path.startswith("/health"):
            bundle = actual.pop("static_bundle")
            assert bundle["ready"] is True
            assert bundle["scope"] == "LOCAL_STATIC_BYTES"
            assert bundle["browser_execution"] == "NOT_EVALUATED"
        assert actual == payload, path
        for key, value in API_HEADERS.items():
            assert headers[key] == value, (path, key)


def test_probes_use_response_json_content_type(site):
    status, headers, body = fetch(site + "/api/probes")
    assert status == 200
    assert headers["content-type"] == "application/json; charset=utf-8"
    assert headers["cache-control"] == "no-store"
    assert json.loads(body) == [{"id": e["id"], "label": e["label"], "status": "UNAVAILABLE",
                                "detail": "strict source-bound transport unavailable", "at": 0}
                               for e in rt.ENDPOINTS]
    assert fetch(site + "/api/probes", "HEAD")[0] == 405


def test_index_and_assets(site):
    status, headers, body = fetch(site + "/")
    assert (status, headers["content-type"], body) == (200, "text/html; charset=utf-8", INDEX)
    assert "cache-control" not in headers
    status, headers, body = fetch(site + "/assets/app-abc123.js")
    assert (status, body) == (200, ASSET)
    assert headers["content-type"] == "text/javascript; charset=utf-8"
    assert headers["cache-control"] == "public, max-age=31536000, immutable"
    status, headers, _ = fetch(site + "/favicon.svg")
    assert (status, headers["content-type"]) == (200, "image/svg+xml")
    assert "cache-control" not in headers


def test_unknown_paths_are_404_html_like_nitro(site):
    for path in ("/some/client/route", "/assets/missing.js", "/" + "a" * 300):
        status, headers, _ = fetch(site + path)
        assert (status, headers["content-type"]) == (404, "text/html; charset=utf-8"), path


def test_traversal_never_leaves_static_dir(site):
    for path in ("/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt"):
        status, _, body = fetch(site + path)
        assert status == 404, path
        assert b"outside" not in body, path


def test_non_get_methods_fall_through_to_404(site):
    for method in ("POST", "PUT", "DELETE", "PROPFIND"):
        status, headers, _ = fetch(site + "/healthz", method)
        assert (status, headers["x-content-type-options"]) == (404, "nosniff"), method


def test_api_paths_with_trailing_slashes_redirect_like_nitro(site):
    no_redirects = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    for path, location in (
        ("/api/build-info/", "/api/build-info"),
        ("/api/build-info/?x=1", "/api/build-info?x=1"),
        ("/healthz/", "/healthz"),
        ("/health//", "/health"),
        ("/api//build-info", "/api/build-info"),
    ):
        try:
            no_redirects.open(site + path, timeout=5)
        except urllib.error.HTTPError as exc:
            assert (exc.code, exc.headers["location"]) == (307, location), path
            assert exc.headers["x-content-type-options"] == "nosniff", path
        else:
            raise AssertionError(f"{path} was not redirected")
    assert fetch(site + "/api/probes/")[0] == 200


def test_malformed_requests_still_send_nosniff(site):
    host, port = site.removeprefix("http://").split(":")
    with socket.create_connection((host, int(port)), timeout=5) as conn:
        conn.sendall(b"GET / HTTP/1.1\r\nx-long: " + b"a" * 70000 + b"\r\n\r\n")
        reply = conn.recv(65536).decode("latin-1").lower()
    assert reply.startswith("http/1.0 431"), reply[:40]
    assert "x-content-type-options: nosniff" in reply


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_malformed_absolute_request_target_fails_closed(site, method):
    host, port = site.removeprefix("http://").split(":")
    with socket.create_connection((host, int(port)), timeout=5) as conn:
        conn.sendall(f"{method} http://[/healthz HTTP/1.0\r\n\r\n".encode("ascii"))
        with conn.makefile("rb") as response:
            reply = response.read()
    headers, body = reply.split(b"\r\n\r\n", 1)
    assert headers.startswith(b"HTTP/1.0 400 ")
    assert b"x-content-type-options: nosniff" in headers.lower()
    assert b"cache-control: no-store" in headers.lower()
    assert body == (b"Bad Request" if method == "GET" else b"")
    assert fetch(site + "/healthz")[0] == 200


def test_head_is_get_without_body(site):
    status, headers, body = fetch(site + "/healthz", "HEAD")
    assert (status, body) == (200, b"")
    assert headers["content-type"] == API_HEADERS["content-type"]
    assert int(headers["content-length"]) > len(rt.dumps(rt.runtime_health(SHA + "\n")))


def test_nosniff_on_every_response(site):
    for path in ("/", "/assets/app-abc123.js", "/healthz", "/api/probes", "/nope"):
        assert fetch(site + path)[1]["x-content-type-options"] == "nosniff", path


def test_slow_probes_do_not_block_health(site, monkeypatch):
    monkeypatch.setattr(rt, "probe_estate", lambda *a, **k: time.sleep(1.0) or [])
    from urllib.parse import urlencode
    issued = int(time.time() * 1000)
    query = urlencode({"generation": "a" * 32, "issued_at": issued,
                       "deadline_at": issued + 5000, "source_revision": SHA})
    threading.Thread(target=fetch, args=(site + "/api/probes?" + query,), daemon=True).start()
    time.sleep(0.1)
    started = time.monotonic()
    assert fetch(site + "/healthz")[0] == 200
    assert time.monotonic() - started < 0.3


def test_source_revision_cannot_make_missing_workstation_ready(site, tmp_path):
    (tmp_path / "static" / "index.html").unlink()
    site.server.static_verifier.refresh()
    status, _, body = fetch(site + "/healthz")
    payload = json.loads(body)
    assert status == 503
    assert payload["source_bound"] is True
    assert payload["ready"] is False


def test_source_revision_cannot_make_corrupt_asset_ready(site, tmp_path):
    (tmp_path / "static" / "assets" / "app-abc123.js").write_bytes(b"corrupt asset")
    site.server.static_verifier.refresh()
    status, _, body = fetch(site + "/healthz")
    payload = json.loads(body)
    assert status == 503
    assert payload["source_bound"] is True
    assert payload["ready"] is False


def test_missing_manifest_is_not_ready_and_build_identity_stays_separate(site, tmp_path):
    (tmp_path / "static" / "nexus-static-manifest.json").unlink()
    site.server.static_verifier.refresh()
    status, _, body = fetch(site + "/healthz")
    assert status == 503
    assert json.loads(body)["static_bundle"]["ready"] is False
    status, _, body = fetch(site + "/api/build-info")
    assert status == 200
    assert json.loads(body)["source_revision"] == SHA


def test_health_requests_only_read_cached_bundle_result(site, monkeypatch):
    import static_assets
    monkeypatch.setattr(static_assets, "inspect_static_bundle",
                        lambda *_: pytest.fail("health request rescanned static tree"))
    for _ in range(10):
        assert fetch(site + "/healthz")[0] == 200


def test_expired_bundle_proof_fails_readiness(site):
    verifier = site.server.static_verifier
    verifier._clock = lambda: verifier._checked_at + 91
    status, _, body = fetch(site + "/healthz")
    assert status == 503
    payload = json.loads(body)
    assert payload["ready"] is False
    assert payload["static_bundle"]["reason"] == "STATIC_VERIFICATION_EXPIRED"


UNVERIFIED = (503, "no-store", b"STATIC_BUNDLE_UNVERIFIED")


def _unverified(response):
    status, headers, body = response
    return status, headers.get("cache-control"), body


def test_corrupt_listed_asset_is_not_served_after_refresh(site, tmp_path):
    (tmp_path / "static" / "assets" / "app-abc123.js").write_bytes(b"evil()")
    site.server.static_verifier.refresh()
    assert _unverified(fetch(site + "/assets/app-abc123.js")) == UNVERIFIED
    status, headers, body = fetch(site + "/assets/app-abc123.js", "HEAD")
    assert (status, headers["cache-control"], body) == (503, "no-store", b"")


def test_unlisted_asset_is_not_served(site, tmp_path):
    (tmp_path / "static" / "assets" / "extra.js").write_bytes(b"unlisted()")
    site.server.static_verifier.refresh()
    assert _unverified(fetch(site + "/assets/extra.js")) == UNVERIFIED


def test_unlisted_asset_is_not_served_before_refresh(site, tmp_path):
    (tmp_path / "static" / "assets" / "extra.js").write_bytes(b"unlisted()")
    assert _unverified(fetch(site + "/assets/extra.js")) == UNVERIFIED


def test_tamper_between_verifications_is_not_served(site, tmp_path):
    (tmp_path / "static" / "assets" / "app-abc123.js").write_bytes(b"evil()")
    assert _unverified(fetch(site + "/assets/app-abc123.js")) == UNVERIFIED


def test_symlink_swap_between_verifications_cannot_alias_a_listed_asset(site, tmp_path):
    verifier = site.server.static_verifier
    assert verifier.snapshot()["state"] == "VERIFIED"
    asset = tmp_path / "static" / "assets" / "app-abc123.js"
    asset.unlink()
    asset.symlink_to("chunk-def456.js")
    response = fetch(site + "/assets/app-abc123.js")
    assert verifier.snapshot()["state"] == "VERIFIED"
    _, headers, body = response
    assert body != CHUNK
    assert "immutable" not in headers.get("cache-control", "")
    assert headers["content-type"] == "text/plain; charset=utf-8"
    assert _unverified(response) == UNVERIFIED


def test_symlinked_directory_cannot_alias_a_listed_file(site, tmp_path):
    static = tmp_path / "static"
    (static / "assets").rename(tmp_path / "assets-moved")
    (static / "assets").symlink_to(static, target_is_directory=True)
    for path in ("/assets/favicon.svg", "/assets/index.html"):
        response = fetch(site + path)
        assert "immutable" not in response[1].get("cache-control", ""), path
        assert _unverified(response) == UNVERIFIED, path
    assert site.server.static_verifier.snapshot()["state"] == "VERIFIED"


def test_in_root_dot_segments_are_refused_not_aliased(site):
    # The request name must be a manifest name; ".." aliases are refused, not resolved.
    for path in ("/assets/../index.html", "/assets/..%2findex.html",
                 "/assets/%2e%2e/assets/app-abc123.js"):
        response = fetch(site + path)
        assert "immutable" not in response[1].get("cache-control", ""), path
        assert _unverified(response) == UNVERIFIED, path


def test_hard_link_to_another_listed_asset_is_not_served(site, tmp_path):
    verifier = site.server.static_verifier
    assets = tmp_path / "static" / "assets"
    (assets / "app-abc123.js").unlink()
    os.link(assets / "chunk-def456.js", assets / "app-abc123.js")
    response = fetch(site + "/assets/app-abc123.js")
    assert verifier.snapshot()["state"] == "VERIFIED"
    assert response[2] != CHUNK
    assert _unverified(response) == UNVERIFIED


def test_stale_verification_disables_immutable(site):
    verifier = site.server.static_verifier
    verifier._clock = lambda: verifier._checked_at + 91
    assert _unverified(fetch(site + "/assets/app-abc123.js")) == UNVERIFIED


def test_manifest_file_is_not_served(site):
    assert _unverified(fetch(site + "/nexus-static-manifest.json")) == UNVERIFIED


def test_tampered_index_not_used_as_404_body(site, tmp_path):
    (tmp_path / "static" / "index.html").write_bytes(b"<html>tampered</html>")
    site.server.static_verifier.refresh()
    assert _unverified(fetch(site + "/")) == UNVERIFIED
    status, headers, body = fetch(site + "/some/client/route")
    assert (status, headers["content-type"], body) == (404, "text/html; charset=utf-8", b"Not Found")


def test_tampered_index_without_refresh_not_used_as_404_body(site, tmp_path):
    (tmp_path / "static" / "index.html").write_bytes(b"<html>tampered</html>")
    status, _, body = fetch(site + "/some/client/route")
    assert (status, body) == (404, b"Not Found")


def test_verified_index_is_the_404_body(site):
    status, _, body = fetch(site + "/some/client/route")
    assert (status, body) == (404, INDEX)


def test_unlisted_asset_rejected_without_read(site, tmp_path, monkeypatch):
    import pathlib

    extra = tmp_path / "static" / "assets" / "extra.js"
    extra.write_bytes(b"unlisted")
    original = pathlib.Path.read_bytes
    reads = []

    def record_read(path):
        if path == extra:
            reads.append(path)
        return original(path)

    monkeypatch.setattr(pathlib.Path, "read_bytes", record_read)
    assert _unverified(fetch(site + "/assets/extra.js")) == UNVERIFIED
    assert reads == []


def test_growth_between_verifier_passes_is_bounded(site, tmp_path, monkeypatch):
    import pathlib

    monkeypatch.setattr(app_server, "MAX_FILE_BYTES", 64, raising=False)
    asset = tmp_path / "static" / "assets" / "app-abc123.js"
    index = tmp_path / "static" / "index.html"
    asset.write_bytes(b"x" * 65)
    index.write_bytes(b"x" * 65)
    original = pathlib.Path.read_bytes
    reads = []

    def record_read(path):
        if path in (asset, index):
            reads.append(path)
        return original(path)

    monkeypatch.setattr(pathlib.Path, "read_bytes", record_read)
    assert _unverified(fetch(site + "/assets/app-abc123.js")) == UNVERIFIED
    assert _unverified(fetch(site + "/")) == UNVERIFIED
    status, _, body = fetch(site + "/missing")
    assert (status, body) == (404, b"Not Found")
    assert reads == []
