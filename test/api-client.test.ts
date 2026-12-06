// gh-60 contract tests for the non-MCP agent API documented in docs/agent-api.md:
// JSON-RPC 2.0 over POST /mcp with bearer auth, plus the `underwright api` CLI.
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serveHttp } from "../src/server.js";
import { API_ACCEPT, ApiError, callTool, listTools, parseRpcBody, toolFailed } from "../src/api-client.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "api-contract-secret";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function board(token: string | null = TOKEN) {
  const dir = mkdtempSync(join(tmpdir(), "uw-api-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const http = await serveHttp(join(dir, "store.db"), "127.0.0.1", 0, token ?? undefined);
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(http.address() as any).port}`;
  return { base, mcp: `${base}/mcp`, dir };
}

/** Exactly the request documented in docs/agent-api.md — no client library. */
async function rawCall(mcp: string, headers: Record<string, string>, body: unknown) {
  const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json", accept: API_ACCEPT, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", body: await res.text() };
}

describe("documented POST /mcp contract (raw HTTP)", () => {
  it("tools/call works with no initialize handshake and returns the tool JSON in result.content[0].text", async () => {
    const { mcp } = await board();
    const res = await rawCall(mcp, { authorization: `Bearer ${TOKEN}` }, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "create_task", arguments: { title: "api contract", ac_ids: ["a1"], type: "feature", estimate: "S" } },
    });
    expect(res.status).toBe(200);
    const msg = parseRpcBody(res.body, res.contentType);
    expect(msg).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(msg.result.content[0].type).toBe("text");
    const task = JSON.parse(msg.result.content[0].text);
    expect(task.id).toMatch(/^task-/);
    expect(task.title).toBe("api contract");
  });

  it("tools/list advertises the tools with JSON input schemas", async () => {
    const { mcp } = await board();
    const res = await rawCall(mcp, { authorization: `Bearer ${TOKEN}` }, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = parseRpcBody(res.body, res.contentType).result.tools;
    const claim = tools.find((t: any) => t.name === "claim_task");
    expect(claim.inputSchema.required).toEqual(expect.arrayContaining(["task_id", "agent_id"]));
    for (const name of ["board", "get_task", "report_evidence", "complete_task"]) expect(tools.map((t: any) => t.name)).toContain(name);
  });

  it("rejects a missing or wrong bearer with 401 + www-authenticate", async () => {
    const { mcp } = await board();
    const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board", arguments: {} } };
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }]) {
      const res = await rawCall(mcp, headers, call);
      expect(res.status).toBe(401);
    }
    const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json", accept: API_ACCEPT }, body: JSON.stringify(call) });
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("refuses a request without the documented Accept header (406)", async () => {
    const { mcp } = await board();
    const res = await fetch(mcp, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board", arguments: {} } }),
    });
    expect(res.status).toBe(406);
  });

  it("reports schema-invalid arguments as result.isError, not a transport error", async () => {
    const { mcp } = await board();
    const res = await rawCall(mcp, { authorization: `Bearer ${TOKEN}` }, {
      jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "claim_task", arguments: { task_id: "x" } },
    });
    expect(res.status).toBe(200);
    expect(parseRpcBody(res.body, res.contentType).result.isError).toBe(true);
  });
});

describe("api-client", () => {
  it("drives a claim → evidence → complete loop against a remote board", async () => {
    const { base } = await board();
    const opts = { url: base, token: TOKEN };
    const created = await callTool(opts, "create_task", { title: "client loop", ac_ids: ["a1"], type: "feature", estimate: "S" });
    const id = (created.json as any).id;
    const claim = await callTool(opts, "claim_task", { task_id: id, agent_id: "api@test" });
    expect(toolFailed(claim)).toBe(false);
    expect((claim.json as any).agent_id).toBe("api@test");
    // A second agent is refused — and the refusal surfaces as a failed call.
    expect(toolFailed(await callTool(opts, "claim_task", { task_id: id, agent_id: "other@test" }))).toBe(true);
    const ev = await callTool(opts, "report_evidence", { task_id: id, agent_id: "api@test", kind: "test_run", ac_ids: ["a1"], command: "npm test", exit_code: 0, output: "ok" });
    expect(toolFailed(ev)).toBe(false);
    expect(toolFailed(await callTool(opts, "complete_task", { task_id: id, agent_id: "api@test" }))).toBe(false);
    expect((await callTool(opts, "get_task", { task_id: id })).json).toMatchObject({ status: "done" });
    expect((await listTools(opts)).map(t => t.name)).toContain("board");
  });

  it("accepts the full /mcp endpoint as url and works against a no-auth board", async () => {
    const { mcp } = await board(null);
    expect(Array.isArray((await callTool({ url: mcp }, "list_tasks", {})).json)).toBe(true);
  });

  it("throws ApiError(401) on a bad token and a JSON-RPC error on an unknown method", async () => {
    const { base } = await board();
    await expect(callTool({ url: base, token: "nope" }, "board")).rejects.toMatchObject({ status: 401 });
    await expect(callTool({ url: base, token: "nope" }, "board")).rejects.toBeInstanceOf(ApiError);
    const r = await callTool({ url: base, token: TOKEN }, "no_such_tool");
    expect(toolFailed(r)).toBe(true);
  });

  it("parses event-stream framing", () => {
    const body = 'event: message\ndata: {"jsonrpc":"2.0","id":9,"result":{"ok":1}}\n\n';
    expect(parseRpcBody(body, "text/event-stream").result).toEqual({ ok: 1 });
    expect(() => parseRpcBody("event: ping\n\n", "text/event-stream")).toThrow(ApiError);
  });
});

describe("CLI underwright api", () => {
  const cli = (argv: string[], env: Record<string, string> = {}) =>
    run(process.execPath, [join(root, "dist/cli.js"), "api", ...argv], { cwd: root, env: { ...process.env, UNDERWRIGHT_URL: "", UNDERWRIGHT_MCP_URL: "", UNDERWRIGHT_TOKEN: "", ...env }, encoding: "utf8" })
      .then(r => ({ code: 0, stdout: r.stdout, stderr: r.stderr }), (e: any) => ({ code: e.code as number, stdout: String(e.stdout), stderr: String(e.stderr) }));

  it("calls a tool with JSON args from env config and prints the JSON result", async () => {
    const { base } = await board();
    const env = { UNDERWRIGHT_URL: base, UNDERWRIGHT_TOKEN: TOKEN };
    const created = await cli(["create_task", '{"title":"from cli","ac_ids":["a1"]}'], env);
    expect(created.code).toBe(0);
    const id = JSON.parse(created.stdout).id;
    const got = await cli(["get_task", JSON.stringify({ task_id: id }), "--url", base, "--token", TOKEN]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.stdout).title).toBe("from cli");
    const list = await cli(["--list"], env);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^claim_task\t/m);
  });

  it("exits 1 on a tool error, 2 on bad token / bad JSON / missing url", async () => {
    const { base } = await board();
    const env = { UNDERWRIGHT_URL: base, UNDERWRIGHT_TOKEN: TOKEN };
    expect((await cli(["get_task", '{"task_id":"nope"}'], env)).code).toBe(1);
    const unauth = await cli(["board"], { UNDERWRIGHT_URL: base, UNDERWRIGHT_TOKEN: "wrong" });
    expect(unauth.code).toBe(2);
    expect(unauth.stderr).toContain("401");
    expect((await cli(["board", "{not json"], env)).code).toBe(2);
    expect((await cli(["board", "[]"], env)).code).toBe(2);
    expect((await cli(["board"])).code).toBe(2);
  });
});
