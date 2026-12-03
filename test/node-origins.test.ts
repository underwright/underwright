// gh-271: ordered control-plane origin list, rotate-on-failure, no crash-loop,
// and credential continuity across two `serve` processes on one shared store.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { nodeOrigins, readNodeCredential, saveNodeCredential, setNodeOrigins } from "../src/node-client.js";
import { ORIGIN_BACKOFF_MAX_MS, OriginPool, parseOrigins, splitOrigins } from "../src/node-origins.js";
import { runNode } from "../src/node-run.js";
import { serveHttp } from "../src/server.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanup.splice(0).reverse()) await f(); });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const ident = (v: string) => new URL(v).origin;
const closeServer = (s: Server) => new Promise<void>(resolve => { s.close(() => resolve()); s.closeAllConnections(); });

function tempDir(prefix = "uw-node-origins-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function enrolled(store: any) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "desktop", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: [] }, "admin");
  return store.exchangeNodeEnrollment(e.id, secret);
}
/** An origin nothing listens on (bound then closed). */
async function deadOrigin() {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as any).port;
  await closeServer(s);
  return `http://127.0.0.1:${port}`;
}
/** A standby: answers every request 503 and counts them. */
async function standbyOrigin() {
  const hits = { n: 0 };
  const s = createServer((_req, res) => { hits.n++; res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":"standby"}'); });
  await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()));
  cleanup.push(() => closeServer(s));
  return { url: `http://127.0.0.1:${(s.address() as any).port}`, hits };
}
async function serve(path: string) {
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  let closed = false;
  const close = () => closed ? Promise.resolve() : (closed = true, closeServer(http));
  cleanup.push(close);
  return { url: `http://127.0.0.1:${(http.address() as any).port}`, close };
}
const quiet = () => { vi.spyOn(console, "error").mockImplementation(() => undefined); };

// ---------------------------------------------------------------- ac-origin-list

it("parses an ordered, de-duplicated origin list from comma/space/array input", () => {
  expect(splitOrigins("http://a:1, http://b:2  http://c:3")).toEqual(["http://a:1", "http://b:2", "http://c:3"]);
  expect(parseOrigins(["http://a:1/", "http://b:2,http://a:1"], ident)).toEqual(["http://a:1", "http://b:2"]);
  expect(() => parseOrigins("", ident)).toThrow(/at least one/);
  expect(() => parseOrigins(Array.from({ length: 9 }, (_v, i) => `http://h${i}:1`), ident)).toThrow(/at most 8/);
});

it("keeps a pre-gh-271 single-url credential working unchanged and lets overrides win", () => {
  const dir = tempDir();
  const legacy = { version: 1 as const, url: "https://cp.example", node_id: "n1", token: "uw_node_" + "a".repeat(64), expires_at: new Date(Date.now() + 3600e3).toISOString(), insecure_transport: false };
  saveNodeCredential(legacy, dir);
  const cred = readNodeCredential(dir);
  expect(cred.urls).toBeUndefined();
  expect(nodeOrigins(cred)).toEqual(["https://cp.example"]);
  expect(nodeOrigins(cred, "https://b.example,https://c.example")).toEqual(["https://b.example", "https://c.example"]);
  expect(nodeOrigins(cred, "  ")).toEqual(["https://cp.example"]); // blank env = no override
  // An HTTPS-enrolled node cannot be pointed at plain HTTP by an override.
  expect(() => nodeOrigins(cred, "http://b.example")).toThrow(/HTTPS required/);
  // Persisting a list keeps url as the primary and the same token: no re-enrollment.
  expect(setNodeOrigins(["https://a.example", "https://b.example"], dir)).toEqual(["https://a.example", "https://b.example"]);
  const updated = readNodeCredential(dir);
  expect(updated).toMatchObject({ url: "https://a.example", urls: ["https://a.example", "https://b.example"], token: legacy.token, node_id: "n1" });
  // Going back to one origin drops `urls` so older daemons read an identical file shape.
  setNodeOrigins("https://only.example", dir);
  expect(readNodeCredential(dir).urls).toBeUndefined();
  expect(readNodeCredential(dir).url).toBe("https://only.example");
});

// ---------------------------------------------------------- ac-failover-no-crashloop

it("rotates on failure, sticks on success, and ignores stale failures from other loops", () => {
  const rotations: string[] = [];
  const pool = new OriginPool(["http://a", "http://b", "http://c"], { random: () => 0, onRotate: i => rotations.push(`${i.from}->${i.to}`) });
  expect(pool.current()).toBe("http://a");
  expect(pool.fail("http://a")).toBe(100); // untried origins left: short jitter
  expect(pool.current()).toBe("http://b");
  pool.fail("http://a"); // a second loop reporting the same dead origin: no double rotation
  expect(pool.current()).toBe("http://b");
  pool.ok("http://b");
  expect(pool.failureCount).toBe(0);
  expect(pool.current()).toBe("http://b");
  expect(rotations).toEqual(["http://a->http://b"]);
});

