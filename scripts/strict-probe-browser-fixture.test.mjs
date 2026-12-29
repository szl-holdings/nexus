import assert from "node:assert/strict";
import test from "node:test";
import { startStrictProbeFixture } from "./strict-probe-browser-fixture.mjs";

test("browser fixture really uses strict Python source-bound loopback admission", async () => {
  const revision = "a".repeat(40);
  const fixture = await startStrictProbeFixture(process.cwd(), revision);
  try {
    const info = await fixture.request("/api/build-info");
    assert.equal(info.status, 200);
    assert.equal(JSON.parse(info.body).source_revision, revision);
    const now = Date.now();
    const params = new URLSearchParams({ generation: "b".repeat(32), issued_at: String(now),
      deadline_at: String(now + 5000), source_revision: revision });
    const path = "/api/probes?" + params;
    const accepted = await fixture.request(path);
    assert.equal(accepted.status, 200);
    const observation = JSON.parse(accepted.body);
    assert.equal(observation.schema, "szl.nexus-probe-observation/v1");
    assert.equal(observation.transport, "PYTHON_STRICT_HTTP_V1");
    assert.equal(observation.scope, "TRANSPORT_ONLY_SIGNING_UNVERIFIED");
    assert.equal(observation.generation, params.get("generation"));
    assert.equal(observation.probes.find(row => row.id === "hatun").status, "LIVE");
    assert.equal((await fixture.request(path)).status, 409);
    assert.equal((await fixture.request(path + "&generation=" + "c".repeat(32))).status, 400);
    const legacy = await fixture.request("/api/probes");
    assert.ok(JSON.parse(legacy.body).every(row => row.status === "UNAVAILABLE"));
    await assert.rejects(fixture.request("https://example.invalid/api/probes"));
  } finally {
    await fixture.close();
  }
});
