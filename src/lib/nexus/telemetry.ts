/** Hatun + anatomy probes. Honest LIVE / UNAVAILABLE. Never fabricate green. */
import { DEPLOYMENT_AUTHORITY, HF_REPOSITORY, SOURCE_REPOSITORY, UNAVAILABLE, normalizeSourceRevision } from "./source-identity.ts";

export type ProbeStatus = "LIVE" | "UNAVAILABLE";

export interface Probe {
  id: string;
  label: string;
  status: ProbeStatus;
  detail: string;
  at: number;
}

type ProbeEndpoint = { id: string; label: string } & (
  { url: string; unavailable?: never } | { url?: never; unavailable: string }
);

export const ENDPOINTS: ProbeEndpoint[] = [
  // A11oy's /wires + /hatun-mcp product surfaces declare this MCP transport.
  // This is szl-a11oy-mcp, not the retired standalone Python Hatun deployment.
  { id: "hatun", label: "Hatun product gateway", url: "https://szlholdings-a11oy.hf.space/mcp/" },
  { id: "anatomy", label: "Anatomy", url: "https://szlholdings-anatomy.hf.space/healthz" },
  { id: "nexus-space", label: "NEXUS runtime", url: "https://szlholdings-nexus.hf.space/api/build-info" },
];

export function idleProbes(): Probe[] {
  return ENDPOINTS.map((e) => ({
    id: e.id,
    label: e.label,
    status: "UNAVAILABLE" as const,
    detail: e.unavailable ?? "not probed",
    at: 0,
  }));
}

export function parseProbes(data: unknown): Probe[] | null {
  if (!Array.isArray(data)) return null;
  const out: Probe[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object") return null;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.label !== "string") return null;
    if (r.status !== "LIVE" && r.status !== "UNAVAILABLE") return null;
    if (typeof r.detail !== "string") return null;
    out.push({
      id: r.id,
      label: r.label,
      status: r.status,
      detail: r.detail,
      at: typeof r.at === "number" ? r.at : 0,
    });
  }
  if (out.length !== ENDPOINTS.length) return null;
  if (!ENDPOINTS.every((e) => out.some((p) => p.id === e.id))) return null;
  return out;
}

export async function probeEstate(timeoutMs = 2800): Promise<Probe[]> {
  const rows = await Promise.all(ENDPOINTS.map((e) => probeOne(e, timeoutMs)));
  return rows.map((row) => row.id === "hatun" && row.status === "LIVE"
    ? { ...row, status: "UNAVAILABLE" as const, detail: "direct MCP transport reported; strict framing unverified" }
    : row);
}

const MAX_PROBE_BYTES = 64 * 1024;
const HATUN_INITIALIZE = {
  jsonrpc: "2.0", id: "nexus-probe", method: "initialize",
  params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "nexus-probe", version: "1" } },
};

class ProbeTooLarge extends Error {}
class InvalidMCPResponse extends Error {}

// MCP transport JSON admits decoded object keys exactly once per scope.
// A linear lexical scan handles escaped strings and bounds nesting before
// JSON.parse; malformed syntax never causes repeated token rescanning.
const MCP_MAX_DEPTH = 128;
function parseMCPJson(text: string): unknown {
  const scopes: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const token = text[i];
    if (token === "{" || token === "[") {
      scopes.push(token === "{" ? new Set() : null);
      if (scopes.length > MCP_MAX_DEPTH) throw new InvalidMCPResponse();
    } else if (token === "}" || token === "]") {
      scopes.pop();
    } else if (token === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++; // Skip the escaped character, including \\.
        i++;
      }
      if (i >= text.length) throw new InvalidMCPResponse();
      let next = i + 1;
      while (next < text.length && /[ \t\r\n]/.test(text[next])) next++;
      if (text[next] === ":") {
        const keys = scopes[scopes.length - 1];
        const key = JSON.parse(text.slice(start, i + 1)) as string;
        if (!keys || keys.has(key)) throw new InvalidMCPResponse();
        keys.add(key);
      }
      i = next - 1;
    }
  }
  // JSON.parse remains the authoritative syntax validator.
  return JSON.parse(text);
}

