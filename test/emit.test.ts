// gh-305: event taxonomy extension + external automation ingestion surface.
// Store contract on SQLite always and on Postgres when
// UNDERWRIGHT_TEST_DATABASE_URL points at a dedicated test database; plus the
// POST /emit HTTP surface, the CLI parser, and the docs example.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { handleEmitHttp } from "../src/server.js";
import { EMIT_ACTIONS, emitEndpoint, normalizeEmitInput, parseEmitArgs, postEmit } from "../src/emit.js";
import { outboxEventType } from "../src/outbox.js";
import type { IStore } from "../src/istore.js";

const NO_POLICY = "/tmp/uw-emit-no-policy.json";

type Backend = { name: string; open: () => Promise<IStore> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-emit-${process.pid}-${randomUUID().slice(0, 6)}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db);
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const { PgStore } = await import("../src/pstore.js");
    return PgStore.connect(PG_URL);
  },
});

async function outboxOf(store: IStore, taskId: string, type: string) {
  const page = await store.listOutboxEvents({ after: 0, limit: 500, types: [type] });
  return page.events.filter(e => e.task_id === taskId);
}

describe.each(backends)("emitEvent contract ($name)", (backend) => {
  let store: IStore;
  beforeEach(async () => { process.env.UNDERWRIGHT_POLICY = NO_POLICY; store = await backend.open(); });
  afterEach(async () => { await store.close(); });

  it("emitting-with-the-same-idempotency-key-twice produces exactly one event", async () => {
    const t = await store.createTask({ title: "emit idem" });
    const key = `deploy-${randomUUID()}`;
    const args = { task_id: t.id, action: "pr_opened", actor: "gha", idempotency_key: key, payload: { pr_number: 42, commit_sha: "abc1234" } };
    const first: any = await store.emitEvent(args);
    expect(first.duplicate).toBe(false);
    expect(first.event).toMatchObject({ idempotency_key: key, task_id: t.id, action: "pr_opened", payload: { pr_number: 42 } });
    const second: any = await store.emitEvent(args);
    expect(second.duplicate).toBe(true);
    expect(second.payload_mismatch).toBeUndefined();
    expect(second.event.created_at).toBe(first.event.created_at);
    // Duplicate with a different payload is still a no-op success, flagged.
    const third: any = await store.emitEvent({ ...args, payload: { pr_number: 43 } });
    expect(third).toMatchObject({ duplicate: true, payload_mismatch: true });
    expect(third.event.payload.pr_number).toBe(42);
    // Exactly one emitted row and exactly one canonical outbox event.
    expect(await store.listEmittedEvents(t.id)).toHaveLength(1);
    const evs = await outboxOf(store, t.id, "task.pr_opened");
    expect(evs).toHaveLength(1);
    expect(evs[0].payload).toMatchObject({ action: "pr_opened", pr_number: 42, idempotency_key: key, emitted: true });
    // Concurrent duplicates also collapse to one event.
    const key2 = `race-${randomUUID()}`;
    const race = await Promise.all([1, 2, 3, 4].map(() => store.emitEvent({ ...args, action: "handoff", payload: { to_agent: "b" }, idempotency_key: key2 })));
    expect(race.filter((r: any) => r.duplicate === false)).toHaveLength(1);
    expect(await outboxOf(store, t.id, "task.handoff")).toHaveLength(1);
  });

  it("validation-events-can-reference-evidence-records", async () => {
    const t = await store.createTask({ title: "emit evidence", ac_ids: ["a"] });
    const ev: any = await store.reportEvidence({ task_id: t.id, agent_id: "ci", kind: "test_run", command: "npm test", exit_code: 0, output: "ok", ac_ids: ["a"] });
    const r: any = await store.emitEvent({
      task_id: t.id, action: "validation_passed", actor: "ci", idempotency_key: `v-${randomUUID()}`,
      payload: { validation_command: "npm test", result: "666 passed", evidence_id: ev.id, evidence_url: "https://github.com/o/r/actions/runs/1" },
    });
    expect(r.duplicate).toBe(false);
    expect(r.event.payload).toMatchObject({ evidence_id: ev.id, validation_command: "npm test", result: "666 passed" });
    // The referenced record resolves through get_evidence.
    expect((await store.getEvidence(t.id)).map((e: any) => e.id)).toContain(r.event.payload.evidence_id);
    const out = await outboxOf(store, t.id, "task.validation_passed");
    expect(out).toHaveLength(1);
    expect(out[0].payload.evidence_id).toBe(ev.id);
    // Dangling or cross-task evidence references are refused and write nothing.
    expect(((await store.emitEvent({ task_id: t.id, action: "validation_failed", payload: { evidence_id: "ev-nope" } })) as any).error).toMatch(/evidence ev-nope not found/);
    const other = await store.createTask({ title: "other" });
    expect(((await store.emitEvent({ task_id: other.id, action: "validation_started", payload: { evidence_id: ev.id } })) as any).error).toMatch(/belongs to task/);
    expect(await store.listEmittedEvents(other.id)).toHaveLength(0);
  });

  it("rejects unknown actions, bad payloads and missing tasks", async () => {
    const t = await store.createTask({ title: "emit invalid" });
    expect(((await store.emitEvent({ task_id: t.id, action: "progress" })) as any).error).toMatch(/unknown action/);
    expect(((await store.emitEvent({ task_id: t.id, action: "pr_merged", payload: { pr_number: 1 } })) as any).error).toMatch(/commit_sha/);
    expect(((await store.emitEvent({ task_id: t.id, action: "blocked", payload: { spam: "x" } })) as any).error).toMatch(/invalid blocked payload/);
    expect(((await store.emitEvent({ task_id: "no-such-task", action: "blocked" })) as any).error).toMatch(/task no-such-task not found/);
    expect(await store.listEmittedEvents(t.id)).toHaveLength(0);
  });
});

