import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { SqliteStore } from "../src/store.js";
import { saveNodeCredential } from "../src/node-client.js";
import { runNode } from "../src/node-run.js";
import { hostProfileFromStats } from "../src/node-capacity.js";
import { BUILD_INFO } from "../src/build-info.js";
import { NODE_ONLINE_MS, NODE_STALE_MS, nodeSecret } from "../src/node-protocol.js";
import { renderDashboard } from "../src/dashboard.js";
import { serveHttp } from "../src/server.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const f of cleanup.splice(0).reverse()) await f(); });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-node-run-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.db");
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  return { store, path, dir };
}
async function enrolled(store: any) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "desktop", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  const approved = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  return { ...issued, approved };
}

it("projects online/stale/offline and revoked liveness from server time", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  const session = await store.startNodeSession(node.token);
  expect(store.listNodes()[0].liveness).toBe("offline");
  await store.nodeHeartbeat(node.token, session.session_id, { phase: "idle" });
  expect(store.listNodes()[0].liveness).toBe("online");
  const row = store.listNodes()[0];
  expect(row.last_heartbeat_age_ms).toBeLessThan(NODE_ONLINE_MS);
  store.nodeQuery("UPDATE nodes SET last_seen_at=? WHERE id=?", [new Date(Date.now() - 60_000).toISOString(), node.node_id]);
  expect(store.listNodes()[0].liveness).toBe("stale");
  store.nodeQuery("UPDATE nodes SET last_seen_at=? WHERE id=?", [new Date(Date.now() - (NODE_STALE_MS + 1000)).toISOString(), node.node_id]);
  expect(store.listNodes()[0].liveness).toBe("offline");
  await store.revokeNode(node.node_id, "admin");
  expect(store.listNodes()[0].liveness).toBe("revoked");
});

it("heartbeats independently while a job is running and redacts inventory secrets", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  let heartbeats = 0;
  const blocked = new Promise<{ status: "done"; result: string }>(resolve => {
    const timer = setInterval(() => {
      const listed = store.listNodes()[0];
      if (listed.liveness === "online") heartbeats++;
      if (heartbeats >= 2) { clearInterval(timer); resolve({ status: "done", result: "harmless:run-script" }); }
    }, 20);
    cleanup.push(() => clearInterval(timer));
  });
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 40,
    executor: async () => blocked,
    probe: () => ({ protocol_version: 1, daemon_version: "wrong-probe-version", build_time: "2000-01-01T00:00:00.000Z", harnesses: [{ id: "grok", version: "unknown", installed: false, auth_status: "unknown", quota: { state: "unknown" } }] }),
  });
  const finished = await blocked;
  expect(finished.result).toContain("harmless");
  expect(heartbeats).toBeGreaterThanOrEqual(2);
  await vi.waitFor(() => expect(store.listNodes()[0].capabilities_freshness).toBe("fresh"));
  expect(store.listNodes()[0]).toMatchObject({ daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time });
  expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ ok: true, ...BUILD_INFO });
  expect(JSON.stringify(store.listNodes()[0])).not.toContain(node.token);
  expect(JSON.stringify(store.auditLog(200))).not.toContain(node.token);
  shutdown.abort();
  await running.catch(() => undefined);
});

it("runs two jobs in parallel when config.concurrency is 2 (gh-91)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const j1 = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  const j2 = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  let inFlight = 0, maxInFlight = 0;
  const seen = new Set<string>();
  const executor = async (job: any) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); seen.add(job.id);
    // Hold each job open until both slots are occupied (or give up) — proves
    // overlap rather than relying on executor-vs-stagger timing.
    for (let i = 0; i < 400 && seen.size < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
    inFlight -= 1;
    return { status: "done" as const, result: `done:${job.id}` };
  };
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 60,
    executor, config: { workspaces: {}, concurrency: 2 },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  await vi.waitFor(() => expect(seen.size).toBe(2), { timeout: 10_000 });
  expect(maxInFlight).toBe(2);
  await vi.waitFor(() => {
    const jobs = store.nodeQuery("SELECT status FROM jobs WHERE type='node' AND target_node_id=?", [node.node_id]).map((j: any) => j.status);
    expect(jobs.length).toBe(2);
    expect(jobs.every((s: string) => s === "done")).toBe(true);
  }, { timeout: 10_000 });
  const caps = JSON.parse(store.listNodes()[0] ? (store as any).nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}" : "{}");
  expect(caps.max_concurrency).toBe(2);
  shutdown.abort();
  await running.catch(() => undefined);
});