/** Incremental SSE framing. Count bytes only through the decisive event. */
class MCPEventStream {
  private size = 0;
  private line: number[] = [];
  private data: string[] = [];
  private event = "";
  private skipLF = false;
  private firstLine = true;
  private decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  feed(chunk: Uint8Array): string | null {
    for (const byte of chunk) {
      if (++this.size > MAX_PROBE_BYTES) throw new ProbeTooLarge();
      if (this.skipLF) {
        this.skipLF = false;
        if (byte === 10) continue;
      }
      if (byte !== 10 && byte !== 13) {
        this.line.push(byte);
        continue;
      }
      this.skipLF = byte === 13;
      let line = this.decoder.decode(new Uint8Array(this.line));
      this.line = [];
      if (this.firstLine && line.startsWith("\uFEFF")) line = line.slice(1);
      this.firstLine = false;
      if (line === "") {
        const data = this.data;
        const event = this.event;
        this.data = [];
        this.event = "";
        if (event === "error") throw new InvalidMCPResponse();
        if (!data.length || (event && event !== "message")) continue;
        const payload = data.join("\n");
        let message: Record<string, unknown>;
        try { message = parseMCPJson(payload) as Record<string, unknown>; } catch { throw new InvalidMCPResponse(); }
        if (!message || typeof message !== "object" || Array.isArray(message)
          || message.jsonrpc !== "2.0" || "error" in message) throw new InvalidMCPResponse();
        if (message.id === HATUN_INITIALIZE.id) return payload;
        // Notifications and other request/response IDs cannot satisfy this probe.
        if (("id" in message && typeof message.id !== "string" && typeof message.id !== "number")
          || ("result" in message ? !("id" in message) : typeof message.method !== "string")) throw new InvalidMCPResponse();
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") this.data.push(value);
        else if (field === "event") this.event = value;
      }
    }
    return null;
  }
}

async function readProbeBody(res: Response, mcp = false): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const sse = mcp && res.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
    ? new MCPEventStream() : null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (sse) {
        const message = sse.feed(value);
        if (message !== null) {
          void reader.cancel().catch(() => {});
          return message;
        }
        continue;
      }
      size += value.byteLength;
      if (size > MAX_PROBE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new ProbeTooLarge();
      }
      chunks.push(value);
    }
    if (sse) throw new InvalidMCPResponse(); // EOF never dispatches an unfinished event.
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // RFC 8259 §8.1: a network JSON handshake must be valid UTF-8.
  // Do not turn malformed bytes into a qualifying replacement character.
  // The SSE branch above retains its own WHATWG framing/decoding semantics.
  try {
    return new TextDecoder("utf-8", { fatal: mcp }).decode(bytes);
  } catch {
    throw new InvalidMCPResponse();
  }
}

const PROBE_OBSERVATION_SCHEMA = "szl.nexus-probe-observation/v1";
const PROBE_OBSERVATION_TRANSPORT = "PYTHON_STRICT_HTTP_V1";
const PROBE_OBSERVATION_SCOPE = "TRANSPORT_ONLY_SIGNING_UNVERIFIED";
const PROBE_OBSERVATION_TTL_MS = 10000;

export interface SourceBoundProbes {
  probes: Probe[];
  expiresAt: number;
  monotonicExpiresAt: number;
}

export function unavailableProbes(): Probe[] {
  return idleProbes().map((probe) => ({ ...probe, detail: "strict source-bound transport unavailable" }));
}

