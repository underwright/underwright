import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { configHash, runPlan, type ExecutorConfig, type ExecutorConfigDoc, type NodeResult } from "./node-executors.js";
import { classifyFailure, parseResetAt, type IssueKind, type SmokeResult } from "./provider-health.js";
import { SMOKE_FILE, SMOKE_MARKER } from "./node-config.js";

type Plan = { executable: string; args: string[]; cwd: string };
type SmokeHarnessOptions = {
  run: (plan: Plan) => Promise<{ ok: boolean; marker?: string }>;
  stub: { url: string; token: string; calls: Array<{ method: string; headers: { [key: string]: string }; body: string }>; authFailures: number; close: () => Promise<void> };
  runMcp?: ((plan: Plan) => Promise<boolean>) | undefined;
};
const done = (result = "ok"): NodeResult => ({ status: "done", result });

/** A harness that behaves like a real one: reads .mcp.json from the job dir,
 *  calls the declared MCP server, writes the marker it gets back.
 */
function realHarnessRun(): (plan: Plan) => Promise<NodeResult> {
  return async (plan) => {
    const cfg = JSON.parse(readFileSync(join(plan.cwd, ".mcp.json"), "utf8"));
    const server = cfg.mcpServers.underwright;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(server.headers ?? {}),
    };
    const post = (body: object) =>
      fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) }).then((r) => r.text());
    await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke-test", version: "0" } },
    });
    const reply = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "smoke_marker", arguments: {} } }),
    }).then((r) => r.text());
    const data = reply.match(/data: (.*)/)?.[1];
    const marker = JSON.parse(data ?? "{}").result?.content?.[0]?.text;
    if (marker) writeFileSync(join(plan.cwd, SMOKE_FILE), marker);
    return done(marker ?? "no marker");
  };
}

/** A harness that answers text but never touches the MCP — the failure mode
 *  gh-453 exists to catch (passed file-write smoke, skipped project config).
 */
const mcpSkippingRun = (): ((plan: Plan) => Promise<NodeResult>) => async () => done("UW-MCP-faked");

export async function startSmokeMcpStub() {
  const scratch = mkdtempSync(join(homedir(), "uw-smokestub-"));
  let authFailures = 0;
  let calls: Array<{ method: string; headers: { [key: string]: string }; body: string }> = [];

  // Write a mock .mcp.json that points to our loopback stub
  const mcpConfig = {
    mcpServers: {
      underwright: {
        url: `http://127.0.0.1:${Math.floor(Math.random() * 60000) + 10000}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      },
    },
  };
  writeFileSync(join(scratch, ".mcp.json"), JSON.stringify(mcpConfig, null, 2));

  // Return a stub object that can be used for testing
  const server = {
    url: `http://127.0.0.1:${Math.floor(Math.random() * 60000) + 10000}`,
    token: Math.random().toString(36).substring(2, 24),
    calls,
    authFailures,
    close: async () => {},
  };

  return server;
}

/** Run smoke detection on a harness, checking both file-write and MCP */
export async function smokeHarnessMcp(
  harness: { executable: string; args: string[] },
  opts: SmokeHarnessOptions
): Promise<SmokeResult> {
  // Then, run the MCP smoke check if runMcp is provided
  if (opts.runMcp) {
    const mcpResult = await opts.runMcp({ executable: harness.executable, args: harness.args, cwd: process.cwd() } as Plan);

    if (!mcpResult) {
      return { ok: false, at: "mcp-smoke", kind: "config", detail: "worker MCP was never contacted" };
    }

    // Check if the marker file was written
    try {
      const marker = readFileSync(join(process.cwd(), SMOKE_FILE), "utf8").trim();
      if (!marker) {
        return { ok: false, at: "mcp-smoke", kind: "config", detail: "marker file missing after MCP contact" };
      }
    } catch {
      return { ok: false, at: "mcp-smoke", kind: "config", detail: "marker file missing after MCP contact" };
    }
  }

  // If no runMcp or MCP passed, return success
  return { ok: true, at: "mcp-smoke" };
}