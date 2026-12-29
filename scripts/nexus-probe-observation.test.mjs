import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import test from "node:test";
import { ENDPOINTS, ProbeObservationAdmission, probeEstate, probeObservationFresh, readSourceBoundProbes } from "../src/lib/nexus/telemetry.ts";
import { buildInfo } from "../src/lib/nexus/source-identity.ts";

const SHA = "a".repeat(40);
const GEN = "b".repeat(32);
const ISSUED = 1760000000000;
const observation = {
  schema: "szl.nexus-probe-observation/v1", transport: "PYTHON_STRICT_HTTP_V1",
  scope: "TRANSPORT_ONLY_SIGNING_UNVERIFIED", source_repository: "szl-holdings/nexus",
  source_revision: SHA, generation: GEN, issued_at: ISSUED, deadline_at: ISSUED + 5000,
  started_at: ISSUED + 10, completed_at: ISSUED + 20,
  probes: ENDPOINTS.map(e => ({ id: e.id, label: e.label, status: "UNAVAILABLE", detail: "synthetic", at: ISSUED + 10 })),
};
const admit = () => new ProbeObservationAdmission(GEN, SHA, ISSUED, ISSUED + 5000);

test("strict generation/source/clock/client expiry, no duplicate admission", () => {
  const gate = admit();
  const accepted = gate.admit(observation, ISSUED + 30, 123);
  assert.ok(accepted);
  assert.equal(gate.admit(observation, ISSUED + 31, 124), null);
  assert.ok(probeObservationFresh(accepted, ISSUED + 50, 124));
  assert.equal(probeObservationFresh(accepted, accepted.expiresAt, 124), false);
  assert.equal(probeObservationFresh(accepted, ISSUED + 50, accepted.monotonicExpiresAt), false);
  for (const patch of [
    { generation: "c".repeat(32) }, { source_revision: "c".repeat(40) },
    { deadline_at: ISSUED + 5001 }, { completed_at: ISSUED + 5000 },
    { transport: "DIRECT_FETCH" }, { scope: "VERIFIED_SIGNER" },
    { probes: [observation.probes[0], observation.probes[0], observation.probes[2]] },
    { probes: observation.probes.map(p => ({ ...p, at: ISSUED - 5 })) },
    { probes: observation.probes.map(p => ({ ...p, label: "wrong" })) },
  ]) assert.equal(admit().admit({ ...observation, ...patch }, ISSUED + 30, 123), null);
  assert.equal(admit().admit(observation, ISSUED + 5001, 123), null);
});

test("invalid source or failed verdict cannot trigger browser direct fallback/retry", async () => {
  let calls = [];
  const bad = async (path) => {
    calls.push(path);
    return Response.json({ ...buildInfo(SHA), source_bound: false });
  };
  assert.equal(await readSourceBoundProbes(1000, bad), null);
  assert.deepEqual(calls, ["/api/build-info"]);
  calls = [];
  const unavailable = async path => {
    calls.push(path);
    return path === "/api/build-info" ? Response.json(buildInfo(SHA)) : Response.json([], { status: 503 });
  };
  assert.equal(await readSourceBoundProbes(1000, unavailable), null);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].startsWith("/api/probes?generation="));
  calls = [];
  const duplicate = async path => {
    calls.push(path);
    if (path === "/api/build-info") return Response.json(buildInfo(SHA));
    return new Response('{"schema":"incorrect","schema":"szl.nexus-probe-observation/v1"}',
      { headers: { "content-type": "application/json" } });
  };
  assert.equal(await readSourceBoundProbes(1000, duplicate), null);
  assert.equal(calls.length, 2);
});

test("actual Node client consumes strict Python generation route, never direct SSE fallback", { timeout: 20000 }, async () => {
  let malformed = false;
  let posts = 0;
  const sockets = new Set();
  const reply = { jsonrpc: "2.0", id: "nexus-probe", result: {
    protocolVersion: "2024-11-05", serverInfo: { name: "szl-a11oy-mcp", version: "1.1.0" }, capabilities: { tools: {} },
  }};
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", data => {
      if (data.toString().startsWith("POST ")) {
        posts++;
        const payload = Buffer.from("data: " + JSON.stringify(reply) + "\n\n");
        const head = Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n" + payload.length.toString(16) + "\r\n");
        if (malformed) socket.end(Buffer.concat([head, payload, Buffer.from("XX0\r\n\r\n")]));
        else socket.write(Buffer.concat([head, payload, Buffer.from("\r\n")]));
      } else socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const code = `import sys,tempfile,pathlib
sys.path.insert(0,'space')
import app_server as a, nexus_runtime as r
d=tempfile.TemporaryDirectory(); p=pathlib.Path(d.name)/'SOURCE_GITHUB_SHA';p.write_text(sys.argv[2])
for e in r.ENDPOINTS: e['url']='http://127.0.0.1:'+sys.argv[1]+'/'+e['id']
s=a.NexusHTTPServer(('127.0.0.1',0),a.NexusHandler);s.daemon_threads=True;s.source_file=p;s.probe_observations=r.ProbeObservationGate()
print(s.server_port,flush=True)
s.serve_forever()`;
  const child = spawn("python3", ["-B", "-c", code, String(server.address().port), SHA], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const [out] = await once(child.stdout, "data");
    const base = "http://127.0.0.1:" + out.toString().trim();
    let paths = [];
    const fetcher = (path, init) => {
      paths.push(path);
      assert.ok(path.startsWith("/api/"));
      return fetch(base + path, init);
    };
    const good = await readSourceBoundProbes(5000, fetcher);
    assert.ok(good);
    assert.equal(good.probes.find(p => p.id === "hatun").status, "LIVE");
    assert.equal(posts, 1);
    assert.equal(paths.length, 2);
    const replayPath = paths[1];
    assert.equal((await fetch(base + replayPath)).status, 409);
    assert.equal((await fetch(base + replayPath, { method: "HEAD" })).status, 405);
    assert.equal((await fetch(base + "/api/probes")).status, 200);
    assert.equal(posts, 1);
    malformed = true;
    paths = [];
    const bad = await readSourceBoundProbes(5000, fetcher);
    assert.ok(bad);
    assert.equal(bad.probes.find(p => p.id === "hatun").status, "UNAVAILABLE");
    assert.equal(posts, 2);
    assert.equal(paths.length, 2);
    const original = ENDPOINTS.splice(0);
    try {
      ENDPOINTS.push({ id: "hatun", label: "synthetic-direct", url: "http://127.0.0.1:" + server.address().port + "/hatun" });
      const [direct] = await probeEstate(1000);
      assert.equal(direct.status, "UNAVAILABLE");
      assert.equal(direct.detail, "direct MCP transport reported; strict framing unverified");
      assert.equal(posts, 3);
    } finally {
      ENDPOINTS.splice(0, ENDPOINTS.length, ...original);
    }
  } finally {
    child.kill();
    for (const socket of sockets) socket.destroy();
    await new Promise(r => server.close(r));
  }
});
