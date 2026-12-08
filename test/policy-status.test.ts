import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPolicyConfigured, loadPolicy, PolicyConfigError, policyStatus } from "../src/policy.js";
import { serveHttp } from "../src/server.js";
import { SqliteStore } from "../src/store.js";
import { initTelemetry } from "../src/telemetry.js";

// gh-283: a missing policy file silently fell back to DEFAULT_POLICY
// (dispatch off) and the control plane formed zero jobs for days.

const cleanup: (() => unknown)[] = [];
const saved = process.env.UNDERWRIGHT_POLICY;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "uw-gh283-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv("DATABASE_URL", "");
});
afterEach(async () => {
  if (saved === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = saved;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  initTelemetry({ backend: "off" });
  for (const f of cleanup.splice(0).reverse()) await f();
});

const writePolicy = (body: object) => {
  const p = join(dir, "policy.json");
  writeFileSync(p, JSON.stringify(body));
  return p;
};

it("missing UNDERWRIGHT_POLICY warns loudly on stderr (once per path) and is a hard error at control-plane startup", async () => {
  const missing = join(dir, "nope.json");
  process.env.UNDERWRIGHT_POLICY = missing;
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(loadPolicy()).toMatchObject({ enforcement: "observe" });
  loadPolicy();
  const warnings = err.mock.calls.map(c => String(c[0])).filter(m => m.includes(missing));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/WARNING: policy file UNDERWRIGHT_POLICY=.*does not exist; running on DEFAULT_POLICY \(dispatch disabled/);

  expect(() => assertPolicyConfigured()).toThrow(PolicyConfigError);
  await expect(serveHttp(join(dir, "store.db"), "127.0.0.1", 0)).rejects.toThrow(/UNDERWRIGHT_POLICY=.*does not exist/);
});

it("missing cwd policy starts with a warning and an audit event", async () => {
  delete process.env.UNDERWRIGHT_POLICY;
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const db = join(dir, "store.db");
  const http = await serveHttp(db, "127.0.0.1", 0);
  cleanup.push(() => new Promise<void>(r => { http.close(() => r()); http.closeAllConnections(); }));
  expect(err.mock.calls.some(c => /WARNING: control plane starting without a policy file/.test(String(c[0])))).toBe(true);
  const store = new SqliteStore(db);
  cleanup.push(() => store.close());
  const audit = store.auditLog(50).find((r: any) => r.action === "policy_missing");
  expect(audit).toBeTruthy();
  expect(String(audit.entity_id)).toBe(join(dir, "underwright.policy.json"));
});

it("/health reports whether policy loaded, from where, and the key flags", async () => {
  process.env.UNDERWRIGHT_POLICY = writePolicy({ dod: {}, enforcement: "block", dispatch: { enabled: true }, dispatcher: { enabled: true }, model_routing: { enabled: true } });
  const http = await serveHttp(join(dir, "store.db"), "127.0.0.1", 0);
  cleanup.push(() => new Promise<void>(r => { http.close(() => r()); http.closeAllConnections(); }));
  const res = await fetch(`http://127.0.0.1:${(http.address() as any).port}/health`);
  const body: any = await res.json();
  expect(body.ok).toBe(true);
  expect(body.policy).toEqual({
    loaded: true, source: "env", path: process.env.UNDERWRIGHT_POLICY, warning: null,
    dispatch_enabled: true, dispatcher_enabled: true, enforcement: "block", model_routing_enabled: true,
  });

  // A policy that disappears at runtime shows up on /health, not as silence.
  rmSync(process.env.UNDERWRIGHT_POLICY!);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const after: any = await (await fetch(`http://127.0.0.1:${(http.address() as any).port}/health`)).json();
  expect(after.policy).toMatchObject({ loaded: false, source: "env", dispatch_enabled: false, enforcement: "observe" });
  expect(after.policy.warning).toMatch(/does not exist/);
});

it("policyStatus reports a malformed policy instead of throwing", () => {
  process.env.UNDERWRIGHT_POLICY = join(dir, "bad.json");
  writeFileSync(process.env.UNDERWRIGHT_POLICY, "{not json");
  const s = policyStatus();
  expect(s.loaded).toBe(false);
  expect(s.warning).toMatch(/failed to load/);
});

it("dispatch-disabled polls report an explicit outcome, not just empty", async () => {
  process.env.UNDERWRIGHT_POLICY = writePolicy({ dod: {}, enforcement: "observe", dispatch: { enabled: false } });
  const telFile = join(dir, "tel.jsonl");
  initTelemetry({ backend: "file", file: telFile });
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "n", device_secret_hash: createHash("sha256").update(secret).digest("hex"), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: [], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  const r = await store.pollNodeJob(issued.token, session.session_id, 0);
  expect(r.empty).toBe(true);
  expect(r.match).toMatchObject({ disabled: true });
  const poll = readFileSync(telFile, "utf8").trim().split("\n").map(l => JSON.parse(l)).find(l => l.name === "node.poll");
  expect(poll).toMatchObject({ outcome: "dispatch_disabled", dispatch_disabled: true, node_id: issued.node_id });
});