it("isolates a crashed slot and tracks current_slots against in-flight jobs (gh-91)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const crash = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: { mode: "crash" } } });
  const ok = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: { mode: "ok" } } });
  const held = new Set<string>();
  let releaseHeld!: () => void;
  const gate = new Promise<void>(resolve => { releaseHeld = resolve; });
  const executor = async (job: any) => {
    const mode = job.node_spec.payload.mode;
    if (mode === "crash" || mode === "ok") { held.add(job.id); await gate; }
    if (mode === "crash") throw new Error("simulated worker crash");
    return { status: "done" as const, result: `done:${job.id}` };
  };
  const caps = () => JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}");
  const statusOf = (id: string) => store.nodeQuery("SELECT status FROM jobs WHERE id=?", [id])[0]?.status;
  const shutdown = new AbortController();
  let settled = false;
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 40,
    executor, config: { workspaces: {}, concurrency: 2 },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  }).finally(() => { settled = true; });
  // slots: both jobs held → attested current_slots is 2.
  await vi.waitFor(() => expect(held.size).toBe(2), { timeout: 10_000 });
  await vi.waitFor(() => expect(caps().current_slots).toBe(2), { timeout: 10_000 });
  expect(caps().max_concurrency).toBe(2);
  releaseHeld();
  // isolation: the crashed job fails, its sibling completes, the daemon lives.
  await vi.waitFor(() => {
    expect(statusOf(crash.id)).toBe("failed");
    expect(statusOf(ok.id)).toBe("done");
  }, { timeout: 10_000 });
  expect(settled).toBe(false);
  // The daemon keeps polling: a job submitted after the crash still runs.
  const after = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: { mode: "after" } } });
  await vi.waitFor(() => expect(statusOf(after.id)).toBe("done"), { timeout: 10_000 });
  // slots: back to 0 once nothing is in flight.
  await vi.waitFor(() => expect(caps().current_slots).toBe(0), { timeout: 10_000 });
  expect(settled).toBe(false);
  shutdown.abort();
  await running.catch(() => undefined);
});

it("clamps config.concurrency to the protocol cap of 8 (gh-91)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 60,
    executor: async () => ({ status: "done" as const, result: "x" }),
    config: { workspaces: {}, concurrency: 99 },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  await vi.waitFor(() => {
    const caps = JSON.parse((store as any).nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}");
    expect(caps.max_concurrency).toBe(8);
  }, { timeout: 10_000 });
  shutdown.abort();
  await running.catch(() => undefined);
});

