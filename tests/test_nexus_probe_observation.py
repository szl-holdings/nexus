"""Only synthetic local metadata and request-generation contracts."""
import json
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "space"))
import nexus_runtime as rt

REV = "a" * 40
NOW = 1760000000000


def query(generation="a" * 32, issued=NOW, deadline=NOW + 5000, revision=REV):
    return urlencode(dict(generation=generation, issued_at=issued, deadline_at=deadline,
                          source_revision=revision))


class GateTests(unittest.TestCase):
    def setUp(self):
        self.clock = NOW
        self.mono = 10.0
        self.gate = rt.ProbeObservationGate(lambda: self.clock, lambda: self.mono)
        self.calls = 0

    def fixture(self, **kwargs):
        self.calls += 1
        self.assertLessEqual(kwargs["timeout_s"], 2.8)
        return [{"id": e["id"], "label": e["label"], "status": "UNAVAILABLE",
                 "detail": "synthetic observation", "at": self.clock} for e in rt.ENDPOINTS]

    def test_generation_exact_once_and_source_revision(self):
        status, body = self.gate.observe("GET", query(), lambda: REV, self.fixture)
        self.assertEqual(status, 200)
        self.assertEqual(body["source_revision"], REV)
        self.assertEqual(body["generation"], "a" * 32)
        self.assertEqual(body["deadline_at"], NOW + 5000)
        self.assertEqual(body["scope"], "TRANSPORT_ONLY_SIGNING_UNVERIFIED")
        self.assertEqual(self.gate.observe("GET", query(), lambda: REV, self.fixture)[0], 409)
        self.assertEqual(self.calls, 1)

    def test_invalid_stale_duplicate_and_head_never_probe(self):
        for method, raw, wanted in [
            ("HEAD", query(), 405), ("GET", "", 400),
            ("GET", query() + "&generation=" + "b" * 32, 400),
            ("GET", query() + "&%67eneration=" + "b" * 32, 400),
            ("GET", query(generation="bad"), 400),
            ("GET", query(issued=NOW - 6000, deadline=NOW - 1000), 409),
            ("GET", query(issued=NOW + 3000, deadline=NOW + 7000), 409),
            ("GET", query(deadline=NOW + 1000), 409),
            ("GET", query(revision="b" * 40), 409),
            ("GET", query(deadline=NOW + 6000), 400),
        ]:
            with self.subTest(method=method, raw=raw):
                self.assertEqual(self.gate.observe(method, raw, lambda: REV, self.fixture)[0], wanted)
        self.assertEqual(self.calls, 0)

    def test_duplicate_inflight_and_late_result_never_promoted(self):
        entered, release = threading.Event(), threading.Event()
        def blocked(**kwargs):
            entered.set()
            release.wait(2)
            self.mono = 15.0
            self.clock = NOW + 5000
            return self.fixture(**kwargs)
        result = []
        thread = threading.Thread(target=lambda: result.append(self.gate.observe("GET", query(), lambda: REV, blocked)))
        thread.start()
        try:
            self.assertTrue(entered.wait(1))
            self.assertEqual(self.gate.observe("GET", query(), lambda: REV, self.fixture)[0], 409)
        finally:
            release.set()
            thread.join(2)
        self.assertEqual(result[0][0], 503)
        self.assertEqual(self.calls, 1)

    def test_group_slot_capacity_rejects_without_retry(self):
        self.gate._slots = threading.BoundedSemaphore(1)
        entered, release = threading.Event(), threading.Event()
        def blocked(**kwargs):
            entered.set()
            release.wait(2)
            return self.fixture(**kwargs)
        results = []
        worker = threading.Thread(target=lambda: results.append(self.gate.observe("GET", query(), lambda: REV, blocked)))
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            second = query(generation="b"*32)
            self.assertEqual(self.gate.observe("GET", second, lambda: REV, self.fixture)[0], 503)
            self.assertEqual(self.gate.observe("GET", second, lambda: REV, self.fixture)[0], 409)
            self.assertEqual(self.calls, 0)
        finally:
            release.set()
            worker.join(2)
        self.assertEqual(results[0][0], 200)
        self.assertEqual(self.gate.observe("GET", query(generation="c"*32), lambda: REV, self.fixture)[0], 200)

    def test_rebound_source_after_probe_denies_result(self):
        identity = iter([REV, "b" * 40])
        self.assertEqual(self.gate.observe("GET", query(), lambda: next(identity), self.fixture)[0], 503)

    def test_wrong_or_duplicate_endpoint_inventory_denied(self):
        def invalid(**kwargs):
            rows = self.fixture(**kwargs)
            rows[-1] = rows[0]
            return rows
        self.assertEqual(self.gate.observe("GET", query(), lambda: REV, invalid)[0], 503)

if __name__ == "__main__":
    unittest.main()
