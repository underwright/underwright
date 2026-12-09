// gh-436: Metewright capacity evidence overlays dispatch as an advisory gate,
// while sanitized execution failures flow back as schema-shaped observations.
import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { mergeObservedQuota } from "../src/node-dispatch.js";
import {
  buildMetewrightFailureObservation,
  postMetewrightFailure,
  getMetewrightCapacityConfig,
  mergeMetewrightQuota,
  metewrightAdapterState,
  metewrightFailureClass,
  pollMetewrightOnce,
  resetMetewrightAdapter,
  updateMetewrightStatus,
  type MetewrightCapacityConfig,
} from "../src/metewright.js";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
afterEach(() => {
  resetMetewrightAdapter();
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const future = (ms: number) => new Date(Date.now() + ms).toISOString();
const past = (ms: number) => new Date(Date.now() - ms).toISOString();

function config(over: Record<string, unknown> = {}): MetewrightCapacityConfig {
  return {
    enabled: true,
    url: "http://metewright.test",
    read_token_env: "METEWRIGHT_READ_TOKEN",
    write_token_env: "METEWRIGHT_WRITE_TOKEN",
    timeout_ms: 750,
    refresh_seconds: 30,
    cache_max_age_ms: 90_000,
    seats: { codex: [{ provider: "codex", account: "work", seat: "primary" }] },
    ...over,
  } as MetewrightCapacityConfig;
}

function statusRow(state: string, over: Record<string, unknown> = {}) {
  return {
    identity: { provider: "codex", account: "work", seat: "primary" },
    state,
    reset_at: state === "exhausted" ? future(3_600_000) : null,
    latest_observed_at: new Date().toISOString(),
    freshness: { fresh: true, stale_after: future(60_000) },
    ...over,
  };
}

function statusDoc(rows: unknown[]) {
  return { schema_version: "metewright.status.v1", generated_at: new Date().toISOString(), seats: rows };
}

const caps = {
  protocol_version: 1,
  max_concurrency: 1,
  supported_operation_kinds: ["launch-agent"],
  harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } }],
};

it("fresh exhausted Metewright evidence closes the existing quota gate and fresh available evidence restores it", () => {
  const cfg = config();
  updateMetewrightStatus(statusDoc([statusRow("exhausted")]));
  let merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  expect(merged.harnesses[0].quota.state).toBe("exhausted");
  expect(merged.harnesses[0].quota.resets_at).toBeTruthy();

  updateMetewrightStatus(statusDoc([statusRow("available", { latest_observed_at: future(1) })]));
  merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  expect(merged.harnesses[0].quota.state).toBe("available");
  expect(merged.harnesses[0].quota.resets_at).toBeUndefined();
});

it("stale rows and Metewright unavailability are degraded mode: they leave readiness unchanged", async () => {
  const cfg = config();
  updateMetewrightStatus(statusDoc([statusRow("exhausted", { freshness: { fresh: false, stale_after: past(1) } })]));
  let merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  expect(merged.harnesses[0].quota.state).toBe("available");

  resetMetewrightAdapter();
  const state = await pollMetewrightOnce(cfg, {}, async () => { throw new Error("connection refused"); });
  expect(state.reachable).toBe(false);
  expect(state.degraded_reason).toContain("connection refused");
  merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  expect(merged.harnesses[0].quota.state).toBe("available");
});

it("older positive Metewright evidence does not erase a newer local failure mark", () => {
  const cfg = config();
  const localObservedAt = new Date().toISOString();
  const locallyMarked = mergeObservedQuota(JSON.stringify(caps), new Map([
    ["codex", { state: "exhausted", resets_at: future(3_600_000), observed_at: localObservedAt }],
  ]));
  updateMetewrightStatus(statusDoc([statusRow("available", { latest_observed_at: past(1_000) })]));
  const merged = JSON.parse(mergeMetewrightQuota(locallyMarked, cfg));
  expect(merged.harnesses[0].quota.state).toBe("exhausted");
});

it("mixed exhausted and unknown seats stay degraded instead of hard-stopping a multi-seat harness", () => {
  const cfg = config({ seats: { codex: [
    { provider: "codex", account: "work", seat: "primary" },
    { provider: "codex", account: "work", seat: "secondary" },
  ] } });
  updateMetewrightStatus(statusDoc([
    statusRow("exhausted"),
    statusRow("unknown", { identity: { provider: "codex", account: "work", seat: "secondary" }, reset_at: null }),
  ]));
  const merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  expect(merged.harnesses[0].quota.state).toBe("available");
});

it("reset passage makes an exhausted status non-blocking instead of inventing positive evidence", () => {
  const cfg = config();
  updateMetewrightStatus(statusDoc([
    statusRow("exhausted", { reset_at: past(1_000) }),
  ]));
  const merged = JSON.parse(mergeMetewrightQuota(JSON.stringify(caps), cfg));
  // Metewright derives unknown once reset has passed; even if an exhausted row
  // is replayed, the adapter must not extend the block beyond reset_at.
  expect(merged.harnesses[0].quota.resets_at).toBeUndefined();
  expect(merged.harnesses[0].quota.state).toBe("available");
});

it("failure taxonomy separates provider 429s from subscription quota exhaustion", () => {
  expect(metewrightFailureClass("HTTP 429 too many requests", "rate_limit")).toBe("rate_limited");
  expect(metewrightFailureClass("rate limit exceeded; resets in 10 minutes", "rate_limit")).toBe("rate_limited");
  expect(metewrightFailureClass("hit your 5-hour limit; resets at 8pm", "rate_limit")).toBe("quota_exhausted");
  expect(metewrightFailureClass("payment required insufficient_quota", "billing")).toBe("billing_or_credits");
  expect(metewrightFailureClass("401 unauthorized", "auth")).toBe("auth_expired");
});