it("profiles host capacity and re-attests when the recommendation materially shifts (gh-92)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const GiB = 1024 ** 3;
  const ampleStats = { cores: 8, totalmemBytes: 32 * GiB, freememBytes: 24 * GiB, loadavg1: 1, cgroupMemoryMaxBytes: null, cgroupMemoryCurrentBytes: null };
  let hostProfile = hostProfileFromStats(ampleStats);
  const caps = () => JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}");
  const statusOf = (id: string) => store.nodeQuery("SELECT status FROM jobs WHERE id=?", [id])[0]?.status;
  const shutdown = new AbortController();
  const seen = new Set<string>();
  let inFlight = 0, maxInFlight = 0;
  let releaseJobs!: () => void;
  const gate = new Promise<void>(resolve => { releaseJobs = resolve; });
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 40,
    executor: async (job: any) => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); seen.add(job.id);
      await gate;
      inFlight -= 1;
      return { status: "done" as const, result: `done:${job.id}` };
    },
    config: { workspaces: {} },
    hostProfile: () => hostProfile,
    probe: () => ({ protocol_version: 1, harnesses: [0, 1, 2].map((n) => ({ id: `h${n}`, installed: true, auth_status: "ready", quota: { state: "unknown" } })) }),
  });
  await vi.waitFor(() => expect(caps().max_concurrency).toBe(4), { timeout: 10_000 });
  expect(caps().host_profile).toMatchObject({
    cores: 8,
    totalmem_bytes: 32 * GiB,
    freemem_bytes: 24 * GiB,
    effective_totalmem_bytes: 32 * GiB,
    loadavg1: 1,
    recommended_concurrency: 4,
    concurrency_source: "host-profile",
  });

  // The recommendation is live worker capacity, not just a diagnostic: two
  // jobs overlap once the unpinned host profile recommends four slots.
  const j1 = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  const j2 = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  await vi.waitFor(() => expect(seen.size).toBe(2), { timeout: 10_000 });
  expect(maxInFlight).toBe(2);

  // A material pressure shift lowers the attestation, but lowering capacity
  // drains polling only — it must not kill jobs already in flight.
  hostProfile = hostProfileFromStats({ ...ampleStats, freememBytes: GiB, loadavg1: 64 });
  await vi.waitFor(() => expect(caps().max_concurrency).toBe(1), { timeout: 10_000 });
  expect(caps().host_profile.recommended_concurrency).toBe(1);
  expect(statusOf(j1.id)).toBe("running");
  expect(statusOf(j2.id)).toBe("running");
  releaseJobs();
  await vi.waitFor(() => {
    expect(statusOf(j1.id)).toBe("done");
    expect(statusOf(j2.id)).toBe("done");
  }, { timeout: 10_000 });

  // When pressure clears the next light re-check restores the attestation.
  hostProfile = hostProfileFromStats(ampleStats);
  await vi.waitFor(() => expect(caps().max_concurrency).toBe(4), { timeout: 10_000 });
  shutdown.abort();
  await running.catch(() => undefined);
});

it("re-authenticates when the server session expires instead of exiting (gh-110)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const shutdown = new AbortController();
  let settled = false;
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 60,
    executor: async () => ({ status: "done" as const, result: "x" }),
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  }).finally(() => { settled = true; });
  await vi.waitFor(() => expect(store.listNodes()[0].liveness).toBe("online"), { timeout: 10_000 });
  // Expire the server-side session: the next heartbeat/poll gets a 401.
  store.nodeQuery("UPDATE nodes SET session_expires_at=? WHERE id=?", [new Date(Date.now() - 1000).toISOString(), node.node_id]);
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(settled).toBe(false);
  // Work must still flow on the re-established session.
  await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });
  await vi.waitFor(() => {
    const statuses = store.nodeQuery("SELECT status FROM jobs WHERE type='node' AND target_node_id=?", [node.node_id]).map((j: any) => j.status);
    expect(statuses.length).toBe(1);
    expect(statuses[0]).toBe("done");
  }, { timeout: 15_000 });
  shutdown.abort();
  await running.catch(() => undefined);
});

it("retries session establishment instead of exiting on session-denied (gh-110)", async () => {
  const { path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const shutdown = new AbortController();
  let settled = false;
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 60,
    executor: async () => ({ status: "done" as const, result: "x" }),
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  }).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(settled).toBe(false);
  shutdown.abort();
  await running.catch(() => undefined);
});

it("backs off exponentially with jitter after repeated session denials (gh-280)", async () => {
  const { dir } = fixture();
  const presentedNodeIds: unknown[] = [];
  const userAgents: unknown[] = [];
  const denied = createServer((req, res) => {
    presentedNodeIds.push(req.headers["x-underwright-node-id"]);
    userAgents.push(req.headers["user-agent"]);
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
  });
  await new Promise<void>(resolve => denied.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { denied.close(() => resolve()); denied.closeAllConnections(); }));
  const port = (denied.address() as any).port;
  saveNodeCredential({ version: 1, url: `http://127.0.0.1:${port}`, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  cleanup.push(() => random.mockRestore());
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const shutdown = new AbortController();
  const waits: number[] = [];
  const running = runNode({
    dir,
    signal: shutdown.signal,
    executor: async () => ({ status: "done" as const, result: "x" }),
    probe: () => ({ protocol_version: 1, harnesses: [] }),
    sleep: async (ms: number) => {
      waits.push(ms);
      if (waits.length >= 7) shutdown.abort();
    },
  });
  await running.catch(() => undefined);
  expect(waits.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000]);
  expect(presentedNodeIds.length).toBeGreaterThanOrEqual(7);
  expect(presentedNodeIds).toContain("node-x");
  expect(userAgents).toContain(`underwright-node/${BUILD_INFO.version}`);
});

