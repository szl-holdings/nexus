"""Synthetic local transport, no real endpoint or model."""
from pathlib import Path
import importlib.util
import socket
import ssl
import threading
import time
import unittest
from unittest.mock import Mock, patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

spec = importlib.util.spec_from_file_location("nexus_runtime", Path(__file__).resolve().parents[1] / "space/nexus_runtime.py")
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class TransportDeadline(unittest.TestCase):
    def setUp(self):
        self.seen = threading.Event()
        self.release = threading.Event()
        self.client_disconnected = threading.Event()
        owner = self
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                owner.seen.set()
                self.rfile.read(int(self.headers["Content-Length"]))
                if self.path == "/slow":
                    owner.release.wait(2)
                body = b'{}'
                try:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    # The deadline fixture deliberately permits the requester
                    # to close the socket before this synthetic response.
                    owner.client_disconnected.set()
            def log_message(self, *args):
                pass
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.cleanup_server)

    def cleanup_server(self):
        self.release.set()
        self.server.shutdown()
        self.thread.join(2)
        self.server.server_close()

    def request(self, path="/"):
        return runtime.urllib.request.Request(
            f"http://127.0.0.1:{self.server.server_port}{path}", data=b'{}', method="POST")

    def test_positive_post(self):
        self.assertEqual(runtime._read_response(self.request(), 1, mcp=True), (200, b'{}'))
        self.assertTrue(self.seen.is_set())

    def test_delayed_dns_retains_slot_and_never_sends_late_post(self):
        entered, unblock = threading.Event(), threading.Event()
        real = socket.getaddrinfo
        def delayed(*args, **kwargs):
            entered.set()
            unblock.wait(2)
            return real(*args, **kwargs)
        slots = threading.BoundedSemaphore(1)
        with patch.object(runtime, "_TRANSPORT_SLOTS", slots), patch.object(socket, "getaddrinfo", side_effect=delayed) as resolver:
            try:
                with self.assertRaises(TimeoutError):
                    runtime._read_response(self.request(), .05, mcp=True)
                self.assertTrue(entered.is_set())
                self.assertFalse(slots.acquire(blocking=False))
                with self.assertRaises(TimeoutError):
                    runtime._read_response(self.request(), .5, mcp=True)
                self.assertEqual(resolver.call_count, 1)
                self.assertFalse(self.seen.is_set())
            finally:
                unblock.set()
            deadline = time.monotonic() + 2
            while not slots.acquire(blocking=False):
                if time.monotonic() >= deadline:
                    self.fail("transport slot never released")
                time.sleep(.01)
            slots.release()
            self.assertFalse(self.seen.is_set(), "late POST after caller timeout")
        self.assertEqual(runtime._read_response(self.request(), 1, mcp=True), (200, b'{}'))

    def test_strict_raw_framing_positive_and_negative(self):
        import socketserver
        cases = [
            (b"Content-Length: 2\r\n", b"{}", True),
            (b"Transfer-Encoding: chunked\r\n", b"1\r\n{\r\n1\r\n}\r\n0\r\n\r\n", True),
            (b"Transfer-Encoding: chunked\r\n", b"2\r\n{}XX0\r\n\r\n", False),
            (b"Transfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\n", False),
            (b"Transfer-Encoding: chunked\r\n", b"2;ext=x\r\n{}\r\n0\r\n\r\n", False),
            (b"Transfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\nX: partial", False),
            (b"Transfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\nX: trailer\r\n\r\n", False),
            (b"Transfer-Encoding: chunked\r\n", b"0x2\r\n{}\r\n0\r\n\r\n", False),
            (b"Content-Length: 2\r\nContent-Length: 2\r\n", b"{}", False),
            (b"Content-Length: 2\r\nTransfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\n\r\n", False),
            (b"Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\n\r\n", False),
            (b"", b"{}", False),
        ]
        for headers, body, valid in cases:
            class Handler(socketserver.BaseRequestHandler):
                def handle(self):
                    self.request.recv(4096)
                    wire = b"HTTP/1.1 200 OK\r\nConnection: close\r\n" + headers + b"\r\n" + body
                    # Fragment headers, chunks and delimiters over two writes.
                    self.request.sendall(wire[:13])
                    self.request.sendall(wire[13:])
            with self.subTest(headers=headers, body=body), socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
                thread = threading.Thread(target=server.handle_request, daemon=True)
                thread.start()
                req = runtime.urllib.request.Request(f"http://127.0.0.1:{server.server_address[1]}/", data=b"{}", method="POST")
                try:
                    if valid:
                        self.assertEqual(runtime._read_response(req, 1, mcp=True), (200, b"{}"))
                    else:
                        with self.assertRaises((ConnectionError, runtime._ProbeTooLarge)):
                            runtime._read_response(req, 1, mcp=True)
                finally:
                    thread.join(2)

    def test_sse_event_requires_validated_chunk_delimiter(self):
        import socketserver
        event = b'data: {"jsonrpc":"2.0","id":"nexus-probe","result":{}}\n\n'
        for delimiter in (b"\r\n", b"XX"):
            class Handler(socketserver.BaseRequestHandler):
                def handle(self):
                    self.request.recv(4096)
                    self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n" + f"{len(event):x}\r\n".encode() + event + delimiter)
            with self.subTest(delimiter=delimiter), socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
                thread = threading.Thread(target=server.handle_request, daemon=True); thread.start()
                req = runtime.urllib.request.Request(f"http://127.0.0.1:{server.server_address[1]}/", data=b"{}", method="POST")
                try:
                    if delimiter == b"\r\n":
                        status, payload = runtime._read_response(req, 1, mcp=True)
                        self.assertEqual(status, 200)
                        self.assertIn(b'"id":"nexus-probe"', payload)
                    else:
                        with self.assertRaises(ConnectionError):
                            runtime._read_response(req, 1, mcp=True)
                finally:
                    thread.join(2)

    def test_already_sent_post_late_response_not_accepted(self):
        slots = threading.BoundedSemaphore(1)
        with patch.object(runtime, "_TRANSPORT_SLOTS", slots):
            with self.assertRaises(TimeoutError):
                runtime._read_response(self.request("/slow"), .1, mcp=True)
            self.assertTrue(self.seen.is_set(), "request was sent before timeout")
            self.release.set()
            deadline = time.monotonic() + 2
            while not slots.acquire(blocking=False):
                if time.monotonic() >= deadline:
                    self.fail("transport slot never released")
                time.sleep(.01)
            slots.release()

