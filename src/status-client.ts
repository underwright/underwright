/** gh-601: `underwright status --remote URL` — reads the composite status
 *  from an enrolled board over HTTP, no local DB access. A member that
 *  refuses reads (HA standby/fenced → 503 with its readiness picture) is
 *  itself the answer: the report names the fenced `ha` section. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { gatedStatus, haFromReadiness, type StatusReport, type StatusThresholds } from "./status.js";
import type { HaReadiness } from "./ha.js";

const TIMEOUT_MS = 15_000;

function isReadiness(body: any): body is HaReadiness {
  return body && typeof body === "object" && typeof body.domain_id === "string" && "ready" in body;
}

export async function fetchRemoteStatus(remote: string, thresholds: Partial<StatusThresholds> = {},
  token = process.env.UNDERWRIGHT_TOKEN, fetchImpl: typeof fetch = fetch): Promise<StatusReport> {
  const base = new URL(remote);
  const origin = base.origin;
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  // 1. HA gate probe: a non-leader answers /ha/readiness 503 with its picture.
  try {
    const r = await fetchImpl(`${origin}/ha/readiness`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (r.status === 503) {
      const body = await r.json().catch(() => null);
      if (isReadiness(body)) return gatedStatus(haFromReadiness(body, "gate"), thresholds);
    }
  } catch (error) {
    throw new Error(`cannot reach ${origin}: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 2. The read-only `status` MCP tool on /mcp.
  const mcpUrl = new URL(base.pathname.endsWith("/mcp") ? base.href : `${origin}/mcp`);
  const client = new Client({ name: "underwright-status", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers }, fetch: fetchImpl }), { timeout: TIMEOUT_MS });
    const res = await client.callTool({ name: "status", arguments: thresholds }, undefined, { timeout: TIMEOUT_MS });
    const content = res.content as { type: string; text?: string }[];
    const body = JSON.parse(content.find(c => c.type === "text")?.text ?? "null");
    if (res.isError || !body?.sections) throw new Error(`status tool failed: ${JSON.stringify(res.content).slice(0, 500)}`);
    return body as StatusReport;
  } finally {
    await client.close().catch(() => {});
  }
}