it("backs off exponentially with jitter once every origin is down, capped and never giving up", () => {
  let r = 0;
  const pool = new OriginPool(["http://a", "http://b"], { random: () => r });
  const delays: number[] = [];
  for (let i = 0; i < 40; i++) delays.push(pool.fail(pool.current()));
  expect(delays[0]).toBeLessThan(1000);                 // first rotation: try b quickly
  expect(delays[1]).toBeGreaterThanOrEqual(500);         // all down: cycle 1 base 1s * [0.5,1)
  expect(delays[3]).toBeGreaterThan(delays[1]);           // grows
  expect(Math.max(...delays)).toBeLessThanOrEqual(ORIGIN_BACKOFF_MAX_MS);
  expect(pool.failureCount).toBe(40);
  r = 0.999;
  const hi = pool.delayMs();
  r = 0;
  const lo = pool.delayMs();
  expect(hi).toBeGreaterThan(lo);                          // jitter spreads the fleet
});

it("stays up and keeps retrying when every origin is down (no crash-loop)", async () => {
  quiet();
  const dir = tempDir();
  const a = await deadOrigin(), b = await deadOrigin();
  saveNodeCredential({ version: 1, url: a, urls: [a, b], node_id: "n1", token: "uw_node_" + "b".repeat(64), expires_at: new Date(Date.now() + 3600e3).toISOString(), insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const waits: number[] = [];
  const running = runNode({
    dir, signal: shutdown.signal, random: () => 0,
    sleep: async (ms: number) => { waits.push(ms); if (waits.length >= 12) shutdown.abort(); },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  await expect(running).resolves.toBeUndefined(); // returned only because we aborted it
  expect(waits.length).toBeGreaterThanOrEqual(12);
  expect(waits.every(ms => ms > 0 && ms <= ORIGIN_BACKOFF_MAX_MS)).toBe(true);
  expect(waits.at(-1)!).toBeGreaterThan(waits[0]); // backing off, not hot-looping
});

it("rotates past a 503 standby to the serving origin", async () => {
  quiet();
  const dir = tempDir();
  const storePath = join(tempDir(), "store.db");
  const store: any = new SqliteStore(storePath);
  cleanup.push(() => store.close());
  const standby = await standbyOrigin();
  const live = await serve(storePath);
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url: standby.url, urls: [standby.url, live.url], node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 40, probe: () => ({ protocol_version: 1, harnesses: [] }) });
  await vi.waitFor(() => expect(store.listNodes()[0].liveness).toBe("online"), { timeout: 10_000 });
  expect(standby.hits.n).toBeGreaterThanOrEqual(1);
  shutdown.abort();
  await running;
});

// --------------------------------------------------------- ac-credential-continuity

it("keeps the same token, session and in-flight job lease when the first serve process dies", async () => {
  quiet();
  const dir = tempDir();
  const storePath = join(tempDir(), "store.db");
  const store: any = new SqliteStore(storePath);
  cleanup.push(() => store.close());
  const first = await serve(storePath);
  const second = await serve(storePath);
  const node = await enrolled(store);
  saveNodeCredential({ version: 1, url: first.url, urls: [first.url, second.url], node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const before = readNodeCredential(dir);
  const job = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: {} } });

  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let started = false;
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 60, renewMs: 50,
    executor: async () => { started = true; await gate; return { status: "done" as const, result: "finished-after-failover" }; },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  await vi.waitFor(() => expect(started).toBe(true), { timeout: 10_000 });
  const leaseBefore = store.nodeQuery("SELECT lease_token, attempt_id FROM jobs WHERE id=?", [job.id ?? job.job_id])[0]
    ?? store.nodeQuery("SELECT lease_token, attempt_id FROM jobs WHERE type='node' AND target_node_id=?", [node.node_id])[0];

  await first.close(); // the "leader" dies mid-job
  const seenAfterKill = store.listNodes()[0].last_heartbeat_at ?? store.listNodes()[0].last_seen_at;
  // Heartbeats and renews keep flowing through the second process.
  await vi.waitFor(() => {
    const row = store.listNodes()[0];
    expect(row.liveness).toBe("online");
    expect(row.last_heartbeat_at ?? row.last_seen_at).not.toBe(seenAfterKill);
  }, { timeout: 10_000 });
  release();
  await vi.waitFor(() => {
    const rows = store.nodeQuery("SELECT status, lease_token, attempt_id FROM jobs WHERE type='node' AND target_node_id=?", [node.node_id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("done");
    expect(rows[0].attempt_id).toBe(leaseBefore.attempt_id); // same attempt: no re-lease / replay
  }, { timeout: 15_000 });
  // No re-enrollment: one node, credential file untouched, token still active.
  expect(store.listNodes()).toHaveLength(1);
  expect(readNodeCredential(dir)).toEqual(before);
  expect(store.listNodes()[0].liveness).not.toBe("revoked");
  shutdown.abort();
  await running;
}, 30_000);

it("rejects a revoked token on every origin sharing the store", async () => {
  const storePath = join(tempDir(), "store.db");
  const store: any = new SqliteStore(storePath);
  cleanup.push(() => store.close());
  const a = await serve(storePath), b = await serve(storePath);
  const node = await enrolled(store);
  const session = (url: string, token: string) => fetch(url + "/nodes/v1/session", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: '{"version":1}' }).then(r => r.status);
  expect(await session(a.url, node.token)).toBe(200);
  expect(await session(b.url, node.token)).toBe(200);
  expect(await session(b.url, "uw_node_" + "0".repeat(64))).toBe(401);
  await store.revokeNode(node.node_id, "admin");
  expect(await session(a.url, node.token)).toBe(401);
  expect(await session(b.url, node.token)).toBe(401);
});
