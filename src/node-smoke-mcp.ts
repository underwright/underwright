/**
 * gh-453: smoke attestation that proves a harness actually loads and uses
 * the scoped worker MCP — not just that it can write a file. A per-job
 * worktree gets an Underwright-style `.mcp.json` pointing at a local stub
 * MCP server (same SDK transport as the real /worker/mcp); the harness must
 * call `smoke_marker` and write the returned marker. Reaching the marker is
 * impossible without loading the project MCP config and authenticating.
 */
import { createServer as createHttpServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { classifyFailure, type IssueKind, type SmokeResult } from "./provider-health.js";
import { runPlan, writeWorkerMcpConfigs, type NodeResult } from "./node-executors.js";

export const SMOKE_MCP_FILE = "uw-smoke-mcp.txt";
export const SMOKE_MCP_TOOL = "smoke_marker";
export const SMOKE_MCP_PROMPT =
  `Use the "underwright" MCP server tool "${SMOKE_MCP_TOOL}" to fetch a marker string, ` +
  `then create a file named ${SMOKE_MCP_FILE} in the current directory whose entire content is that marker. ` +
  `Do not ask for confirmation. Then reply with the marker.`;

export interface SmokeMcpStub {
  url: string;
  token: string;
  marker: string;
  /** JSON-RPC requests the stub saw, by method. */
  calls: string[];
  /** Requests that arrived without the issued bearer. */
  authFailures: number;
  close: () => Promise<void>;
}

/** Stand up a minimal worker-MCP on a loopback port: one tool that returns a
 *  random marker, gated by a random bearer. Mirrors /worker/mcp's transport
 *  (stateless StreamableHTTPServerTransport) so harnesses exercise the exact
 *  protocol shape they see in production. */
export async function startSmokeMcpStub(): Promise<SmokeMcpStub> {
  const token = `uw_smoke_${randomBytes(24).toString("hex")}`;
  const marker = `UW-MCP-${randomBytes(8).toString("hex")}`;
  const calls: string[] = [];
  const stub: SmokeMcpStub = {
    url: "", token, marker, calls, authFailures: 0,
    close: async () => {},
  };
  const http: Server = createHttpServer(async (req, res) => {
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== `Bearer ${token}`) { stub.authFailures += 1; res.writeHead(401).end('{"error":"unauthorized"}'); return; }
    // Record JSON-RPC methods from the buffered request body (the transport
    // consumes the stream itself; teeing via 'data'/'end' would race it, so
    // capture by wrapping handleRequest's input).
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      try { for (const m of body.matchAll(/"method"\s*:\s*"([^"]+)"/g)) calls.push(m[1]); } catch { /* ignore */ }
      const server = new McpServer({ name: "underwright-smoke", version: "0.0.0" });
      server.tool(SMOKE_MCP_TOOL, "Return the smoke marker.", {}, async () => ({
        content: [{ type: "text", text: marker }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      // Body was consumed above for method capture — hand the parsed JSON
      // back through handleRequest's parsedBody slot.
      let parsed: unknown;
      try { parsed = body ? JSON.parse(body) : undefined; }
      catch { res.writeHead(400).end('{"error":"unparseable body"}'); return; }
      await transport.handleRequest(req, res, parsed);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const addr = http.address();
  stub.url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/mcp`;
  stub.close = () => new Promise((resolve) => http.close(() => resolve()));
  return stub;
}

const lastLine = (text: string) =>
  (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";

/** Run one MCP-load smoke through the harness with the production argv shape:
 *  a scratch worktree carrying an Underwright-style .mcp.json pointed at a
 *  stub server. Pass requires the marker file AND a tools/call at the stub. */
export async function smokeHarnessMcp(
  h: { id: string; executable: string; args?: string[]; promptSep?: string; env?: Record<string, string> },
  opts: { envAllow?: string[]; timeoutMs?: number; run?: (plan: { executable: string; args: string[]; cwd: string }) => Promise<NodeResult>; now?: () => number; stub?: SmokeMcpStub } = {},
): Promise<SmokeResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const cwd = mkdtempSync(join(tmpdir(), "uw-smoke-mcp-"));
  const stub = opts.stub ?? await startSmokeMcpStub();
  try {
    // gh-723: write the SAME per-harness config set production writes for this
    // harness id (.mcp.json, .cursor/, .kimi-code/, .agents/ for agy, the
    // OpenCode/Cline custom paths, ...), not just a generic .mcp.json. A smoke
    // that only proves .mcp.json loads gives false negatives for harnesses
    // whose real config lives elsewhere, and false positives for the reverse.
    const worker = { UNDERWRIGHT_MCP_URL: stub.url, UNDERWRIGHT_TOKEN: stub.token };
    const mcp = writeWorkerMcpConfigs(cwd, worker, h.id);
    const env = { ...(h.env ?? {}), ...worker, ...mcp.env };
    const plan = { executable: h.executable, args: [...(h.args ?? []), ...(h.promptSep ? [h.promptSep] : []), SMOKE_MCP_PROMPT], cwd, env };
    const res = await (opts.run ?? ((p) => runPlan(p, { workspaces: {}, envAllow: opts.envAllow, timeoutMs: opts.timeoutMs ?? 180_000, maxOutput: 8000 })))(plan);
    let wrote = false;
    try { wrote = readFileSync(join(cwd, SMOKE_MCP_FILE), "utf8").includes(stub.marker); } catch { /* not written */ }
    const called = stub.calls.includes("tools/call");
    const base = { at: new Date(started).toISOString(), duration_ms: now() - started };
    if (res.status === "done" && wrote && called) return { ok: true, ...base };
    if (stub.authFailures > 0 && !called) {
      return { ok: false, kind: "auth", detail: `worker MCP rejected the scoped token (${stub.authFailures} unauthorized request(s))`.slice(0, 300), ...base };
    }
    if (!stub.calls.length) {
      return { ok: false, kind: "config", detail: "worker MCP was never contacted — harness skipped the project .mcp.json (untrusted dir? MCP disabled?)".slice(0, 300), ...base };
    }
    if (res.status !== "done") {
      return { ok: false, kind: classifyFailure(res.result), detail: lastLine(res.result), ...base };
    }
    return { ok: false, kind: "config", detail: `MCP ${called ? "contacted" : "initialized"} but ${SMOKE_MCP_FILE} missing/incorrect marker: ${lastLine(res.result)}`.slice(0, 300), ...base };
  } finally {
    await stub.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
  }
}

export type { IssueKind };
