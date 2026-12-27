# Hatun product transport probe

NEXUS observes the A11oy-hosted Hatun product gateway at
`https://szlholdings-a11oy.hf.space/mcp/`. A11oy's `/wires` and `/hatun-mcp`
product pages declare this MCP interface. The backend origin is the canonical
runtime declared by A11oy's `hf-sync.yml`; this is not a replacement deployment
of the retired standalone `SZLHOLDINGS/hatun-mcp` Space.

The probe sends only JSON-RPC `initialize`, with no credentials, tool execution,
or receipt signing. It requires a matching request ID, JSON-RPC 2.0, protocol
`2024-11-05`, server `szl-a11oy-mcp` version `1.1.0`, and the declared tools
capability as an object. Its optional `listChanged` field may be absent or a
boolean; arrays, null and other malformed capability declarations are rejected.
Error replies, unrelated JSON, malformed responses, timeouts and oversized
bodies remain unavailable.

Both runtimes accept bare JSON and `text/event-stream`. Bare MCP JSON must
be valid UTF-8, with one optional UTF-8 BOM. Invalid UTF-8 and UTF-16 or
UTF-32 network bodies cannot qualify the handshake ([RFC 8259 §8.1](https://www.rfc-editor.org/rfc/rfc8259.html#section-8.1)).
SSE retains its [WHATWG event-stream decoding and framing](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream).
SSE message events are
read incrementally: comments and valid unrelated JSON-RPC IDs/notifications do
not qualify the probe, while CR, LF, CRLF, UTF-8 and multiline `data` fields are
handled across network chunks. A complete matching event finishes the probe and
closes the response immediately, even if the server leaves the stream open.
Malformed JSON-RPC events and error replies fail closed; EOF does not dispatch
an unfinished event. Other named events cannot qualify the handshake.

One total deadline covers headers and body. The 64 KiB byte budget covers all
JSON bytes, or all SSE bytes through the decisive complete event, including
comments and unrelated events. Unread bytes after that SSE event do not affect
the result; network chunk boundaries cannot alter the budget.
The MCP POST rejects redirects in both runtimes, including 307/308; only the
declared canonical endpoint can satisfy this handshake.

`LIVE — A11oy MCP transport; signing unverified` means this handshake succeeded.
It does not qualify the separate Python Hatun package, its tools, authentication,
receipt signer, upstream models, or approval gates. A11oy's public tool catalog
and the Python package have different tools; consumers must not substitute their
endpoints without checking the requested contract.

Authority inspected for this change:

- [A11oy MCP implementation](https://github.com/szl-holdings/a11oy/blob/deb1aa4f24252747b72edfe77905fe7567d11716/szl_agentic_loop.py)
- [A11oy Hatun product page](https://github.com/szl-holdings/a11oy/blob/deb1aa4f24252747b72edfe77905fe7567d11716/pages/hatun-mcp.html)
- [A11oy publication workflow](https://github.com/szl-holdings/a11oy/blob/deb1aa4f24252747b72edfe77905fe7567d11716/.github/workflows/hf-sync.yml)
- [Python Hatun surface contract](https://github.com/szl-holdings/hatun-mcp/blob/cfeb95b63f4349ba67f85d3a7cf02472b17a2586/docs/HATUN_SURFACE_CONTRACT.md)

The Python and TypeScript runtime tests exercise the same real HTTP handshake
fixtures, including omitted and incorrect protocol, identity and capability
fields. Deployed runtime readback remains a separate check after publication.

Python transport admission uses 16 nonqueued process-local worker slots.
A DNS, connect, TLS or response stall may outlive the caller but retains
its slot until the worker exits. Connections and application writes are
fenced against the monotonic caller deadline; late connections do not
begin POST or GET requests, and late responses cannot qualify. Already
admitted bytes cannot be retracted; timeout is UNAVAILABLE, not proof
that a request was never received. No automatic retries. This is not a
hard real-time interruption guarantee.
Python uses strict bounded HTTP framing (single Content-Length or HTTP/1.1
chunked without extensions or trailers); close-delimited success and
ambiguous lengths are refused. An entire chunk including its data delimiter
must be admitted before its bytes enter the SSE parser. The cache is limited
to the decisive event budget, with independent bounded wire/chunk buffering.
Browser/Node Fetch cannot see raw framing and must not convert an early SSE
event into a verified status. The exported direct Hatun probe returns
UNAVAILABLE with explicit reported/unverified detail even for a matching
event. The UI reads same-origin /api/build-info and
then one /api/probes generation-bound observation, never direct endpoint
fallback. It accepts only a strict Python transport contract with matching
source revision/repository, exact generation, issued/deadline timestamps,
bounded interval and endpoint inventory; the result is transport-only and
signing remains unverified. Invalid, expired or absent observations render
UNAVAILABLE. The legacy array route returns unavailable rows without a
probe, HEAD triggers no probe, and Nitro returns 503 rather than pretending
Fetch has equivalent framing guarantees.

Generation nonce is correlation, not authentication. Replay retention is
process-local and bounded (256 generations, 30 seconds monotonic), with four
nonqueued observation slots plus the 16 transport worker slots. The request
deadline subtracts a conservative two-second assumed clock-skew margin;
source metadata and clock are not cryptographic authorities. No cross-process
dedupe, hard cancellation, real runtime qualification or publisher authority
is implied. Full installed/browser/CI and migration compatibility remain
separate acceptance gates.

The workstation exposes a keyboard-operable Refresh probes action. Boot,
frontier application and manual refresh share one in-flight observation; no
periodic retry or direct endpoint fallback is added. Expiry clears statuses to
UNAVAILABLE, and an earlier generation's queued timer cannot clear a newer
observation. An explicit refresh can obtain a fresh source-bound observation
without restarting audio or changing deployment authority. The browser
qualification bridges only the same-origin source/probe read routes to the
actual strict Python handler backed by synthetic loopback origins; it checks
expiry, keyboard recovery and a rejected generation. This is local rendered
transport evidence, not deployed endpoint, signing or inference evidence.
