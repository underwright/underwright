// gh-59: SMS notifier — unit tests for config/quiet hours/formatting, the
// Twilio provider against a mocked fetch, and delivery contract tests over a
// real store (SQLite always; Postgres when UNDERWRIGHT_TEST_DATABASE_URL is set).
import { describe, it, expect, beforeEach, vi } from "vitest";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import type { Policy } from "../src/policy.js";
import {
  TwilioSmsNotifier, createSmsNotifier, deliverSms, getSmsConfig, inQuietHours, maskPhone, quietHoursEnd,
  resolveSmsCredentials, runSmsDelivery, sendSmsMessage, smsTriggerFor, truncateSms,
  type Notifier, type NotifierMessage, type NotifierResult, type SmsConfig,
} from "../src/notify.js";
import { outboxEventType } from "../src/outbox.js";
import { createScheduler } from "../src/scheduler.js";

const ENV = {
  TWILIO_ACCOUNT_SID: "AC_test_sid_123", TWILIO_AUTH_TOKEN: "super-secret-token-xyz",
  UNDERWRIGHT_SMS_FROM: "+15550000001", UNDERWRIGHT_SMS_TO: "+15550009999",
};
const policy = (sms: unknown): Policy => ({ dod: {}, enforcement: "observe", sms } as Policy);

class FakeNotifier implements Notifier {
  readonly channel = "sms";
  readonly provider = "fake";
  sent: NotifierMessage[] = [];
  next: NotifierResult[] = [];
  async send(m: NotifierMessage): Promise<NotifierResult> {
    const r = this.next.shift() ?? { ok: true, status: 201, retryable: false };
    if (r.ok) this.sent.push(m);
    return r;
  }
}

const cfg = (over: Partial<SmsConfig> = {}): SmsConfig => ({ ...getSmsConfig(policy({ enabled: true })), ...over });

describe("sms config (notifier-interface, no-secrets)", () => {
  it("is off without an sms block and on with one", () => {
    expect(getSmsConfig(policy(undefined)).enabled).toBe(false);
    const c = getSmsConfig(policy({ events: ["blocked", "task.completed"], rate_limit: { max_per_hour: 3 } }));
    expect(c).toMatchObject({ enabled: true, provider: "twilio", events: ["blocked", "completed"], max_per_hour: 3 });
    expect(getSmsConfig({ dod: {}, enforcement: "observe", notifiers: { sms: { enabled: true } } } as Policy).enabled).toBe(true);
    expect(getSmsConfig(policy({ enabled: false })).enabled).toBe(false);
  });

  it("refuses literal credentials or numbers in policy and stays disabled", () => {
    for (const key of ["auth_token", "account_sid", "to", "from"]) {
      const c = getSmsConfig(policy({ enabled: true, [key]: "literal" }));
      expect(c.enabled).toBe(false);
      expect(c.problems.join(" ")).toMatch(new RegExp(`sms\\.${key} must not be set`));
      expect(c.problems.join(" ")).not.toContain("literal");
      expect(createSmsNotifier(c, { env: ENV }).notifier).toBeNull();
    }
  });

  it("rejects unknown providers, triggers, bad quiet hours and timezones", () => {
    expect(getSmsConfig(policy({ provider: "carrier-pigeon" })).problems[0]).toMatch(/not supported/);
    expect(getSmsConfig(policy({ events: ["nope"] })).problems[0]).toMatch(/unknown trigger/);
    expect(getSmsConfig(policy({ quiet_hours: { start: "25:00", end: "07:00" } })).problems[0]).toMatch(/HH:MM/);
    expect(getSmsConfig(policy({ quiet_hours: { start: "22:00", end: "07:00", timezone: "Mars/Olympus" } })).problems[0]).toMatch(/IANA/);
    expect(getSmsConfig(policy({ rate_limit: { max_per_hour: 0 } })).problems[0]).toMatch(/max_per_hour/);
  });

  it("reads credentials from env only and reports missing names, never values", () => {
    const c = cfg();
    expect(resolveSmsCredentials(c, {}).missing).toEqual(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "UNDERWRIGHT_SMS_FROM", "UNDERWRIGHT_SMS_TO"]);
    expect(createSmsNotifier(c, { env: {} }).reason).toMatch(/missing env: TWILIO_ACCOUNT_SID/);
    const custom = getSmsConfig(policy({ auth_token_env: "MY_TOK" }));
    expect(resolveSmsCredentials(custom, { ...ENV, MY_TOK: "t" }).creds?.authToken).toBe("t");
    expect(createSmsNotifier(c, { env: ENV }).notifier).toBeInstanceOf(TwilioSmsNotifier);
  });

  it("masks phone numbers and truncates long bodies", () => {
    expect(maskPhone("+1 555 000 9999")).toBe("***9999");
    expect(truncateSms("x".repeat(500))).toHaveLength(320);
  });
});