export class ProbeObservationAdmission {
  private used = false;
  private readonly generation: string;
  private readonly revision: string;
  private readonly issuedAt: number;
  private readonly deadlineAt: number;
  constructor(generation: string, revision: string, issuedAt: number, deadlineAt: number) {
    this.generation = generation;
    this.revision = revision;
    this.issuedAt = issuedAt;
    this.deadlineAt = deadlineAt;
  }
  admit(data: unknown, receivedAt: number, receivedMono: number): SourceBoundProbes | null {
    if (this.used) return null;
    this.used = true; // a response cannot be admitted twice or retried
    if (!/^[0-9a-f]{32}$/.test(this.generation) || normalizeSourceRevision(this.revision) !== this.revision
      || this.revision === UNAVAILABLE || !Number.isSafeInteger(this.issuedAt)
      || !Number.isSafeInteger(this.deadlineAt) || this.deadlineAt <= this.issuedAt || this.deadlineAt - this.issuedAt > 5000
      || !Number.isSafeInteger(receivedAt) || !Number.isFinite(receivedMono)
      || receivedAt < this.issuedAt || receivedAt > this.deadlineAt || receivedAt - this.issuedAt > PROBE_OBSERVATION_TTL_MS
      || !data || typeof data !== "object" || Array.isArray(data)) return null;
    const row = data as Record<string, unknown>;
    const keys = ["schema", "transport", "scope", "source_repository", "source_revision", "generation",
      "issued_at", "deadline_at", "started_at", "completed_at", "probes"];
    if (Object.keys(row).length !== keys.length || !keys.every((k) => Object.prototype.hasOwnProperty.call(row, k))
      || row.schema !== PROBE_OBSERVATION_SCHEMA || row.transport !== PROBE_OBSERVATION_TRANSPORT
      || row.scope !== PROBE_OBSERVATION_SCOPE || row.source_repository !== SOURCE_REPOSITORY
      || row.source_revision !== this.revision || row.generation !== this.generation || row.issued_at !== this.issuedAt
      || row.deadline_at !== this.deadlineAt
      || typeof row.started_at !== "number" || typeof row.completed_at !== "number"
      || !Number.isSafeInteger(row.started_at) || !Number.isSafeInteger(row.completed_at)
      || row.started_at < this.issuedAt - 2000 || row.completed_at < row.started_at
      || row.completed_at - row.started_at > 4000 || row.completed_at > this.deadlineAt - 2000 || row.completed_at > receivedAt + 2000
      || receivedAt - row.completed_at > PROBE_OBSERVATION_TTL_MS) return null;
    const probes = parseProbes(row.probes);
    if (!probes || !Array.isArray(row.probes) || row.probes.some((p) => !p || typeof p !== "object"
      || Object.keys(p).length !== 5 || !["id", "label", "status", "detail", "at"].every((k) => Object.prototype.hasOwnProperty.call(p, k)))
      || probes.some((p) => ENDPOINTS.find((e) => e.id === p.id)?.label !== p.label || !Number.isSafeInteger(p.at)
        || p.at < (row.started_at as number) || p.at > (row.completed_at as number))) return null;
    const ttl = Math.min(PROBE_OBSERVATION_TTL_MS - (receivedAt - this.issuedAt),
      PROBE_OBSERVATION_TTL_MS - Math.max(0, receivedAt - row.completed_at));
    if (ttl <= 0) return null;
    return { probes, expiresAt: receivedAt + ttl, monotonicExpiresAt: receivedMono + ttl };
  }
}

export function probeObservationFresh(observation: SourceBoundProbes, wall = Date.now(), mono = performance.now()): boolean {
  return Number.isFinite(wall) && Number.isFinite(mono)
    && wall < observation.expiresAt && mono < observation.monotonicExpiresAt;
}

/** One source read and one same-origin strict verdict request, never direct fallback. */
export async function readSourceBoundProbes(timeoutMs = 5000, fetcher = fetch): Promise<SourceBoundProbes | null> {
  const ctrl = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const source = await fetcher("/api/build-info", { headers: { accept: "application/json" },
      cache: "no-store", redirect: "error", signal: ctrl.signal });
    if (!source.ok || source.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
    const raw = parseMCPJson(await readProbeBody(source, true));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const identity = raw as Record<string, unknown>;
    const revision = identity.source_revision;
    if (typeof revision !== "string" || normalizeSourceRevision(revision) !== revision || revision === UNAVAILABLE
      || identity.schema !== "szl.nexus-source-binding/v2" || identity.source_repository !== SOURCE_REPOSITORY
      || identity.hf_repository !== HF_REPOSITORY || identity.deployment_authority !== DEPLOYMENT_AUTHORITY
      || identity.source_bound !== true || identity.runtime !== "PYTHON_STDLIB_STATIC_WEB_AUDIO"
      || ctrl.signal.aborted || performance.now() - started >= timeoutMs) return null;
    const generation = crypto.randomUUID().replaceAll("-", "");
    const issued = Date.now();
    const deadlineAt = issued + Math.floor(Math.min(5000, timeoutMs - (performance.now() - started)));
    if (deadlineAt <= issued) return null;
    const admission = new ProbeObservationAdmission(generation, revision, issued, deadlineAt);
    const query = new URLSearchParams({ generation, issued_at: String(issued), deadline_at: String(deadlineAt), source_revision: revision });
    const response = await fetcher("/api/probes?" + query.toString(), { headers: { accept: "application/json" },
      cache: "no-store", redirect: "error", signal: ctrl.signal });
    if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
    const payload = parseMCPJson(await readProbeBody(response, true));
    if (ctrl.signal.aborted || performance.now() - started >= timeoutMs) return null;
    return admission.admit(payload, Date.now(), performance.now());
  } catch {
    return null;
  } finally {
    ctrl.abort();
    clearTimeout(timer);
  }
}

