# MCP HTTP transport contract

`underwright serve --http` exposes a **stateless Streamable HTTP** endpoint at
`POST /mcp` (and `POST /worker/mcp` for scoped worker credentials). Every POST
gets a fresh transport + server instance; all shared state lives in the store.
There are no MCP sessions, no resumability, and no server-initiated messages.

## Wire contract

| Aspect | Behavior |
|---|---|
| Auth | `Authorization: Bearer $UNDERWRIGHT_TOKEN` on `/mcp` (401 otherwise); `uw_worker_*` tokens on `/worker/mcp`. `/health` stays open. |
| Request | `POST` only, JSON-RPC 2.0 single messages or batches, `content-type: application/json`. |
| Response | `application/json` — plain JSON-RPC result/error (never SSE framing). Notifications-only POSTs return `202` with no body. |
| `Accept` | Clients listing only `application/json` are served (the reply is always JSON). |
| `Mcp-Session-Id` | Not issued, not required, ignored if sent (stateless). |
| `MCP-Protocol-Version` | Optional. Unknown/unsupported values are refused `400` with the supported list in the error message. Negotiated via `initialize` (`params.protocolVersion`). |
| `GET` / `DELETE` / other methods | `405` + `Allow: POST` with a JSON-RPC error body — no standalone SSE stream, no session teardown. |
| Legacy SSE transport (`GET` stream + `POST /messages`) | **Not supported.** Clients configured `transport: "sse"` get the loud `405` above, not a hanging stream. |
| OAuth discovery (`/.well-known/*`) | `404` — static bearer auth only. |
| Protocol revisions | Negotiated down to the newest shared version (e.g. a client probing `2026-07-28` via `server/discover` gets `400`, then `initialize` negotiates `2025-11-25`). |

## Client compatibility matrix

`test/mcp-http-compat.test.ts` replays these wire profiles against a live
`serveHttp` instance in CI — a regression in any row fails the build.

| Client | Transport | Status | Verified |
|---|---|---|---|
| Devin CLI 3000.16.x | Streamable HTTP POST, rmcp 3.2 | ✅ tools/list + tools/call | 2026-12-03 live (gh-295) |
| Devin CLI 3000.14.x | Streamable HTTP POST, rmcp 3.2 | ✅ tools/list + tools/call | 2026-12-03 live (gh-295) |
| Devin CLI 3000.15.14 | Streamable HTTP POST | ❌ client-side regression (tools/call reported `Failed`); fixed upstream — upgrade | 2026-11-29 |
| MCP SDK client (`StreamableHTTPClientTransport`) — claude code, cursor, cmdc, uw-runner | Streamable HTTP POST | ✅ matrix test | CI |
| curl / naive JSON clients | POST + `Accept: application/json` | ✅ matrix test | CI |
| Legacy-SSE-only clients | `transport: "sse"` | ⛔ refused loudly (`405`) | CI |

## Notes for client authors

- Send the negotiated `MCP-Protocol-Version` on post-`initialize` requests, or
  omit the header — do not send a version the server did not negotiate.
- A `400` on an unsupported protocol version is the loud error; read the
  `message` field for the supported list.
- Do not wait for a standalone SSE stream or an SSE `endpoint` event: neither
  exists here. `GET` returns `405` immediately.

Related: [multi-harness setup](multi-harness.md) for per-client config
snippets; ADR-0001 for the stateless design.
