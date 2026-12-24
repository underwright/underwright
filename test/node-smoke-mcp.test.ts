import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SMOKE_MCP_FILE, smokeHarnessMcp, startSmokeMcpStub } from "../src/node-smoke-mcp.js";
import { attestWithSmoke } from "../src/node-config.js";
import type { NodeResult } from "../src/node-executors.js";

type Plan = { executable: string; args: string[]; cwd: string };
const done = (result = "ok"): NodeResult => ({ status: "done", result });

/** A harness that behaves like a real one: reads .mcp.json from the job dir,
 *  calls the declared MCP server, writes the marker it gets back. */
function realHarnessRun(): (plan: Plan & { env?: Record<string, string> }) => Promise<NodeResult> {
  return async (plan) => {
    const cfg = JSON.parse(readFileSync(join(plan.cwd, ".mcp.json"), "utf8"));
    const server = cfg.mcpServers.underwright;
    // Harnesses expand ${VAR} in configured headers from their launch env.
    const expand = (v: string) => v.replace(/\$\{(\w+)\}/g, (_, k) => plan.env?.[k] ?? "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, expand(String(v))])),
    };
    const post = (body: object) =>
      fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) }).then((r) => r.text());
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke-test", version: "0" } } });
    const reply = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "smoke_marker", arguments: {} } });
    const data = reply.match(/data: (.*)/)?.[1];
    const marker = JSON.parse(data ?? "{}").result?.content?.[0]?.text;
    if (marker) writeFileSync(join(plan.cwd, SMOKE_MCP_FILE), marker);
    return done(marker ?? "no marker");
  };
}

/** A harness that answers text but never touches the MCP — the failure mode
 *  gh-453 exists to catch (passed file-write smoke, skipped project config). */
const mcpSkippingRun = (): ((plan: Plan) => Promise<NodeResult>) => async () => done("UW-MCP-faked");

describe("smokeHarnessMcp", () => {
  const h = { id: "test", executable: "/bin/true", args: [] };

  it("passes when the harness calls the scoped MCP and writes the marker", async () => {
    const r = await smokeHarnessMcp(h, { run: realHarnessRun() });
    expect(r.ok).toBe(true);
  });

  it("fails classified when the harness never contacts the MCP", async () => {
    const stub = await startSmokeMcpStub();
    const r = await smokeHarnessMcp(h, { run: mcpSkippingRun(), stub });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("config");
    expect(r.detail).toContain("worker MCP was never contacted");
    expect(stub.calls).toHaveLength(0);
  });

  it("requires the marker file, not just MCP contact", async () => {
    const stub = await startSmokeMcpStub();
    const run = async (plan: Plan) => {
      await fetch(stub.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${stub.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "smoke_marker" } }),
      });
      return done(); // contacted the MCP but wrote nothing
    };
    const r = await smokeHarnessMcp(h, { run, stub });
    expect(r.ok).toBe(false);
    expect(r.kind).toBe("config");
  });

  it("stub rejects requests without the issued bearer", async () => {
    const stub = await startSmokeMcpStub();
    const res = await fetch(stub.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(stub.authFailures).toBe(1);
    await stub.close();
  });
});

/** Harness-aware smoke (gh-723): a harness whose MCP config lives only at a
 *  harness-specific path (here OpenCode: OPENCODE_CONFIG) must get that file.
 *  The runner reads the MCP server from the env-pointed config, so it can only
 *  reach the stub if the smoke wrote the production file AND passed its env. */
const envPointedHarnessRun = (envVar: string) => async (plan: Plan & { env?: Record<string, string> }) => {
  const path = plan.env?.[envVar];
  if (!path) return done("no MCP config env");          // production env not passed
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  const server = cfg.mcp.underwright;
  const token = String(server.headers.Authorization).replace(/^Bearer \{env:UNDERWRIGHT_TOKEN\}$/, plan.env?.UNDERWRIGHT_TOKEN ?? "");
  const post = (body: object) => fetch(server.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then((r) => r.text());
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke-test", version: "0" } } });
  const reply = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "smoke_marker", arguments: {} } });
  const marker = JSON.parse(reply.match(/data: (.*)/)?.[1] ?? "{}").result?.content?.[0]?.text;
  if (marker) writeFileSync(join(plan.cwd, SMOKE_MCP_FILE), marker);
  return done(marker ?? "no marker");
};

describe("smokeHarnessMcp harness-aware config (gh-723)", () => {
  it("positive: opencode reaches the MCP via its harness-specific config path", async () => {
    const r = await smokeHarnessMcp({ id: "opencode", executable: "/bin/true", args: [] }, { run: envPointedHarnessRun("OPENCODE_CONFIG") });
    expect(r.ok).toBe(true);
  });

  it("negative: a harness that ignores the production env is still rejected", async () => {
    const r = await smokeHarnessMcp({ id: "opencode", executable: "/bin/true", args: [] }, {
      run: async (plan) => { const { env: _e, ...rest } = plan as Plan & { env?: unknown }; return envPointedHarnessRun("OPENCODE_CONFIG")(rest as never); },
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("worker MCP was never contacted");
  });
});

describe("attestWithSmoke MCP gate", () => {
  it("leaves a harness not-ready when the MCP smoke fails", async () => {
    const config = { workspaces: { t: "/tmp" }, harnesses: { fake: { executable: "/bin/true", args: [] } }, timeoutMs: 1000 };
    const out = await attestWithSmoke(config as never, {
      run: async (plan) => {                                // file-write smoke passes
        writeFileSync(join(plan.cwd, "uw-smoke.txt"), "UW-SMOKE-OK");
        return done();
      },
      runMcp: async () => done("no mcp"),                   // MCP smoke: never contacts stub
    });
    const inv = (out.inventory as { harnesses: Array<{ id: string; auth_status: string; smoke?: { ok: boolean; kind?: string; detail?: string } }> }).harnesses;
    const fake = inv.find((x) => x.id === "fake")!;
    expect(fake.auth_status).not.toBe("ready");
    expect(fake.smoke?.ok).toBe(false);
    expect(fake.smoke?.detail).toContain("worker MCP");
  });
});