async function probeOne(e: ProbeEndpoint, timeoutMs: number): Promise<Probe> {
  const at = Date.now();
  if (e.unavailable !== undefined) {
    return { id: e.id, label: e.label, status: "UNAVAILABLE", detail: e.unavailable, at };
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const hatun = e.id === "hatun";
    const res = await fetch(e.url, {
      signal: ctrl.signal,
      ...(hatun ? {
        redirect: "error",
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify(HATUN_INITIALIZE),
      } : {}),
    });
    if (!res.ok) {
      ctrl.abort(); // Do not consume an error response body.
      return { id: e.id, label: e.label, status: "UNAVAILABLE", detail: `HTTP ${res.status}`, at };
    }
    // Keep the same deadline active through the body, including chunked responses.
    const body = await readProbeBody(res, hatun);
    const nexus = e.id === "nexus-space";
    const anatomy = e.id === "anatomy";
    const unavailable = nexus ? "runtime source identity unavailable" : anatomy ? "anatomy transport contract unavailable"
      : hatun ? "A11oy MCP handshake unavailable" : `HTTP ${res.status}`;
    let detail = unavailable;
    let live = !nexus && !anatomy && !hatun;
    try {
      const j = (hatun ? parseMCPJson(body) : JSON.parse(body)) as Record<string, unknown>;
      if (nexus) {
        const revision = typeof j.source_revision === "string" ? j.source_revision : "";
        live = j.schema === "szl.nexus-source-binding/v2"
          && j.source_repository === SOURCE_REPOSITORY
          && j.hf_repository === HF_REPOSITORY
          && j.deployment_authority === DEPLOYMENT_AUTHORITY
          && j.source_bound === true
          && revision !== UNAVAILABLE
          && normalizeSourceRevision(revision) === revision
          && j.runtime === "PYTHON_STDLIB_STATIC_WEB_AUDIO"
          && j.energy === UNAVAILABLE
          && j.uniqueness === "Conjecture 1";
        detail = live ? "source-bound Python runtime" : "runtime source identity unavailable";
      } else if (anatomy) {
        // This is transport for a read-only snapshot, never scientific or model qualification.
        live = j.service === "anatomy-space" && j.organ === "anatomy"
          && j.status === "ok" && j.transport_state === "REACHABLE"
          && j.authority_state === "READ_ONLY" && j.evidence_state === "SNAPSHOT"
          && j.verification_state === "STRUCTURAL_ONLY";
        detail = live ? "read-only transport; snapshot evidence" : unavailable;
      } else if (hatun) {
        const result = j.result as Record<string, unknown> | undefined;
        const server = result?.serverInfo as Record<string, unknown> | undefined;
        const capabilities = result?.capabilities as Record<string, unknown> | undefined;
        const tools = capabilities?.tools as Record<string, unknown> | undefined;
        live = j.jsonrpc === "2.0" && j.id === HATUN_INITIALIZE.id && !("error" in j)
          && result?.protocolVersion === "2024-11-05"
          && server?.name === "szl-a11oy-mcp" && server?.version === "1.1.0"
          && !!tools && typeof tools === "object" && !Array.isArray(tools)
          && (!("listChanged" in tools) || typeof tools.listChanged === "boolean");
        detail = live ? "A11oy MCP transport; signing unverified" : unavailable;
      } else if (typeof j.status === "string") detail = j.status;
      else if (typeof j.evidenceState === "string") detail = j.evidenceState;
      else if (typeof j.sdk === "string") detail = String(j.sdk);
    } catch {
      detail = unavailable;
    }
    return { id: e.id, label: e.label, status: live ? "LIVE" : "UNAVAILABLE", detail, at };
  } catch (err) {
    const reason = err instanceof Error ? err.name : "error";
    return {
      id: e.id,
      label: e.label,
      status: "UNAVAILABLE",
      detail: err instanceof ProbeTooLarge ? "response too large"
        : err instanceof InvalidMCPResponse ? "A11oy MCP handshake unavailable"
        : ctrl.signal.aborted || reason === "AbortError" ? "timeout" : "cors or unreachable",
      at,
    };
  } finally {
    clearTimeout(t);
  }
}
