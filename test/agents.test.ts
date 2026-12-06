// gh-113: agent registry, delivery observability, message kinds.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { AGENT_IDLE_MS, AGENT_LIVE_MS, deliveryWarnings, nearMatches, parseAgentId, presenceOf } from "../src/agents.js";
import { nextTaskMessage } from "../src/dispatcher.js";

describe("agent presence + matching (pure)", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  it("derives live/idle/stale from last_seen like node liveness", () => {
    expect(presenceOf(new Date(now - 60_000).toISOString(), now)).toBe("live");
    expect(presenceOf(new Date(now - AGENT_LIVE_MS).toISOString(), now)).toBe("idle");
    expect(presenceOf(new Date(now - 29 * 60_000).toISOString(), now)).toBe("idle");
    expect(presenceOf(new Date(now - AGENT_IDLE_MS).toISOString(), now)).toBe("stale");
    expect(presenceOf(null, now)).toBe("stale");
  });
  it("parses harness@host and suggests near matches", () => {
    expect(parseAgentId("claude@minipc")).toEqual({ harness: "claude", host: "minipc" });
    expect(parseAgentId("triage")).toEqual({ harness: null, host: null });
    const ids = ["claude@minipc", "codex@laptop-2", "grok@alandesktop"];
    expect(nearMatches("claude@minpc", ids)[0]).toBe("claude@minipc");
    expect(nearMatches("codex@laptop", ids)[0]).toBe("codex@laptop-2");
    expect(nearMatches("zzzzzzzzzzzz", ids)).toEqual([]);
  });
  it("warns for cold recipients only", () => {
    const base = { agent_id: "a@h", last_seen: "x", last_inbox_at: new Date(now).toISOString(), unread: 0 };
    expect(deliveryWarnings({ ...base, presence: "live", last_seen_age_s: 10 }, now)).toEqual([]);
    expect(deliveryWarnings({ ...base, presence: "idle", last_seen_age_s: 600 }, now)[0]).toMatch(/idle: last seen 10m/);
    expect(deliveryWarnings({ ...base, presence: "stale", last_seen_age_s: 7200 }, now)[0]).toMatch(/stale/);
    expect(deliveryWarnings({ ...base, presence: "live", last_seen_age_s: 1, last_inbox_at: null }, now))
      .toContain("recipient has never read its inbox");
    expect(deliveryWarnings({ ...base, presence: "reserved", last_seen_age_s: null, last_inbox_at: null }, now)).toEqual([]);
  });
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} agent messaging`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    // Postgres runs share one database: namespace ids per test.
    let ns: string;
    const id = (name: string) => `${name}-${ns}`;

    beforeEach(async () => {
      ns = randomUUID().slice(0, 8);
      dir = mkdtempSync(join(tmpdir(), "uw-agents-"));
      const policyPath = join(dir, "policy.json");
      writeFileSync(policyPath, JSON.stringify({
        dod: { default: { evidence: ["test_run"] } }, enforcement: "observe",
        dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
      }));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = policyPath;
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });

    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    async function ageAgent(agentId: string, minutes: number) {
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      if (backend === "sqlite") (store as any).db.prepare("UPDATE agents SET last_seen=? WHERE agent_id=?").run(at, agentId);
      else await (store as any).sql`UPDATE agents SET last_seen=${at} WHERE agent_id=${agentId}`;
    }
    const agent = async (agentId: string) => (await store.listAgents()).find((a: any) => a.agent_id === agentId);

    it("AC1: registers on first board interaction and derives presence from last_seen", async () => {
      const me = `claude@${id("box")}`;
      const t = await store.createTask({ title: id("t") });
      await store.claimTask(t.id, me);
      expect(await agent(me)).toMatchObject({ harness: "claude", host: id("box"), presence: "live", last_inbox_at: null });
      await ageAgent(me, 10);
      expect((await agent(me)).presence).toBe("idle");
      await ageAgent(me, 45);
      expect((await agent(me)).presence).toBe("stale");
      await store.renewLease(t.id, me);              // activity revives presence
      expect((await agent(me)).presence).toBe("live");
      const reg = await store.registerAgent({ agent_id: me, model: "opus" });
      expect(reg).toMatchObject({ agent_id: me, model: "opus", harness: "claude", presence: "live" });
      expect((await store.auditLog(200)).some((e: any) => e.entity_type === "agent" && e.entity_id === me && e.action === "registered")).toBe(true);
      // system actors never land in the registry
      expect(await agent("dispatcher")).toBeUndefined();
      expect(await store.registerAgent({ agent_id: "dispatcher" })).toHaveProperty("error");
    });

    it("AC2: refuses unknown recipients with near-matches; reports presence + warnings", async () => {
      const bob = `claude@${id("minipc")}`;
      await store.registerAgent({ agent_id: bob });
      const typo = `claude@${id("minpc")}`;
      const refused = await store.deliverMessage({ to: typo, from: "codex@x", body: "hi" });
      expect(refused.error).toMatch(/unknown recipient/);
      expect(refused.suggestions).toContain(bob);
      expect((await store.inbox(typo, false))).toEqual([]);   // nothing was queued

      const ok = await store.deliverMessage({ to: bob, from: "codex@x", body: "hi", kind: "question" });
      expect(ok).toMatchObject({ sent: bob, kind: "question", recipient_presence: { agent_id: bob, presence: "live", unread: 1, last_inbox_at: null } });
      expect(ok.delivery_warnings).toContain("recipient has never read its inbox");

      await ageAgent(bob, 120);
      const cold = await store.deliverMessage({ to: bob, from: "codex@x", body: "still there?" });
      expect(cold.recipient_presence.presence).toBe("stale");
      expect(cold.delivery_warnings.join("\n")).toMatch(/recipient stale/);

      const human = await store.deliverMessage({ to: "human", from: bob, body: "blocked", kind: "blocked" });
      expect(human).toMatchObject({ sent: "human", recipient_presence: { presence: "reserved" }, delivery_warnings: [] });
      expect(await store.deliverMessage({ to: bob, from: "x", body: "y", kind: "shout" })).toHaveProperty("error");
    });

    it("AC3: kind column; inbox filters by kind; dispatcher assignment keyed on kind, not body text", async () => {
      const me = `claude@${id("k")}`;
      await store.sendMessage(me, "underwright", "fyi", undefined, "status");
      await store.sendMessage(me, "dispatcher", nextTaskMessage("t-x"), "t-x", "next-task");
      const assigned = await store.inbox(me, true, "next-task");
      expect(assigned).toEqual([expect.objectContaining({ kind: "next-task", task_id: "t-x" })]);
      // the status message is still unread — filtering only marks its own kind read
      expect((await store.inbox(me)).map((m: any) => m.kind)).toEqual(["status"]);
      await expect(async () => store.inbox(me, true, "bogus")).rejects.toThrow(/invalid message kind/);

      // Magic text alone no longer counts as an assignment: the idle sweeper skips it.
      const t = await store.createTask({ title: id("idle"), ac_ids: ["ac"], type: "feature", estimate: "S" });
      await store.sendMessage(me, "dispatcher", nextTaskMessage(t.id), t.id); // kind defaults to info
      const swept = await store.sweepIdleDispatches();
      expect(swept.reassigned).not.toContain(t.id);
      expect(swept.logged).not.toContain(t.id);
      // ...while the structured kind is picked up.
      await store.sendMessage(me, "dispatcher", nextTaskMessage(t.id), t.id, "next-task");
      const swept2 = await store.sweepIdleDispatches();
      expect([...swept2.reassigned, ...swept2.logged]).toContain(t.id);
    });

    it("AC4: inbox records last_inbox_at and senders see it", async () => {
      const reader = `codex@${id("r")}`;
      await store.registerAgent({ agent_id: reader });
      expect((await agent(reader)).last_inbox_at).toBeNull();
      const before = Date.now();
      await store.inbox(reader);
      const seen = (await agent(reader)).last_inbox_at;
      expect(Date.parse(seen)).toBeGreaterThanOrEqual(before - 1000);
      const sent = await store.deliverMessage({ to: reader, from: "claude@y", body: "ping" });
      expect(sent.recipient_presence.last_inbox_at).toBe(seen);
      expect(sent.delivery_warnings).not.toContain("recipient has never read its inbox");
      // a never-registered reader self-registers on first inbox read
      const fresh = `grok@${id("new")}`;
      await store.inbox(fresh);
      expect(await agent(fresh)).toMatchObject({ presence: "live", harness: "grok" });
      expect((await agent(fresh)).last_inbox_at).not.toBeNull();
    });
  });
}

describe("sqlite upgrade path (gh-113)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uw-agents-mig-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds messages.kind, tags legacy dispatcher mail, and backfills the registry", () => {
    const path = join(dir, "legacy.db");
    const s = new SqliteStore(path);
    const t = s.createTask({ title: "legacy" });
    s.claimTask(t.id, "claude@old");
    s.close();
    // Rewind to a pre-gh-113 database: no kind column, no registry.
    const raw = new Database(path);
    raw.exec("DROP INDEX IF EXISTS messages_to_kind; ALTER TABLE messages DROP COLUMN kind; DROP TABLE agents; PRAGMA user_version = 13;");
    raw.prepare("INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (?,?,?,?)").run("claude@old", "dispatcher", t.id, nextTaskMessage(t.id));
    raw.prepare("INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (?,?,?,?)").run("claude@old", "someone", null, "hello");
    raw.close();

    const up = new SqliteStore(path);
    const kinds = (up.inbox("claude@old") as any[]).map((m) => [m.from_agent, m.kind]);
    expect(kinds).toEqual([["dispatcher", "next-task"], ["someone", "info"]]);
    expect(up.listAgents().map((a: any) => a.agent_id)).toContain("claude@old");
    expect((up as any).db.pragma("user_version", { simple: true })).toBeGreaterThanOrEqual(14);
    up.close();
  });
});