describe("twilio provider (mocked)", () => {
  it("POSTs form-encoded To/From/Body with basic auth", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ sid: "SM1" }), { status: 201 }));
    const n = createSmsNotifier(cfg(), { env: ENV, fetchImpl: fetchImpl as any }).notifier!;
    const r = await n.send({ kind: "blocked", text: "hello" });
    expect(r).toMatchObject({ ok: true, status: 201, provider_id: "SM1" });
    const [url, init] = fetchImpl.mock.calls[0] as any;
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC_test_sid_123/Messages.json");
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from("AC_test_sid_123:super-secret-token-xyz").toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ To: "+15550009999", From: "+15550000001", Body: "hello" });
  });

  it("classifies failures and never leaks credentials in errors", async () => {
    const mk = (impl: any) => createSmsNotifier(cfg(), { env: ENV, fetchImpl: impl }).notifier!;
    const r401 = await mk(async () => new Response(JSON.stringify({ code: 20003, message: "Authenticate" }), { status: 401 })).send({ kind: "completed", text: "x" });
    expect(r401).toMatchObject({ ok: false, status: 401, retryable: false, error: "twilio HTTP 401 code 20003" });
    const r503 = await mk(async () => new Response("down", { status: 503 })).send({ kind: "completed", text: "x" });
    expect(r503).toMatchObject({ ok: false, retryable: true });
    const rNet = await mk(async () => { throw new Error(`connect failed for ${ENV.TWILIO_AUTH_TOKEN}@${ENV.TWILIO_ACCOUNT_SID}`); }).send({ kind: "completed", text: "x" });
    expect(rNet.retryable).toBe(true);
    expect(rNet.error).not.toContain(ENV.TWILIO_AUTH_TOKEN);
    expect(rNet.error).not.toContain(ENV.TWILIO_ACCOUNT_SID);
  });
});

describe("quiet hours", () => {
  const q = { start: 22 * 60, end: 7 * 60, timezone: "UTC" };
  it("wraps midnight, start inclusive / end exclusive", () => {
    expect(inQuietHours(q, new Date("2026-12-06T23:30:00Z"))).toBe(true);
    expect(inQuietHours(q, new Date("2026-12-06T06:59:00Z"))).toBe(true);
    expect(inQuietHours(q, new Date("2026-12-06T07:00:00Z"))).toBe(false);
    expect(inQuietHours(q, new Date("2026-12-06T12:00:00Z"))).toBe(false);
    expect(inQuietHours(null, new Date())).toBe(false);
    expect(quietHoursEnd(q, new Date("2026-12-06T23:30:00Z")).toISOString()).toBe("2026-12-07T07:00:00.000Z");
  });
  it("honours IANA timezones", () => {
    const ny = { start: 22 * 60, end: 7 * 60, timezone: "America/New_York" };
    expect(inQuietHours(ny, new Date("2026-12-07T04:00:00Z"))).toBe(true);   // 23:00 EST
    expect(inQuietHours(ny, new Date("2026-12-06T16:00:00Z"))).toBe(false);  // 11:00 EST
  });
});

describe("triggers map from outbox events", () => {
  it("maps blocked/completed/lease_expired/dispatch_idle and ignores the rest", () => {
    const ev = (type: any, payload: any = {}) => ({ id: 1, event_id: "e", type, entity_type: "x", entity_id: "x", task_id: "t", actor: "a", created_at: "", payload });
    expect(smsTriggerFor(ev("artifact.posted", { kind: "blocked" }))).toBe("blocked");
    expect(smsTriggerFor(ev("artifact.posted", { kind: "note" }))).toBeNull();
    expect(smsTriggerFor(ev("task.completed"))).toBe("completed");
    expect(smsTriggerFor(ev("task.released", { action: "lease_expired" }))).toBe("lease_expired");
    expect(smsTriggerFor(ev("task.released", { action: "released" }))).toBeNull();
    expect(smsTriggerFor(ev("dispatch.idle"))).toBe("dispatch_idle");
    expect(smsTriggerFor(ev("task.claimed"))).toBeNull();
    expect(outboxEventType("message", "dispatch_idle")).toBe("dispatch.idle");
    expect(outboxEventType("message", "sent")).toBeNull();
  });
});