it("escapes node names on the dashboard and refuses credential-bearing inventory", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  const session = await store.startNodeSession(node.token);
  store.nodeQuery("UPDATE nodes SET name=? WHERE id=?", ["<script>xss</script>", node.node_id]);
  await store.nodeHeartbeat(node.token, session.session_id);
  expect((await store.putNodeCapabilities(node.token, session.session_id, 1, {
    protocol_version: 1, harnesses: [{ id: "uw_node_ab", version: "1", installed: true, auth_status: "ready", quota: { state: "available" } }],
  })).error).toBeTruthy();
  const html = renderDashboard(store.dashboard());
  expect(html).toContain("Nodes");
  expect(html).toContain("&lt;script&gt;xss&lt;/script&gt;");
  expect(html).not.toContain("<script>xss</script>");
  expect(html).not.toContain(node.token);
});

it("attests operation kinds and workspaces derived from config, not a partial inventory snapshot", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 60,
    executor: async () => ({ status: "done" as const, result: "x" }),
    config: {
      workspaces: { home: "/tmp", underwright: "/tmp" },
      scripts: { smoke: { executable: "echo" } },
      harnesses: { codex: { executable: "true" } },
      // Partial snapshot with no operational arrays — must not blank the attestation.
      inventory: { harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "unknown" } }] },
    },
  });
  await vi.waitFor(() => {
    const caps = JSON.parse((store as any).nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}");
    expect(caps.supported_operation_kinds).toEqual(["run-script", "launch-agent"]);
    expect(caps.approved_workspace_ids.sort()).toEqual(["home", "underwright"]);
    expect(caps.harnesses[0].auth_status).toBe("ready");
  }, { timeout: 10_000 });
  shutdown.abort();
  await running.catch(() => undefined);
});