class TLSConnectPolicy(unittest.TestCase):
    def connect_fixture(self, minimum, handshake_error=None):
        raw = Mock()
        wrapped = Mock()
        context = Mock()
        context.minimum_version = minimum
        context.check_hostname = True
        context.verify_mode = ssl.CERT_REQUIRED
        context.wrap_socket.return_value = wrapped
        wrapped.do_handshake.side_effect = handshake_error
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 443))]
        with patch.object(runtime, "_remaining_transport_time", return_value=1.0), \
                patch.object(runtime.socket, "getaddrinfo", return_value=addresses), \
                patch.object(runtime.socket, "socket", return_value=raw), \
                patch.object(runtime.ssl, "create_default_context", return_value=context) as defaults:
            if handshake_error is None:
                self.assertIs(runtime._connect("synthetic.invalid", 443, True), wrapped)
            else:
                with self.assertRaises(ssl.SSLError):
                    runtime._connect("synthetic.invalid", 443, True)
        defaults.assert_called_once_with()
        context.wrap_socket.assert_called_once_with(
            raw, server_hostname="synthetic.invalid", do_handshake_on_connect=False)
        wrapped.do_handshake.assert_called_once_with()
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        wrapped.sendall.assert_not_called()
        return context, wrapped

    def test_tls_floor_preserves_stricter_context_and_verification(self):
        for initial, expected in [
            (ssl.TLSVersion.MINIMUM_SUPPORTED, ssl.TLSVersion.TLSv1_2),
            (ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_2),
            (ssl.TLSVersion.TLSv1_3, ssl.TLSVersion.TLSv1_3),
        ]:
            with self.subTest(initial=initial):
                context, wrapped = self.connect_fixture(initial)
                self.assertEqual(context.minimum_version, expected)
                wrapped.close.assert_not_called()

    def test_tls_handshake_failure_closes_connection_without_application_send(self):
        context, wrapped = self.connect_fixture(
            ssl.TLSVersion.MINIMUM_SUPPORTED, ssl.SSLError("synthetic handshake failure"))
        self.assertEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
        wrapped.close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