type Backend = { name: string; open: () => Promise<IStore> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-notify-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db);
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    await (s as any).sql`TRUNCATE outbox_events, outbox_deliveries`;
    return s;
  },
});

describe.each(backends)("sms delivery contract ($name)", (backend) => {
  let store: IStore;
  let fake: FakeNotifier;
  const NOON = () => new Date("2026-12-06T12:00:00Z");
  beforeEach(async () => { store = await backend.open(); fake = new FakeNotifier(); });

  async function seed() {
    const t = await store.createTask({ title: "Ship SMS" }) as any;
    return t.id as string;
  }

  it("triggers: blocked artifacts and completions send; other events do not", async () => {
    const c = cfg();
    await deliverSms(store, c, fake, { now: NOON });               // establishes cursor at head
    const id = await seed();
    await store.postArtifact({ task_id: id, agent_id: "a1", kind: "note", content: "fyi" });
    await store.postArtifact({ task_id: id, agent_id: "a1", kind: "blocked", content: "need creds" });
    await store.log("task", id, "completed", "a1", {});
    const r = await deliverSms(store, c, fake, { now: NOON, getTask: (tid) => store.getTask(tid) });
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(fake.sent.map(m => m.kind)).toEqual(["blocked", "completed"]);
    expect(fake.sent[0].text).toMatch(new RegExp(`BLOCKED ${id} \\(Ship SMS\\) by a1`));
    // Cursor is durable: a second pass resends nothing.
    expect((await deliverSms(store, c, fake, { now: NOON })).sent).toBe(0);
    expect(fake.sent).toHaveLength(2);
  });

  it("triggers: events not in the configured list are skipped", async () => {
    const c = cfg({ events: ["blocked"] });
    await deliverSms(store, c, fake, { now: NOON });
    const id = await seed();
    await store.log("task", id, "completed", "a1", {});
    expect((await deliverSms(store, c, fake, { now: NOON })).sent).toBe(0);
  });

  it("rate-limiting: quiet hours hold events, then deliver them after", async () => {
    const c = cfg({ quiet_hours: { start: 22 * 60, end: 7 * 60, timezone: "UTC" } });
    await deliverSms(store, c, fake, { now: NOON });
    const id = await seed();
    await store.log("task", id, "completed", "a1", {});
    const night = await deliverSms(store, c, fake, { now: () => new Date("2026-12-06T23:00:00Z") });
    expect(night).toMatchObject({ sent: 0, held: "quiet_hours", retry_at: "2026-12-07T07:00:00.000Z" });
    expect(fake.sent).toHaveLength(0);
    const morning = await deliverSms(store, c, fake, { now: () => new Date("2026-12-07T07:01:00Z") });
    expect(morning.sent).toBe(1);
  });

  it("rate-limiting: a burst over budget is coalesced, then held when the window is spent", async () => {
    const c = cfg({ max_per_hour: 3 });
    await deliverSms(store, c, fake, { now: NOON });
    const id = await seed();
    for (let i = 0; i < 6; i++) await store.log("task", `${id}-${i}`, "completed", "a1", {});
    const r = await deliverSms(store, c, fake, { now: NOON });
    expect(r).toMatchObject({ sent: 3, coalesced: 4 });
    expect(fake.sent.map(m => m.kind)).toEqual(["completed", "completed", "summary"]);
    expect(fake.sent[2].text).toMatch(/4 more updates \(rate limit 3\/h\): 4 completed/);
    // Budget spent: a new event is held until the hour window rolls.
    await store.log("task", id, "completed", "a1", {});
    const held = await deliverSms(store, c, fake, { now: () => new Date("2026-12-06T12:30:00Z") });
    expect(held).toMatchObject({ sent: 0, held: "rate_limit", retry_at: "2026-12-06T13:00:00.000Z" });
    const later = await deliverSms(store, c, fake, { now: () => new Date("2026-12-06T13:00:01Z") });
    expect(later.sent).toBe(1);
    expect(fake.sent).toHaveLength(4);
  });

  it("transient provider failure backs off and retries without losing the event", async () => {
    const c = cfg();
    await deliverSms(store, c, fake, { now: NOON });
    const id = await seed();
    await store.log("task", id, "completed", "a1", {});
    fake.next.push({ ok: false, status: 503, retryable: true, error: "twilio HTTP 503" });
    const r1 = await deliverSms(store, c, fake, { now: NOON });
    expect(r1).toMatchObject({ sent: 0, failed: 1, held: "backoff" });
    expect((await deliverSms(store, c, fake, { now: NOON })).held).toBe("backoff");
    const r2 = await deliverSms(store, c, fake, { now: () => new Date(NOON().getTime() + 60_000) });
    expect(r2.sent).toBe(1);
  });

  it("permanent provider refusal drops the event instead of wedging", async () => {
    const c = cfg();
    await deliverSms(store, c, fake, { now: NOON });
    const id = await seed();
    await store.log("task", id, "completed", "a1", {});
    await store.log("task", id, "completed", "a2", {});
    fake.next.push({ ok: false, status: 400, retryable: false, error: "twilio HTTP 400 code 21211" });
    const r = await deliverSms(store, c, fake, { now: NOON });
    expect(r).toMatchObject({ sent: 1, failed: 1 });
    const st = await store.getOutboxDelivery("sms:default");
    expect(st?.dead_lettered).toBe(1);
  });

  it("sendSmsMessage shares quiet hours and the rate budget", async () => {
    const c = cfg({ max_per_hour: 1, quiet_hours: { start: 22 * 60, end: 7 * 60, timezone: "UTC" } });
    expect(await sendSmsMessage(store, c, fake, { kind: "digest", text: "d" }, new Date("2026-12-06T23:00:00Z"))).toMatchObject({ sent: false, reason: "quiet_hours" });
    expect(await sendSmsMessage(store, c, fake, { kind: "digest", text: "d" }, NOON())).toMatchObject({ sent: true });
    expect(await sendSmsMessage(store, c, fake, { kind: "digest", text: "d" }, NOON())).toMatchObject({ sent: false, reason: "rate_limit" });
    expect(await sendSmsMessage(store, cfg({ events: ["blocked"] }), fake, { kind: "digest", text: "d" }, NOON())).toMatchObject({ sent: false, reason: "filtered" });
  });

  it("no-secrets: runSmsDelivery is a no-op without env credentials and never persists them", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
    expect(await runSmsDelivery(store, policy({ enabled: true }), { env: {}, fetchImpl: fetchImpl as any })).toBeNull();
    await runSmsDelivery(store, policy({ enabled: true }), { env: ENV, fetchImpl: fetchImpl as any, now: NOON });
    const id = await seed();
    await store.log("task", id, "completed", "a1", {});
    const r = await runSmsDelivery(store, policy({ enabled: true }), { env: ENV, fetchImpl: fetchImpl as any, now: NOON });
    expect(r?.sent).toBe(1);
    const persisted = JSON.stringify([await store.getOutboxDelivery("sms:default"), await store.getOutboxDelivery("sms-rate:default"), await store.listOutboxEvents({ after: 0, limit: 500 })]);
    for (const v of Object.values(ENV)) expect(persisted).not.toContain(v);
  });
});

describe("scheduled digest over SMS", () => {
  it("triggers: digest action with sms:true texts the summary; without it, does not", async () => {
    const db = `/tmp/uw-notify-sched-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    const store = new SqliteStore(db);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ sid: "SM9" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchImpl);
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    try {
      const p = { ...policy({ enabled: true }), schedule: [
        { name: "sms-digest", interval: "1h", action: { type: "digest", sms: true } },
        { name: "plain-digest", interval: "1h", action: { type: "digest" } },
      ] } as Policy;
      const sched = createScheduler(store, { policy: p, onError: () => {} });
      await sched.tick(Date.parse("2026-12-06T12:00:30Z"));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const body = new URLSearchParams((fetchImpl.mock.calls[0] as any)[1].body);
      expect(body.get("Body")).toMatch(/^\[underwright\] Digest: /);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