it("emits session.reauth with a source on every session-reset path (gh-333)", async () => {
  const { dir } = fixture();
  // Stub plane: session establishes, every loop endpoint denies with 401 —
  // heartbeat, capabilities, and poll each hit their reset path.
  // The first 401 aborts the session and cancels the other in-flight calls,
  // so a real socket answers only whichever request wins the race (heartbeat
  // on this host). Hold the three loop replies and resolve them together.
  const pending: Array<(value: unknown) => void> = [];
  const response = (status: number, body: unknown) => ({
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
  vi.stubGlobal("fetch", (url: string, init?: { signal?: AbortSignal }) => {
    const path = new URL(url).pathname;
    if (path === "/nodes/v1/session") return Promise.resolve(response(200, { session_id: "s1", policy: {} }));
    if (path !== "/nodes/v1/heartbeat" && path !== "/nodes/v1/capabilities" && path !== "/nodes/v1/poll")
      return Promise.resolve(response(401, { error: "session dead" }));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener("abort", onAbort, { once: true });
      pending.push(value => { init?.signal?.removeEventListener("abort", onAbort); resolve(value); });
      if (pending.length < 3) return;
      const wave = pending.splice(0, pending.length);
      const denied = response(401, { error: "session dead" });
      for (const resolveOne of wave) resolveOne(denied);
    });
  });
  cleanup.push(() => vi.unstubAllGlobals());
  const url = "http://127.0.0.1:9";
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 30,
    executor: async () => ({ status: "done" as const, result: "x" }),
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  const telFile = join(dir, "telemetry.jsonl");
  const sources = () => existsSync(telFile)
    ? new Set(readFileSync(telFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(l => l.name === "session.reauth").map(l => l.source))
    : new Set<unknown>();
  await vi.waitFor(() => {
    const s = sources();
    for (const src of ["heartbeat", "capabilities", "poll"]) expect(s.has(src)).toBe(true);
  }, { timeout: 15_000 });
  shutdown.abort();
  await running.catch(() => undefined);
  // A session reset cancels in-flight backoff sleeps — that fallout must not
  // be logged as a loop.exit fault.
  const lines = readFileSync(telFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
  expect(lines.filter(l => l.name === "loop.exit" && /cancel|abort/i.test(String(l.error)))).toHaveLength(0);
});

it("emits session.reauth source=renew when the lease renewal is denied (gh-333)", async () => {
  const { dir } = fixture();
  let renewCalls = 0;
  const plane = createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => {
      if (req.url === "/nodes/v1/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_id: "s1", policy: {} }));
        return;
      }
      if (req.url === "/nodes/v1/poll") {
        renewCalls === 0
          ? res.writeHead(200).end(JSON.stringify({
              id: "job-1", attempt_id: "att-1", task_id: "t-1", lease_token: "lt",
              lease_expires: new Date(Date.now() + 600_000).toISOString(),
              node_spec: { version: 1, kind: "run-script", payload: {} },
            }))
          : res.writeHead(204).end();
        renewCalls += 1;
        return;
      }
      if (req.url?.endsWith("/renew")) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "lease lost" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>(r => plane.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>(r => { plane.close(() => r()); plane.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(plane.address() as any).port}`;
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const childAborted = vi.fn();
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 60_000, capabilitiesMs: 60_000, renewMs: 30,
    executor: async (_job: any, signal?: AbortSignal) => {
      await new Promise<void>(resolve => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      childAborted();
      return { status: "failed" as const, result: "aborted" };
    },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  await vi.waitFor(() => expect(childAborted).toHaveBeenCalled(), { timeout: 15_000 });
  shutdown.abort();
  await running.catch(() => undefined);
  const telFile = join(dir, "telemetry.jsonl");
  const lines = readFileSync(telFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
  expect(lines.some(l => l.name === "session.reauth" && l.source === "renew" && l.status === 409)).toBe(true);
});

it("drops only host_profile for a mixed-version control plane that accepts smoke (gh-92)", async () => {
  const { dir } = fixture();
  const accepted: any[] = [];
  const plane = createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      if (req.url === "/nodes/v1/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_id: "s1", policy: {} }));
        return;
      }
      if (req.url === "/nodes/v1/capabilities") {
        if (json.inventory?.host_profile) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid inventory" }));
          return;
        }
        accepted.push(json.inventory);
      }
      if (req.url === "/nodes/v1/poll") {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>(r => plane.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>(r => { plane.close(() => r()); plane.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(plane.address() as any).port}`;
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const GiB = 1024 ** 3;
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 60_000, capabilitiesMs: 60_000,
    executor: async () => ({ status: "done" as const, result: "x" }),
    hostProfile: () => hostProfileFromStats({ cores: 8, totalmemBytes: 32 * GiB, freememBytes: 24 * GiB, loadavg1: 1 }),
    probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", smoke: { ok: true, at: "x" } }] }),
  });
  await vi.waitFor(() => expect(accepted.length).toBeGreaterThan(0), { timeout: 10_000 });
  expect(accepted[0].host_profile).toBeUndefined();
  expect(accepted[0].max_concurrency).toBe(2);
  expect(accepted[0].harnesses[0].smoke).toMatchObject({ ok: true });
  shutdown.abort();
  await running.catch(() => undefined);
});

it("carries harness smoke results to the board and falls back for servers that reject the field (gh-288)", async () => {
  const { store, path, dir } = fixture();
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  let smoke: any = { ok: false, at: "2026-11-29T01:00:00.000Z", kind: "config", detail: "exited 0 but did not write uw-smoke.txt" };
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 60,
    executor: async () => ({ status: "done" as const, result: "x" }),
    config: { workspaces: {} },
    probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", smoke }] }),
  });
  await vi.waitFor(() => {
    const h = store.listNodes()[0]?.harnesses?.find((x: any) => x.id === "claude");
    expect(h?.smoke).toMatchObject({ ok: false, kind: "config" });
  }, { timeout: 10_000 });
  const claude = store.board().providers.find((p: any) => p.id === "claude");
  expect(claude).toMatchObject({ ready: 0, smoke_failed: 1 });
  expect(claude.issues[0]).toMatchObject({ kind: "config" });
  // A shape this server's strict schema rejects (stand-in for a pre-gh-288
  // server) → the daemon re-sends without smoke rather than going stale.
  smoke = { ok: true, at: "x", future_field: 1 };
  await vi.waitFor(() => {
    const h = store.listNodes()[0]?.harnesses?.find((x: any) => x.id === "claude");
    expect(h).toBeDefined();
    expect(h.smoke).toBeUndefined();
  }, { timeout: 10_000 });
  shutdown.abort();
  await running.catch(() => undefined);
});
