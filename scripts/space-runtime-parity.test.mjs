#!/usr/bin/env node
// TS ↔ Python parity for the Python-served Space runtime (space/nexus_runtime.py).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { buildInfo, runtimeHealth } from "../src/lib/nexus/source-identity.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REVISIONS = [
  "",
  SHA,
  " " + SHA.toUpperCase() + " \r\n",
  "0".repeat(40),
  "abc",
  SHA + "0",
  "g".repeat(40),
  // JavaScript trim() strips a byte-order mark; Python str.strip() does not.
  "﻿" + SHA,
  // Python str.strip() strips U+001C; JavaScript trim() does not.
  "\u001c" + SHA,
];

function python(...args) {
  return execFileSync("python3", ["space/nexus_runtime.py", ...args], { encoding: "utf8" });
}

test("build-info JSON is byte-identical in TS and Python", () => {
  for (const rev of REVISIONS) {
    assert.equal(python("build-info", rev), JSON.stringify(buildInfo(rev)), JSON.stringify(rev));
  }
});

test("health JSON is byte-identical in TS and Python", () => {
  for (const rev of REVISIONS) {
    assert.equal(python("health", rev), JSON.stringify(runtimeHealth(rev)), JSON.stringify(rev));
  }
});

test("probe results match TS probeEstate() for every response class", async () => {
  const { createServer } = await import("node:http");
  const { ENDPOINTS, probeEstate } = await import("../src/lib/nexus/telemetry.ts");
  const routes = {
    "/ok": [200, '{"status":"ok"}'],
    "/evidence": [200, '{"evidenceState":"X"}'],
    "/sdk": [200, '{"sdk":"docker"}'],
    "/text": [200, "not json"],
    "/null": [200, "null"],
    "/array": [200, "[1,2]"],
    "/nan": [200, "NaN"],
    "/missing": [404, "nope"],
    "/broken": [500, "{}"],
    "/role-live": [200, '{"role":"hologram-not-instrument","energy":"UNAVAILABLE"}'],
    "/role-empty": [200, "{}"],
    "/body-at-limit": [200, JSON.stringify({ status: "ok", pad: "x".repeat(65536 - 24) })],
    "/body-over-limit": [200, JSON.stringify({ status: "ok", pad: "x".repeat(65537 - 24) })],
  };
  const hatun = {
    jsonrpc: "2.0", id: "nexus-probe", result: {
      protocolVersion: "2024-11-05", serverInfo: { name: "szl-a11oy-mcp", version: "1.1.0" },
      capabilities: { tools: { listChanged: false } },
    },
  };
  const hatunCases = {
    "/hatun-live": [JSON.stringify(hatun), true],
    "/hatun-error": [JSON.stringify({ ...hatun, error: { code: -32600 } }), false],
    "/hatun-unrelated": ['{"status":"ok"}', false],
    "/hatun-text": ["not json", false],
    "/hatun-null": ["null", false],
    "/hatun-array": ["[]", false],
  };
  for (const [name, tools, live] of [
    ["empty-tools", {}, true], ["list-changed-true", { listChanged: true }, true],
    ["null-tools", null, false], ["array-tools", [], false],
    ["null-list-changed", { listChanged: null }, false], ["numeric-list-changed", { listChanged: 0 }, false],
  ]) {
    const body = structuredClone(hatun);
    body.result.capabilities.tools = tools;
    hatunCases[`/hatun-${name}`] = [JSON.stringify(body), live];
  }
  for (const path of [
    ["jsonrpc"], ["id"], ["result"], ["result", "protocolVersion"],
    ["result", "serverInfo"], ["result", "serverInfo", "name"], ["result", "serverInfo", "version"],
    ["result", "capabilities"], ["result", "capabilities", "tools"], ["result", "capabilities", "tools", "listChanged"],
  ]) {
    for (const kind of ["missing", "wrong"]) {
      const body = structuredClone(hatun);
      let cursor = body;
      for (const key of path.slice(0, -1)) cursor = cursor[key];
      if (kind === "missing") delete cursor[path.at(-1)];
      else cursor[path.at(-1)] = "wrong";
      const live = kind === "missing" && path.at(-1) === "listChanged";
      hatunCases[`/hatun-${kind}-${path.join("-")}`] = [JSON.stringify(body), live];
    }
  }
  for (const [path, [body]] of Object.entries(hatunCases)) routes[path] = [200, body];
  const hatunRequests = [];
  const hatunRedirects = [301, 302, 303, 307, 308].map((code) => `/hatun-redirect-${code}`);
  const runtime = buildInfo(SHA);
  const anatomy = {
    service: "anatomy-space", organ: "anatomy", status: "ok",
    transport_state: "REACHABLE", authority_state: "READ_ONLY",
    evidence_state: "SNAPSHOT", verification_state: "STRUCTURAL_ONLY",
  };
  const anatomyCases = {
    "/anatomy-live": [JSON.stringify(anatomy), true],
    "/anatomy-text": ["not json", false],
    "/anatomy-null": ["null", false],
    "/anatomy-array": ["[]", false],
    "/anatomy-unrelated": ['{"status":"ok"}', false],
  };
  for (const key of Object.keys(anatomy)) {
    const missing = { ...anatomy };
    delete missing[key];
    anatomyCases[`/anatomy-missing-${key}`] = [JSON.stringify(missing), false];
    anatomyCases[`/anatomy-wrong-${key}`] = [JSON.stringify({ ...anatomy, [key]: "wrong" }), false];
  }
  for (const [path, [body]] of Object.entries(anatomyCases)) routes[path] = [200, body];
  const nexusCases = {
    "/nexus-live": [JSON.stringify(runtime), true],
    "/nexus-text": ["not json", false],
    "/nexus-null": ["null", false],
    "/nexus-array": ["[]", false],
    "/nexus-nan": ["NaN", false],
    "/nexus-legacy": [routes["/role-live"][1], false],
  };
  for (const [key, value] of Object.entries(runtime)) {
    const missing = { ...runtime };
    delete missing[key];
    // Frontend and execution hints are not source-identity predicates.
    if (["frontend", "audio_execution", "deterministic_python_reference"].includes(key)) continue;
    nexusCases[`/nexus-missing-${key}`] = [JSON.stringify(missing), false];
    nexusCases[`/nexus-wrong-${key}`] = [JSON.stringify({ ...runtime, [key]: typeof value === "boolean" ? "true" : "wrong" }), false];
  }
  for (const revision of ["0".repeat(40), SHA.toUpperCase(), ` ${SHA}`, `${SHA}\n`, `${SHA}0`]) {
    nexusCases[`/nexus-revision-${Object.keys(nexusCases).length}`] = [JSON.stringify({ ...runtime, source_revision: revision }), false];
  }
  for (const [path, [body]] of Object.entries(nexusCases)) routes[path] = [200, body];
  const server = createServer(async (req, res) => {
    if (req.url.startsWith("/hatun-")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      hatunRequests.push({ method: req.method, type: req.headers["content-type"], body: JSON.parse(Buffer.concat(chunks).toString()) });
    }
    if (hatunRedirects.includes(req.url)) {
      res.writeHead(Number(req.url.split("-").at(-1)), { location: "/hatun-live", "content-length": 0 }).end();
      return;
    }
    if (req.url === "/slow") {
      setTimeout(() => res.end('{"status":"late"}'), 900);
      return;
    }
    if (req.url === "/slow-body") {
      const body = '{"status":"late body"}';
      res.writeHead(200, { "content-length": Buffer.byteLength(body) });
      res.flushHeaders();
      setTimeout(() => res.end(body), 600);
      return;
    }
    if (req.url === "/trickle-body") {
      res.writeHead(200);
      res.write('{"status":"');
      const interval = setInterval(() => res.write("x"), 100);
      res.on("close", () => clearInterval(interval));
      return;
    }
    if (req.url === "/chunked-over-limit") {
      res.writeHead(200);
      res.write(" ".repeat(65536));
      res.end("{}");
      return;
    }
    if (req.url === "/truncated-body") {
      const body = JSON.stringify(runtime);
      res.writeHead(200, { "content-length": Buffer.byteLength(body) + 10, connection: "close" });
      res.end(body);
      return;
    }
    if (req.url === "/trickle") {
      // Each gap is shorter than the timeout; the whole head arrives after it.
      const body = '{"status":"ok"}';
      const parts = ["HTTP/1.1 200 OK\r\n", "x-a: 1\r\n", "x-b: 1\r\n", "x-c: 1\r\n"];
      parts.push(`content-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
      const tick = () => {
        if (req.socket.destroyed) return;
        req.socket.write(parts.shift());
        if (parts.length) setTimeout(tick, 150);
        else req.socket.end();
      };
      setTimeout(tick, 150);
      return;
    }
    const hop = req.url.match(/^\/hop\/(\d+)$/);
    if (hop) {
      const left = Number(hop[1]);
      if (left) res.writeHead(302, { location: `/hop/${left - 1}`, "content-length": 0 }).end();
      else res.end('{"status":"ok"}');
      return;
    }
    const [status, body] = routes[req.url];
    res.writeHead(status, { "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cases = [...Object.keys(routes), ...hatunRedirects, "/slow", "/slow-body", "/trickle", "/trickle-body", "/chunked-over-limit", "/truncated-body", "/hop/12", "/hop/21"].map((path) => ({
    id: path.startsWith("/hatun-") ? "hatun" : path.startsWith("/anatomy-") ? "anatomy" : path.startsWith("/role") || path.startsWith("/nexus-") || path === "/array" || path === "/truncated-body" ? "nexus-space" : `e${path.slice(1)}`,
    label: path,
    url: base + path,
  }));
  const original = ENDPOINTS.splice(0, ENDPOINTS.length, ...cases);
  try {
    const { execFile } = await import("node:child_process");
    const delayed = new Set(["/slow", "/slow-body", "/trickle", "/trickle-body"]);
    const tsRows = [];
    const pyRows = [];
    // Semantic fixtures must fit the strict Python transport's 16 nonqueued
    // worker slots. Batches of eight leave headroom while preserving every
    // case and the original deadlines. Capacity denial has separate tests.
    const ordinary = cases.filter((entry) => !delayed.has(entry.label));
    const groups = [];
    for (let offset = 0; offset < ordinary.length; offset += 8)
      groups.push([ordinary.slice(offset, offset + 8), 4000]);
    groups.push([cases.filter((entry) => delayed.has(entry.label)), 400]);
    for (const [group, timeoutMs] of groups) {
      ENDPOINTS.splice(0, ENDPOINTS.length, ...group);
      tsRows.push(...await probeEstate(timeoutMs));
      const out = await new Promise((resolve, reject) =>
        execFile("python3", ["space/nexus_runtime.py", "probes", JSON.stringify(group), String(timeoutMs / 1000)], (err, out) =>
          err ? reject(err) : resolve(out),
        ),
      );
      pyRows.push(...JSON.parse(out));
    }
    assert.equal(tsRows.length, cases.length);
    assert.equal(pyRows.length, cases.length);
    assert.equal(new Set(tsRows.map((row) => row.label)).size, cases.length);
    assert.equal(new Set(pyRows.map((row) => row.label)).size, cases.length);
    for (let index = 0; index < tsRows.length; index++) {
      const expected = pyRows[index].id === "hatun" && pyRows[index].status === "LIVE"
        ? { ...pyRows[index], status: "UNAVAILABLE", detail: "direct MCP transport reported; strict framing unverified" }
        : pyRows[index];
      assert.deepEqual({ ...expected, at: 0 }, { ...tsRows[index], at: 0 }, tsRows[index].label);
    }
    for (const rows of [tsRows, pyRows]) {
      assert.equal(rows.find((row) => row.label === "/hop/12")?.status, "LIVE");
      assert.equal(rows.find((row) => row.label === "/hop/21")?.detail, "cors or unreachable");
      for (const path of ["/slow-body", "/trickle-body", "/trickle"]) {
        const row = rows.find((entry) => entry.label === path);
        assert.equal(row.status, "UNAVAILABLE", path);
        assert.equal(row.detail, "timeout", path);
      }
      for (const path of ["/body-over-limit", "/chunked-over-limit"]) {
        const row = rows.find((entry) => entry.label === path);
        assert.equal(row.status, "UNAVAILABLE", path);
        assert.equal(row.detail, "response too large", path);
      }
      assert.equal(rows.find((entry) => entry.label === "/body-at-limit").status, "LIVE");
      assert.equal(rows.find((entry) => entry.label === "/truncated-body").status, "UNAVAILABLE");
      assert.equal(rows.find((entry) => entry.label === "/truncated-body").detail, "cors or unreachable");
    }
    for (const rows of [tsRows, pyRows]) {
      for (const path of hatunRedirects) {
        const row = rows.find((entry) => entry.label === path);
        assert.equal(row.status, "UNAVAILABLE", path);
        assert.equal(row.detail, "cors or unreachable", path);
      }
    }
    assert.equal(hatunRequests.length, (Object.keys(hatunCases).length + hatunRedirects.length) * 2);
    for (const request of hatunRequests) {
      assert.equal(request.method, "POST");
      assert.equal(request.type, "application/json");
      assert.deepEqual(request.body, {
        jsonrpc: "2.0", id: "nexus-probe", method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "nexus-probe", version: "1" } },
      });
    }
    for (const [path, [, live]] of Object.entries(hatunCases)) {
      for (const rows of [tsRows, pyRows]) {
        const row = rows.find((entry) => entry.label === path);
        assert.equal(row.status, live && rows === pyRows ? "LIVE" : "UNAVAILABLE", path);
        assert.equal(row.detail, live ? (rows === pyRows ? "A11oy MCP transport; signing unverified"
          : "direct MCP transport reported; strict framing unverified") : "A11oy MCP handshake unavailable", path);
      }
    }
    for (const [path, [, live]] of Object.entries(anatomyCases)) {
      const expected = live ? "LIVE" : "UNAVAILABLE";
      const detail = live ? "read-only transport; snapshot evidence" : "anatomy transport contract unavailable";
      for (const rows of [tsRows, pyRows]) {
        const row = rows.find((entry) => entry.label === path);
        assert.equal(row?.status, expected, path);
        assert.equal(row?.detail, detail, path);
      }
    }
    for (const [path, [, live]] of Object.entries(nexusCases)) {
      const expected = live ? "LIVE" : "UNAVAILABLE";
      assert.equal(tsRows.find((row) => row.label === path)?.status, expected, path);
      assert.equal(pyRows.find((row) => row.label === path)?.status, expected, path);
    }
  } finally {
    ENDPOINTS.splice(0, ENDPOINTS.length, ...original);
    server.close();
  }
});

test("Anatomy probes use the retained creator-profile transport contract in both runtimes", async () => {
  const { ENDPOINTS } = await import("../src/lib/nexus/telemetry.ts");
  const py = JSON.parse(execFileSync("python3", ["-c", "import sys,json; sys.path.insert(0,'space'); from nexus_runtime import ENDPOINTS; print(json.dumps(ENDPOINTS))"], { encoding: "utf8" }));
  assert.deepEqual(py, ENDPOINTS);
  for (const endpoints of [ENDPOINTS, py]) {
    assert.equal(endpoints.find((row) => row.id === "hatun").url, "https://szlholdings-a11oy.hf.space/mcp/");
    assert.equal(endpoints.find((row) => row.id === "anatomy").url, "https://szlholdings-anatomy.hf.space/healthz");
  }
});

test("MCP SSE initialization is incremental and bounded; direct Fetch is unverified", async () => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { ENDPOINTS, probeEstate } = await import("../src/lib/nexus/telemetry.ts");
  const reply = {
    jsonrpc: "2.0", id: "nexus-probe", result: {
      protocolVersion: "2024-11-05", serverInfo: { name: "szl-a11oy-mcp", version: "1.1.0" },
      capabilities: { tools: {} },
    },
  };
  const event = (value) => `data: ${JSON.stringify(value)}\n\n`;
  const good = event(reply);
  const multiline = "\uFEFF: λ🫀 keepalive\r\nid: ignored\r\nevent: message\r\n"
    + JSON.stringify(reply, null, 2).split("\n").map((line) => `data: ${line}\r\n`).join("") + "\r\n";
  const atLimit = ":" + "x".repeat(65536 - Buffer.byteLength(good) - 3) + "\n\n" + good;
  assert.equal(Buffer.byteLength(atLimit), 65536);
  const fixtures = {
    "/open": { body: good, hold: true, detail: "live" },
    "/crlf-multiline": { body: multiline, hold: true, split: true, detail: "live" },
    "/bare-cr": { body: good.replaceAll("\n", "\r"), hold: true, detail: "live" },
    "/wrong-id-then-match": { body: event({ ...reply, id: "unrelated" })
      + event({ jsonrpc: "2.0", method: "notifications/progress", params: {} }) + good, hold: true, detail: "live" },
    "/wrong-id-only": { body: event({ ...reply, id: "unrelated" }), detail: "invalid" },
    "/malformed": { body: "data: not JSON\n\n" + good, hold: true, detail: "invalid" },
    "/error": { body: event({ jsonrpc: "2.0", id: "nexus-probe", error: { code: -32600 } }) + good, hold: true, detail: "invalid" },
    "/named-error": { body: "event: error\n" + good, hold: true, detail: "invalid" },
    "/other-event-only": { body: "event: unrelated\n" + good, detail: "invalid" },
    "/array": { body: event([reply]) + good, detail: "invalid" },
    "/unfinished": { body: good.slice(0, -1), detail: "invalid" },
    "/at-limit": { body: atLimit, hold: true, detail: "live" },
    "/over-limit": { body: ":" + "x".repeat(65536) + "\n\n" + good, detail: "response too large" },
    // Bytes after a complete matching event do not make network chunk sizes observable.
    "/match-before-large-tail": { body: good + "x".repeat(70000), hold: true, detail: "live" },
    "/timeout": { body: ": still waiting\n\n", hold: true, repeat: true, detail: "timeout" },
    "/wrong-id-timeout": { body: event({ ...reply, id: "unrelated" }), hold: true, repeat: true, detail: "timeout" },
  };
  const closed = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.method, "POST");
    assert.equal(req.headers.accept, "application/json, text/event-stream");
    assert.equal(JSON.parse(Buffer.concat(chunks)).id, "nexus-probe");
    const fixture = fixtures[req.url];
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.flushHeaders();
    const timers = [];
    res.on("close", () => {
      for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
      closed.set(req.url, (closed.get(req.url) || 0) + 1);
    });
    if (fixture.split) {
      // Split both a UTF-8 code point and CRLF across separate writes.
      const bytes = Buffer.from(fixture.body);
      res.write(bytes.subarray(0, 6));
      timers.push(setTimeout(() => res.write(bytes.subarray(6, bytes.indexOf(13) + 1)), 15));
      timers.push(setTimeout(() => res.write(bytes.subarray(bytes.indexOf(13) + 1)), 30));
    } else res.write(fixture.body);
    if (fixture.repeat) timers.push(setInterval(() => res.write(": ping\n\n"), 25));
    if (!fixture.hold) res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const original = ENDPOINTS.splice(0);
  try {
    for (const [path, fixture] of Object.entries(fixtures)) {
      const endpoints = [{ id: "hatun", label: path, url: `http://127.0.0.1:${server.address().port}${path}` }];
      const timeoutMs = fixture.detail === "timeout" ? 250 : 2000;
      ENDPOINTS.splice(0, ENDPOINTS.length, ...endpoints);
      const start = Date.now();
      const [ts] = await probeEstate(timeoutMs);
      const raw = await new Promise((resolve, reject) => execFile("python3", [
        "space/nexus_runtime.py", "probes", JSON.stringify(endpoints), String(timeoutMs / 1000),
      ], (err, out) => err ? reject(err) : resolve(out)));
      const [py] = JSON.parse(raw);
      const qualified = fixture.detail === "live";
      assert.equal(py.status, qualified ? "LIVE" : "UNAVAILABLE", path);
      assert.equal(py.detail, qualified ? "A11oy MCP transport; signing unverified"
        : fixture.detail === "invalid" ? "A11oy MCP handshake unavailable" : fixture.detail, path);
      const expected = qualified ? { ...py, status: "UNAVAILABLE", detail: "direct MCP transport reported; strict framing unverified" } : py;
      assert.deepEqual({ ...expected, at: 0 }, { ...ts, at: 0 }, path);
      if (fixture.detail === "live") assert.ok(Date.now() - start < 1800, `${path} must finish while SSE stays open`);
    }
    // Subsequent requests give the server event loop time to observe early cancellation.
    assert.equal(closed.get("/open"), 2);
    assert.equal(closed.get("/crlf-multiline"), 2);
    assert.equal(closed.get("/malformed"), 2);
  } finally {
    ENDPOINTS.splice(0, ENDPOINTS.length, ...original);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("MCP bare JSON uses strict interoperable UTF-8 in both runtimes", async () => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { ENDPOINTS, probeEstate } = await import("../src/lib/nexus/telemetry.ts");
  const reply = JSON.stringify({ jsonrpc: "2.0", id: "nexus-probe", result: {
    protocolVersion: "2024-11-05", serverInfo: { name: "szl-a11oy-mcp", version: "1.1.0" },
    capabilities: { tools: {} }, note: "λ🫀",
  } });
  const utf8 = Buffer.from(reply);
  const invalid = Buffer.from(utf8);
  invalid[invalid.indexOf(Buffer.from("λ"))] = 0xff;
  const utf32 = Buffer.alloc(Array.from(reply).length * 4);
  Array.from(reply).forEach((ch, i) => utf32.writeUInt32LE(ch.codePointAt(0), i * 4));
  const fixtures = {
    "/utf8": [utf8, true],
    "/utf8-bom": [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8]), true],
    "/invalid-utf8": [invalid, false],
    "/utf16le": [Buffer.from(reply, "utf16le"), false],
    "/utf16le-bom": [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(reply, "utf16le")]), false],
    "/utf32le": [utf32, false],
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.method, "POST");
    assert.equal(JSON.parse(Buffer.concat(chunks)).id, "nexus-probe");
    const [body] = fixtures[req.url];
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const original = ENDPOINTS.splice(0);
  try {
    for (const [path, [, live]] of Object.entries(fixtures)) {
      const endpoints = [{ id: "hatun", label: path, url: `http://127.0.0.1:${server.address().port}${path}` }];
      ENDPOINTS.splice(0, ENDPOINTS.length, ...endpoints);
      const [ts] = await probeEstate(2000);
      const raw = await new Promise((resolve, reject) => execFile("python3", [
        "space/nexus_runtime.py", "probes", JSON.stringify(endpoints), "2",
      ], (err, out) => err ? reject(err) : resolve(out)));
      const [py] = JSON.parse(raw);
      const expect = live ? "LIVE" : "UNAVAILABLE";
      const detail = live ? "A11oy MCP transport; signing unverified" : "A11oy MCP handshake unavailable";
      for (const [lang, row] of [["TypeScript", ts], ["Python", py]]) {
        assert.equal(row.status, lang === "TypeScript" && live ? "UNAVAILABLE" : expect, path + " " + lang);
        assert.equal(row.detail, lang === "TypeScript" && live ? "direct MCP transport reported; strict framing unverified" : detail, path + " " + lang);
      }
    }
  } finally {
    ENDPOINTS.splice(0, ENDPOINTS.length, ...original);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("MCP strict decoded object keys and bounded nesting in both runtimes (no network)", async () => {
  const { ENDPOINTS, probeEstate } = await import("../src/lib/nexus/telemetry.ts");
  const reply = JSON.stringify({jsonrpc:"2.0",id:"nexus-probe",result:{protocolVersion:"2024-11-05",serverInfo:{name:"szl-a11oy-mcp",version:"1.1.0"},capabilities:{tools:{}}}});
  const append = (extra) => reply.slice(0,-1) + "," + extra + "}";
  const fixtures = [
    ["valid",reply,true],
    ["escaped-valid",reply.replace('"id":','"\\u0069d":'),true],
    ["whitespace",JSON.stringify(JSON.parse(reply),null,2),true],
    ["scope-distinct",append('"a":{"same":1},"b":{"same":2}'),true],
    ["duplicate-id",reply.replace('"id":"nexus-probe"','"id":"wrong","id":"nexus-probe"'),false],
    ["duplicate-escaped-id",reply.replace('"id":"nexus-probe"','"\\u0069d":"wrong","id":"nexus-probe"'),false],
    ["duplicate-version",reply.replace('"version":"1.1.0"','"version":"wrong","version":"1.1.0"'),false],
    ["duplicate-nested-escaped",reply.replace('"version":"1.1.0"','"version":"wrong","versi\\u006fn":"1.1.0"'),false],
    ["duplicate-nested-array",append('"note":[{"x":1,"x":2}]'),false],
    ["duplicate-nonbmp",append('"note":{"😀":1,"\\ud83d\\ude00":2}'),false],
    ["depth-limit",append('"note":'+"[".repeat(127)+"0"+"]".repeat(127)),true],
    ["depth-over",append('"note":'+"[".repeat(128)+"0"+"]".repeat(128)),false],
  ];
  const endpoint={id:"hatun",label:"synthetic",url:"https://example.invalid/mcp/"};
  const original=ENDPOINTS.splice(0,ENDPOINTS.length,endpoint), oldFetch=globalThis.fetch;
  const pyCode=`
import sys, json, base64
sys.path.insert(0,'space')
import nexus_runtime as n
from unittest.mock import patch
body=base64.b64decode(sys.argv[1]); mime=sys.argv[2]
class Resp:
    status=200
    length=None
    headers={"Content-Type":mime}
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def read1(self,lim):
        global body
        b=body[:lim]; body=body[lim:]; return b
class Fake:
    def open(self,req,timeout):
        if req.full_url!="https://example.invalid/mcp/":raise AssertionError("unexpected endpoint")
        return Resp()
with patch.object(n,"_OPENER",Fake()):
    print(json.dumps(n._probe_one({"id":"hatun","label":"synthetic","url":"https://example.invalid/mcp/"},2,lambda:0)))
`;
  const failures=[];
  try{
    for(const [name,raw,expected] of fixtures) for(const sse of [false,true]){
      const wire=sse?raw.split("\n").map(line=>"data: "+line+"\n").join("")+"\n":raw;
      const mime=sse?"text/event-stream":"application/json";
      let cancelled=false;
      globalThis.fetch=async(url,opt)=>{
        assert.equal(url,endpoint.url);assert.equal(opt.method,"POST");
        const body=new ReadableStream({start(c){c.enqueue(Buffer.from(wire));if(!sse)c.close();},cancel(){cancelled=true;}});
        return new Response(body,{headers:{"Content-Type":mime}});
      };
      const [ts]=await probeEstate(2000);
      const args=["-B","-c",pyCode,Buffer.from(wire).toString("base64"),mime];
      const py=JSON.parse(execFileSync("python3",args,{encoding:"utf8"}));
      const po=JSON.parse(execFileSync("python3",["-O",...args],{encoding:"utf8"}));
      const status=expected?"LIVE":"UNAVAILABLE",detail=expected?"A11oy MCP transport; signing unverified":"A11oy MCP handshake unavailable";
      for(const [lang,r] of [["TS",ts],["Python",py],["Python -O",po]]) {
        const wantedStatus=lang==="TS"&&expected?"UNAVAILABLE":status;
        const wantedDetail=lang==="TS"&&expected?"direct MCP transport reported; strict framing unverified":detail;
        if(r.status!==wantedStatus||r.detail!==wantedDetail)failures.push(name+" "+(sse?"SSE":"bare")+" "+lang+" got "+r.status+"/"+r.detail);
      }
      if(sse&&!cancelled)failures.push(name+" SSE not cancelled");
    }
  }finally{globalThis.fetch=oldFetch;ENDPOINTS.splice(0,ENDPOINTS.length,...original);}
  assert.deepEqual(failures,[]);
});
