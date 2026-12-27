/** Synthetic loopback-only bridge for the rendered browser's same-origin probe routes.
 * It starts the actual Python Nexus handler and a local fixed-response MCP origin.
 * No production data, model, provider token, endpoint, or publisher is used. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const PYTHON_FIXTURE = String.raw`import json, pathlib, signal, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, "space")
import app_server as app, nexus_runtime as rt

class Origin(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *_):
        pass
    def reply(self, value, status=200):
        payload = rt.dumps(value)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        if self.path != "/hatun" or not 0 < n <= 4096:
            return self.reply({}, 400)
        if json.loads(self.rfile.read(n)) != rt.HATUN_INITIALIZE:
            return self.reply({}, 400)
        self.reply({"jsonrpc": "2.0", "id": "nexus-probe", "result": {
            "protocolVersion": "2024-11-05",
            "serverInfo": {"name": "szl-a11oy-mcp", "version": "1.1.0"},
            "capabilities": {"tools": {}},
        }})
    def do_GET(self):
        if self.path not in ("/anatomy", "/nexus-space"):
            return self.reply({}, 404)
        self.reply({"status": "synthetic"})

with tempfile.TemporaryDirectory() as tmp:
    source = pathlib.Path(tmp) / "SOURCE_GITHUB_SHA"
    source.write_text(sys.argv[1])
    origin = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
    origin.daemon_threads = True
    threading.Thread(target=origin.serve_forever, daemon=True).start()
    for endpoint in rt.ENDPOINTS:
        endpoint["url"] = "http://127.0.0.1:" + str(origin.server_port) + "/" + endpoint["id"]
    server = app.NexusHTTPServer(("127.0.0.1", 0), app.NexusHandler)
    server.daemon_threads = True
    server.source_file = source
    server.probe_observations = rt.ProbeObservationGate()
    def stop(*_):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    print(server.server_port, flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        origin.shutdown()
        origin.server_close()
`;

export async function startStrictProbeFixture(root, revision) {
  assert.match(revision, /^[0-9a-f]{40}$/);
  assert.notEqual(revision, "0".repeat(40));
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const child = spawn("python3", ["-B", "-c", PYTHON_FIXTURE, revision],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.resume(); // bounded fixture diagnostics are not provider evidence.
  const exited = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    let timer;
    await Promise.race([exited, new Promise(resolve => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        resolve();
      }, 2000);
    })]);
    clearTimeout(timer);
  }
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      exited.then(() => { throw new Error("strict fixture exited before readiness"); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("strict fixture readiness timeout")), 5000); }),
    ]);
    assert.match(line, /^[0-9]{1,5}$/);
    const port = Number(line);
    assert.ok(port > 0 && port <= 65535);
    const origin = "http://127.0.0.1:" + port;
    const paths = [];
    return {
      paths,
      async request(path) {
        assert.equal(closed, false, "strict fixture already closed");
        const url = new URL(path, origin);
        assert.equal(url.origin, origin, "fixture request must stay on loopback");
        assert.equal(path, url.pathname + url.search, "only relative fixture paths");
        assert.ok(["/api/build-info", "/api/probes"].includes(url.pathname));
        paths.push(path);
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6500) });
        const buffer = await response.arrayBuffer();
        assert.ok(buffer.byteLength <= 65536);
        return { status: response.status, contentType: "application/json",
          body: new TextDecoder("utf-8", { fatal: true }).decode(buffer) };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdout.resume();
  }
}