it("does not export unclassified wastebasket failures as capacity evidence", async () => {
  let calls = 0;
  const result = await postMetewrightFailure({
    provider: "codex", result: "tests failed: expected true to be false", kind: "other", job_id: "job-noise",
  }, config(), {}, async () => { calls++; throw new Error("must not fetch"); });
  expect(result).toMatchObject({ posted: false, error: "no_capacity_classification" });
  expect(calls).toBe(0);
});

it("builds a schema-shaped sanitized failure observation with stable retry identity", () => {
  const observation = buildMetewrightFailureObservation({
    provider: "codex",
    seat: "primary",
    node: "minipc",
    result: "HTTP 429 Bearer abcdef123456789 /home/alan/private user@example.com",
    kind: "rate_limit",
    reset_at: future(30_000),
    job_id: "job-123",
    attempt_id: "attempt-456",
  }, config());
  expect(observation.schema_version).toBe("metewright.observation.v1");
  expect(observation.idempotency_key).toBe("underwright/failure/job-123/attempt-456");
  const identity = observation.identity as any;
  expect(identity).toMatchObject({ provider: "codex", account: "work", seat: "primary", observer: { node: "minipc", harness: "codex" } });
  const signal = observation.signal as any;
  expect(signal.type).toBe("failure_observation");
  expect(signal.window).toBeNull();
  expect(signal.facts.class).toBe("rate_limited");
  expect(signal.facts.redacted_excerpt).toBe("http-429-or-rate-limit");
  expect(signal.facts.redacted_excerpt).not.toContain("abcdef123456789");
  expect(signal.facts.redacted_excerpt).not.toContain("/home/alan");
  expect(signal.facts.redacted_excerpt).not.toContain("user@example.com");
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function dispatchFixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-metewright-dispatch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const policy = {
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["codex"] },
    capacity: { metewright: {
      enabled: true, url: "http://metewright.invalid", refresh_seconds: 30,
      seats: { codex: [{ provider: "codex", account: "work", seat: "primary" }] },
    } },
  };
  writeFileSync(join(dir, "policy.json"), JSON.stringify(policy));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return { store, dir };
}

async function enrolledCodexNode(store: any) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "minipc", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, caps);
  return { ...issued, session };
}

it("pull-through dispatch starves on fresh exhausted Metewright evidence and recovers on fresh available evidence", async () => {
  const { store } = dispatchFixture();
  const node = await enrolledCodexNode(store);
  const task = await store.createTask({ title: "capacity-gated", estimate: "M", ac_ids: ["ac-1"] });

  updateMetewrightStatus(statusDoc([statusRow("exhausted")]));
  const empty = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(empty.empty).toBe(true);
  // gh-566: the exhausted seat carries reset_at — a return ETA — so the task
  // parks in dispatch_deferrals until that reset instead of bare-skipping.
  expect(empty.match.skipped.deferred_seat_return).toBe(1);

  updateMetewrightStatus(statusDoc([statusRow("available", { latest_observed_at: future(1) })]));
  store.lastDispatchAttempt.clear(); // test the second placement immediately; production keeps the throttle
  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.empty).toBeUndefined();
  expect(leased.task_id).toBe(task.id);
  expect(leased.node_spec.payload.harness).toBe("codex");
});

it("a failed job posts a sanitized Metewright failure observation without changing completion semantics", async () => {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => {
      bodies.push({ url: req.url, authorization: req.headers.authorization, json: JSON.parse(body || "{}") });
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), "uw-metewright-export-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(dir, "policy.json"), JSON.stringify({
    capacity: { metewright: {
      enabled: true, url: `http://127.0.0.1:${port}`, timeout_ms: 1000,
      seats: { codex: [{ provider: "codex", account: "work", seat: "primary" }] },
    } },
  }));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  process.env.METEWRIGHT_WRITE_TOKEN = "test-write-token";
  cleanup.push(() => { delete process.env.METEWRIGHT_WRITE_TOKEN; });
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());

  const job = store.submitJob({ agent_id: "uw-watch", type: "agent", agent: {
    harness: "codex", executable: "codex", args: [], prompt: "x", env: { UW_SEAT: "primary" },
  } } as any);
  const started = store.nextJob("uw-runner");
  const finished = store.finishJob(job.id, "failed", "HTTP 429 too many requests", "uw-runner", started.lease_token);
  expect(finished?.error).toBeUndefined();

  const deadline = Date.now() + 2_000;
  while (!bodies.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  expect(bodies.length).toBe(1);
  const post = bodies[0];
  expect(post.url).toBe("/v1/observations");
  expect(post.authorization).toBe("Bearer test-write-token");
  expect(post.json.schema_version).toBe("metewright.observation.v1");
  expect(post.json.idempotency_key).toBe(`underwright/failure/${job.id}/final`);
  expect(post.json.identity).toMatchObject({ provider: "codex", account: "work", seat: "primary" });
  expect(post.json.signal.facts.class).toBe("rate_limited");
  expect(post.json.signal.facts.redacted_excerpt).not.toContain("prompt");
});

it("wrong status schema versions are rejected as degraded evidence", () => {
  expect(() => updateMetewrightStatus({ schema_version: "metewright.status.v0", seats: [] })).toThrow(/schema_version/);
});

it("missing/disabled configuration is inert rather than a dispatch dependency", () => {
  expect(getMetewrightCapacityConfig({ dod: {}, enforcement: "observe" } as any)).toBeNull();
  expect(metewrightAdapterState().degraded_reason).toBe("not_configured");
});
