// gh-60: non-MCP access surface. A dependency-free JSON-RPC client for the
// stateless POST /mcp endpoint, so harnesses without an MCP client (or with a
// flaky one) can call board tools with one HTTP request. The wire contract is
// documented in docs/agent-api.md; test/api-client.test.ts pins it.
import { remoteMcpUrl } from "./init.js";

export interface ApiOptions {
  /** Board base URL (http://host:8741) or the full /mcp endpoint. */
  url: string;
  /** UNDERWRIGHT_TOKEN of the board; omitted for no-auth local boards. */
  token?: string;
  /** Request timeout in ms (default 30000). */
  timeoutMs?: number;
}

export interface ToolCallResult {
  /** True when the server flagged the call (`result.isError`), e.g. a schema validation failure. */
  isError: boolean;
  /** Concatenated text content returned by the tool. */
  text: string;
  /** `text` parsed as JSON when it is JSON, else undefined. */
  json?: unknown;
}

export class ApiError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: number) { super(message); }
}

/** Accept header the stateless Streamable HTTP transport requires on every POST. */
export const API_ACCEPT = "application/json, text/event-stream";

let nextId = 1;

/** Extract the JSON-RPC response from a plain JSON or text/event-stream body. */
export function parseRpcBody(body: string, contentType: string): any {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body);
  let found: any;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
    if (!data) continue;
    const msg = JSON.parse(data);
    if (msg && ("result" in msg || "error" in msg)) found = msg;
  }
  if (!found) throw new ApiError("no JSON-RPC response in event stream");
  return found;
}

/** One JSON-RPC 2.0 request against POST /mcp. Returns `result` or throws ApiError. */
export async function rpc(opts: ApiOptions, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const endpoint = remoteMcpUrl(opts.url);
  const id = nextId++;
  const res = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      accept: API_ACCEPT,
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
  });
  const body = await res.text();
  if (res.status === 401) throw new ApiError("401 unauthorized — set UNDERWRIGHT_TOKEN (or --token) to the board's admin token", 401);
  let msg: any;
  try { msg = parseRpcBody(body, res.headers.get("content-type") ?? ""); }
  catch { throw new ApiError(`HTTP ${res.status}: ${body.slice(0, 500) || res.statusText}`, res.status); }
  if (msg?.error) throw new ApiError(`JSON-RPC ${msg.error.code}: ${msg.error.message}`, res.status, msg.error.code);
  if (!res.ok) throw new ApiError(`HTTP ${res.status}: ${body.slice(0, 500)}`, res.status);
  return msg.result;
}

/** tools/call — the agent API. `args` is the tool's input object. */
export async function callTool(opts: ApiOptions, name: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> {
  const result = await rpc(opts, "tools/call", { name, arguments: args });
  const text = (result?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { isError: Boolean(result?.isError), text, json };
}

/** tools/list — names, descriptions and JSON input schemas of every tool. */
export async function listTools(opts: ApiOptions): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
  const result = await rpc(opts, "tools/list");
  return result?.tools ?? [];
}

/** A tool reported failure: transport-level isError, or a `{ "error": ... }` payload. */
export function toolFailed(r: ToolCallResult): boolean {
  return r.isError || (typeof r.json === "object" && r.json !== null && !Array.isArray(r.json) && "error" in r.json);
}
