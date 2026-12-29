import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEngineHarness } from "./engine-test-harness.ts";
import { ENDPOINTS } from "./telemetry.ts";
import { buildInfo } from "./source-identity.ts";

test("manual refresh coalesces with an in-flight observation, replaces expiry, and fails closed", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalDateNow = Date.now;
  const originalPerformanceNow = Object.getOwnPropertyDescriptor(performance, "now");
  const h = await loadEngineHarness();
  const engine = h.newEngine();
  const clock = h.clock;
  const wall = 1760000000000;
  const sha = "a".repeat(40);
  let unblock!: () => void;
  const first = new Promise<void>((resolve) => { unblock = resolve; });
  const paths: string[] = [];
  let unavailable = false;

  try {
    globalThis.setTimeout = clock.setTimeout as unknown as typeof setTimeout;
    globalThis.clearTimeout = clock.clearTimeout as unknown as typeof clearTimeout;
    Date.now = () => wall + clock.now;
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock.now });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      assert.equal(typeof input, "string");
      const path = String(input);
      paths.push(path);
      if (path === "/api/build-info") {
        if (paths.length === 1) await first;
        return Response.json(buildInfo(sha));
      }
      assert.ok(path.startsWith("/api/probes?"));
      if (unavailable) return Response.json([], { status: 503 });
      const query = new URL(path, "https://synthetic.invalid").searchParams;
      const issued = Number(query.get("issued_at"));
      return Response.json({
        schema: "szl.nexus-probe-observation/v1",
        transport: "PYTHON_STRICT_HTTP_V1",
        scope: "TRANSPORT_ONLY_SIGNING_UNVERIFIED",
        source_repository: "szl-holdings/nexus",
        source_revision: sha,
        generation: query.get("generation"),
        issued_at: issued,
        deadline_at: Number(query.get("deadline_at")),
        started_at: issued,
        completed_at: issued,
        probes: ENDPOINTS.map((e) => ({
          id: e.id, label: e.label, status: e.id === "hatun" ? "LIVE" : "UNAVAILABLE",
          detail: "synthetic transport fixture", at: issued,
        })),
      });
    }) as typeof fetch;

    const a = engine.refreshProbeObservation();
    const b = engine.refreshProbeObservation();
    assert.equal(a, b, "one observation promise for concurrent callers");
    assert.equal(paths.length, 1);
    assert.ok(engine.getProbes().every((p) => p.status === "UNAVAILABLE"));
    unblock();
    await a;
    assert.equal(paths.length, 2);
    assert.equal(engine.getProbes().find((p) => p.id === "hatun")?.status, "LIVE");

    // A replacement five seconds later must not be expired by the old timer.
    clock.advance(5000);
    await engine.refreshProbeObservation();
    assert.equal(paths.length, 4);
    assert.notEqual(new URL(paths[1], "https://synthetic.invalid").searchParams.get("generation"),
      new URL(paths[3], "https://synthetic.invalid").searchParams.get("generation"));
    assert.equal(clock.pending, 1, "only the current generation expiry timer remains");
    clock.advance(5001);
    assert.equal(engine.getProbes().find((p) => p.id === "hatun")?.status, "LIVE");
    clock.advance(5000);
    assert.ok(engine.getProbes().every((p) => p.status === "UNAVAILABLE"));
    assert.equal(paths.length, 4, "expiry itself never retries or requests upstream");

    await engine.refreshProbeObservation();
    assert.equal(paths.length, 6);
    assert.equal(engine.getProbes().find((p) => p.id === "hatun")?.status, "LIVE");
    unavailable = true;
    await engine.refreshProbeObservation();
    assert.equal(paths.length, 8);
    assert.ok(engine.getProbes().every((p) => p.status === "UNAVAILABLE"));
    assert.equal(clock.pending, 0);
    assert.ok(paths.every((p) => p.startsWith("/api/")));
  } finally {
    unblock();
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    Date.now = originalDateNow;
    if (originalPerformanceNow) Object.defineProperty(performance, "now", originalPerformanceNow);
    else Reflect.deleteProperty(performance, "now");
  }
});