describe("taxonomy", () => {
  it("every emit action maps to a canonical outbox event type", () => {
    for (const a of EMIT_ACTIONS) expect(outboxEventType("task", a)).toMatch(/^task\./);
    expect(outboxEventType("task", "validation_passed")).toBe("task.validation_passed");
    expect(outboxEventType("task", "pr_merged")).toBe("task.pr_merged");
  });
  it("normalizes and generates a key when absent", () => {
    const n: any = normalizeEmitInput({ task_id: " t ", action: "unblocked" });
    expect(n).toMatchObject({ task_id: "t", actor: "automation", payload: {} });
    expect(n.idempotency_key).toMatch(/^emit-/);
  });
});

describe("POST /emit", () => {
  let store: SqliteStore; let server: Server; let base: string;
  const TOKEN = "s3cret";
  beforeEach(async () => {
    process.env.UNDERWRIGHT_POLICY = NO_POLICY;
    store = (await backends[0].open()) as SqliteStore;
    server = createServer((req, res) => { void handleEmitHttp(store, req, res, TOKEN); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterEach(async () => { await new Promise(r => server.close(r)); store.close(); });

  it("requires the bearer token, dedupes on idempotency_key, and validates", async () => {
    const t = store.createTask({ title: "http emit" }) as any;
    const body = { task_id: t.id, action: "validation_started", idempotency_key: "run-1-attempt-1", payload: { validation_command: "npm test" } };
    const post = (b: unknown, auth: string | null = `Bearer ${TOKEN}`, headers: Record<string, string> = {}) => fetch(`${base}/emit`, {
      method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}), ...headers }, body: typeof b === "string" ? b : JSON.stringify(b),
    });
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, "Bearer wrong")).status).toBe(401);
    const r1 = await post(body); expect(r1.status).toBe(201);
    const r2 = await post(body); expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ duplicate: true });
    // Idempotency-Key header works when the body omits the key.
    const h1 = await post({ ...body, idempotency_key: undefined, action: "validation_failed" }, `Bearer ${TOKEN}`, { "idempotency-key": "hdr-1" });
    const h2 = await post({ ...body, idempotency_key: undefined, action: "validation_failed" }, `Bearer ${TOKEN}`, { "idempotency-key": "hdr-1" });
    expect([h1.status, h2.status]).toEqual([201, 200]);
    expect(store.listEmittedEvents(t.id)).toHaveLength(2);
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ ...body, action: "nope", idempotency_key: "x" })).status).toBe(400);
    expect((await post({ ...body, task_id: "missing", idempotency_key: "y" })).status).toBe(404);
    expect((await fetch(`${base}/emit`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    // The CLI's remote path talks to the same endpoint.
    const cli = parseEmitArgs(["pr_merged", "--task", t.id, "--pr", "7", "--sha", "deadbee", "--key", "merge-7"]) as any;
    const viaCli = await postEmit(`${base}/mcp`, TOKEN, cli);
    expect(viaCli.status).toBe(201);
    expect((await postEmit(base, TOKEN, cli)).body).toMatchObject({ duplicate: true });
    expect(store.listEmittedEvents(t.id).map(e => e.action)).toEqual(["validation_started", "validation_failed", "pr_merged"]);
  });
});

describe("underwright emit CLI parsing", () => {
  it("maps flags into the payload and honors env fallbacks", () => {
    expect(parseEmitArgs(["validation_passed", "--command", "npm test", "--result", "ok", "--evidence-id", "ev-1", "--key", "k"], { UNDERWRIGHT_TASK_ID: "gh-1", UNDERWRIGHT_AGENT_ID: "claude@x" }))
      .toEqual({ task_id: "gh-1", action: "validation_passed", actor: "claude@x", idempotency_key: "k", source: "cli", payload: { validation_command: "npm test", result: "ok", evidence_id: "ev-1" } });
    expect(parseEmitArgs(["pr_opened", "--task", "t", "--payload", '{"pr_number":3}'])).toMatchObject({ payload: { pr_number: 3 } });
    expect((parseEmitArgs(["blocked"]) as any).error).toMatch(/--task/);
    expect((parseEmitArgs(["blocked", "--task", "t", "--bogus", "1"]) as any).error).toMatch(/unknown flag/);
    expect(emitEndpoint("http://h:8741/mcp/")).toBe("http://h:8741/emit");
  });
});

describe("docs", () => {
  it("example-github-actions-workflow-snippet-in-docs", () => {
    const doc = readFileSync(new URL("../docs/event-ingestion.md", import.meta.url), "utf8");
    expect(doc).toMatch(/```yaml[\s\S]*on:[\s\S]*jobs:[\s\S]*\/emit[\s\S]*idempotency_key[\s\S]*```/);
    expect(doc).toContain("secrets.UNDERWRIGHT_TOKEN");
    for (const a of EMIT_ACTIONS) expect(doc).toContain(a);
  });
});
