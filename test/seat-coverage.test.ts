import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import type { Policy } from "../src/policy.js";
import { getCapabilities } from "../src/capabilities.js";
import {
  checkCoverage, coverageSurface, evaluateCoverage, getSeatCoveragePolicy, requiredRoles, startCoverageMonitor, withCoverage,
  type CoverageEventRow, type CoverageNode, type CoverageStore, type CoverageTask, type Remediator, type SeatCoverageSnapshot,
} from "../src/seat-coverage.js";

// gh-96: seat coverage monitor — every required work class keeps a usable seat.

const HOUR = 3_600_000;
const MATRIX = {
  claude: { roles: ["develop"] },
  codex: { roles: ["review"] },
};
const policyOf = (extra: Record<string, unknown> = {}): Policy =>
  ({ dod: {}, enforcement: "observe", capabilities: MATRIX, ...extra } as unknown as Policy);

const harness = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, installed: true, auth_status: "ready", quota: { state: "available" }, ...over });
const node = (name: string, harnesses: object[], over: Partial<CoverageNode> = {}): CoverageNode => ({
  id: `n-${name}`, name, poll_liveness: "polling", liveness: "online",
  policy: { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] },
  capabilities_json: JSON.stringify({ harnesses }), capabilities_observed_at: new Date().toISOString(), ...over,
});
let seq = 0;
const task = (type: string, over: Partial<CoverageTask> = {}): CoverageTask => ({
  id: `t-${++seq}`, title: `${type} work`, type, estimate: "M", ac_ids: "[\"ac\"]", spec_ref: null,
  review_kind: type === "review" ? "code" : null, status: "open", priority: 2, updated_at: new Date().toISOString(), ...over,
});

function fakeFetch() {
  const calls: { url: string; body: any }[] = [];
  const impl = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

/** In-memory CoverageStore: events fold exactly as COVERAGE_EVENTS_SQL does. */
function memStore(nodes: CoverageNode[], tasks: CoverageTask[]) {
  const log: CoverageEventRow[] = [];
  const mail: { to: string; body: string }[] = [];
  const submits: any[] = [];
  let id = 0;
  const state = { nodes, tasks };
  const store: CoverageStore = {
    seatCoverageSnapshot: (): SeatCoverageSnapshot => {
      const latest = new Map<string, CoverageEventRow>();
      for (const e of log) latest.set(`${e.role}|${e.action}`, e);
      return { nodes: state.nodes, tasks: state.tasks, events: [...latest.values()] };
    },
    log: (_t: string, role: string, action: string, _a: string, data: any) => {
      log.push({ id: ++id, role, action: action as any, created_at: new Date().toISOString(), data });
    },
    sendMessage: (to: string, _from: string, body: string) => { mail.push({ to, body }); return {}; },
    submitNodeTask: (a: any) => { submits.push(a); return { id: `job-${submits.length}`, status: "queued" }; },
  } as unknown as CoverageStore;
  return { store, log, mail, submits, state };
}

describe("seat coverage policy + evaluation", () => {
  it("defaults on, falls back to the human_notify webhook, and is inert without declared roles", () => {
    const cfg = getSeatCoveragePolicy(policyOf({ human_notify: "https://ntfy.example/uw" }));
    expect(cfg).toMatchObject({ enabled: true, cooldown_hours: 6, remediate: true, critical_demand: 5, roles: null, webhook_url: "https://ntfy.example/uw", notify_agent: "human" });
    const bare = { dod: {}, enforcement: "observe" } as unknown as Policy;
    const report = evaluateCoverage({ nodes: [], tasks: [task("review")] }, getCapabilities(bare), getSeatCoveragePolicy(bare));
    expect(report.active).toBe(false);
    expect(report.roles).toEqual([]);
  });

  it("derives required roles from the matrix, explicit roles, and open demand", () => {
    const caps = getCapabilities(policyOf());
    const cfg = getSeatCoveragePolicy(policyOf());
    expect(requiredRoles(caps, cfg, [])).toEqual(["develop", "review"]);
    expect(requiredRoles(caps, cfg, [task("triage")])).toEqual(["develop", "review", "triage"]);
    expect(requiredRoles(caps, getSeatCoveragePolicy(policyOf({ seat_coverage: { roles: ["Verify"] } })), [])).toEqual(["verify"]);
  });

  it("counts only eligible seats that are polling, ready, and quota-open", () => {
    const caps = getCapabilities(policyOf());
    const cfg = getSeatCoveragePolicy(policyOf());
    const future = new Date(Date.now() + HOUR).toISOString();
    const report = evaluateCoverage({
      nodes: [
        node("a", [harness("claude"), harness("codex", { quota: { state: "exhausted", resets_at: future } })]),
        node("b", [harness("codex")], { poll_liveness: "silent" }),
        node("c", [harness("codex", { auth_status: "missing" })]),
      ],
      tasks: [task("review"), task("feature")],
    }, caps, cfg);
    const dev = report.roles.find(r => r.role === "develop")!;
    const review = report.roles.find(r => r.role === "review")!;
    expect(dev).toMatchObject({ covered: true, usable: ["claude@a"], severity: "ok" });
    expect(review.covered).toBe(false);
    expect(review.usable).toEqual([]);
    expect(review.seats.map(s => [s.agent_id, s.reason])).toEqual([
      ["codex@a", "quota_exhausted"], ["codex@b", "node_silent"], ["codex@c", "auth_missing"],
    ]);
    // claude is not eligible for review: it never appears as a review seat.
    expect(review.seats.some(s => s.agent_id.startsWith("claude"))).toBe(false);
    expect(report.gaps).toEqual(["review"]);
  });

  it("scales severity with pending demand", () => {
    const caps = getCapabilities(policyOf());
    const cfg = getSeatCoveragePolicy(policyOf({ seat_coverage: { critical_demand: 3 } }));
    const sev = (n: number) => evaluateCoverage({ nodes: [], tasks: Array.from({ length: n }, () => task("review")) }, caps, cfg)
      .roles.find(r => r.role === "review")!.severity;
    expect(sev(0)).toBe("low");
    expect(sev(1)).toBe("high");
    expect(sev(3)).toBe("critical");
  });
});

describe("checkCoverage: remediation ordering, warn, dedup, restore", () => {
  const quotaDown = () => node("minipc", [harness("claude"), harness("codex", { quota: { state: "exhausted", resets_at: new Date(Date.now() + 48 * HOUR).toISOString() } })]);

  it("tries remediators in order, stops at the first success, and does not warn", async () => {
    const m = memStore([quotaDown()], [task("review")]);
    const calls: string[] = [];
    const fail: Remediator = async () => { calls.push("launch"); return [{ ok: false, kind: "launch-agent", detail: "refused" }]; };
    const ok: Remediator = async () => { calls.push("alternate"); return [{ ok: true, kind: "alternate-seat", detail: "queued", agent_id: "codex@spare" }]; };
    const never: Remediator = async () => { calls.push("never"); return []; };
    const f = fakeFetch();
    const res = await checkCoverage(m.store, policyOf(), { fetchImpl: f.impl, remediators: [fail, ok, never] });
    expect(calls).toEqual(["launch", "alternate"]);
    expect(res.roles.find(r => r.role === "review")).toMatchObject({ action: "remediating" });
    expect(m.log.map(e => e.action)).toEqual(["coverage_remediating"]);
    expect(m.mail).toEqual([]);
    expect(f.calls).toEqual([]);

    // Within the grace window: pending, no second attempt, no warn.
    const again = await checkCoverage(m.store, policyOf(), { fetchImpl: f.impl, remediators: [fail, ok, never] });
    expect(again.roles.find(r => r.role === "review")!.action).toBe("remediation_pending");
    expect(calls).toEqual(["launch", "alternate"]);

    // Grace expired with the gap still open: escalate to the human.
    const late = await checkCoverage(m.store, policyOf(), { fetchImpl: f.impl, now: Date.now() + 31 * 60_000 });
    expect(late.roles.find(r => r.role === "review")!.action).toBe("warned");
    expect(m.mail.at(-1)!.body).toMatch(/did not restore coverage within 30m/);
  });

  it("warns once per cooldown for an unremediable gap (the claude@minipc weekly-limit repro), then announces restoration", async () => {
    const m = memStore([quotaDown()], [task("review"), task("review")]);
    const f = fakeFetch();
    const policy = policyOf({ seat_coverage: { webhook_url: "https://alerts.example/hook" } });

    const first = await checkCoverage(m.store, policy, { fetchImpl: f.impl });
    const review = first.roles.find(r => r.role === "review")!;
    expect(review.action).toBe("warned");
    expect(review.severity).toBe("high");
    expect(review.attempts?.[0]).toMatchObject({ ok: false, kind: "launch-agent" });
    expect(m.mail).toHaveLength(1);
    expect(m.mail[0].to).toBe("human");
    expect(m.mail[0].body).toMatch(/HIGH seat coverage gap: role "review" has 0 usable seats; 2 open task\(s\) waiting — expect a log-jam/);
    expect(m.mail[0].body).toMatch(/codex@minipc \(quota_exhausted\)/);
    expect(m.mail[0].body).toMatch(/Reply with a letter:\n  A\) /);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ url: "https://alerts.example/hook", body: { event: "seat_coverage_gap", severity: "high", role: "review", demand: 2 } });
    // develop is covered by claude@minipc: no warning for it.
    expect(first.roles.find(r => r.role === "develop")).toMatchObject({ action: "ok" });

    // Repeat within cooldown: suppressed — no second message or webhook.
    const repeat = await checkCoverage(m.store, policy, { fetchImpl: f.impl, now: Date.now() + HOUR });
    expect(repeat.roles.find(r => r.role === "review")!.action).toBe("suppressed");
    expect(m.mail).toHaveLength(1);
    expect(f.calls).toHaveLength(1);

    // Rising severity re-warns inside the cooldown.
    m.state.tasks = Array.from({ length: 5 }, () => task("review"));
    const worse = await checkCoverage(m.store, policy, { fetchImpl: f.impl, now: Date.now() + HOUR });
    expect(worse.roles.find(r => r.role === "review")).toMatchObject({ action: "warned", severity: "critical" });
    expect(m.mail).toHaveLength(2);

    // After the cooldown: re-warn.
    const later = await checkCoverage(m.store, policy, { fetchImpl: f.impl, now: Date.now() + 7 * HOUR });
    expect(later.roles.find(r => r.role === "review")!.action).toBe("warned");
    expect(m.mail).toHaveLength(3);

    // Quota resets: one restoration notice, then quiet.
    m.state.nodes = [node("minipc", [harness("claude"), harness("codex")])];
    const restored = await checkCoverage(m.store, policy, { fetchImpl: f.impl });
    expect(restored.roles.find(r => r.role === "review")!.action).toBe("restored");
    expect(m.mail.at(-1)!.body).toMatch(/seat coverage restored: role "review" has 1 usable seat\(s\) \(codex@minipc\)/);
    expect(f.calls.at(-1)!.body).toMatchObject({ event: "seat_coverage_restored" });
    const quiet = await checkCoverage(m.store, policy, { fetchImpl: f.impl });
    expect(quiet.roles.every(r => r.action === "ok")).toBe(true);
    expect(m.mail).toHaveLength(4);
  });

  it("does not warn for a covered role and does not remediate an idle gap", async () => {
    const covered = memStore([node("a", [harness("claude"), harness("codex")])], [task("review")]);
    const res = await checkCoverage(covered.store, policyOf(), { fetchImpl: fakeFetch().impl, remediators: [async () => { throw new Error("must not run"); }] });
    expect(res.roles.every(r => r.action === "ok")).toBe(true);
    expect(covered.mail).toEqual([]);
    expect(covered.log).toEqual([]);

    const idle = memStore([node("a", [harness("claude")])], []);
    const called: string[] = [];
    const r2 = await checkCoverage(idle.store, policyOf(), { fetchImpl: fakeFetch().impl, remediators: [async () => { called.push("x"); return []; }] });
    expect(called).toEqual([]);
    expect(r2.roles.find(r => r.role === "review")).toMatchObject({ action: "warned", severity: "low" });
    expect(idle.mail[0].body).toMatch(/LOW seat coverage gap: role "review".*no work waiting yet/);
    expect(idle.mail[0].body).toMatch(/Eligible seats: none/);
  });

  it("warns directly when remediation is disabled by policy", async () => {
    const m = memStore([quotaDown()], [task("review")]);
    const res = await checkCoverage(m.store, policyOf({ seat_coverage: { remediate: false } }), {
      fetchImpl: fakeFetch().impl, remediators: [async () => { throw new Error("must not run"); }],
    });
    expect(res.roles.find(r => r.role === "review")!.action).toBe("warned");
    expect(m.mail[0].body).toMatch(/Remediation: disabled/);
  });

  it("launch-agent remediator routes the waiting task to an eligible seat on a reachable node", async () => {
    // codex@spare: fresh, ready caps but the node is not polling — not usable
    // now, but a queued launch is picked up on its next poll.
    const spare = node("spare", [harness("codex")], { poll_liveness: "unknown" });
    const t = task("review", { spec_ref: "https://github.com/underwright/underwright/issues/96" });
    const m = memStore([quotaDown(), spare], [t]);
    const policy = policyOf({ dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["codex", "claude"] } });
    const res = await checkCoverage(m.store, policy, { fetchImpl: fakeFetch().impl });
    expect(res.roles.find(r => r.role === "review")).toMatchObject({ action: "remediating" });
    expect(m.submits).toHaveLength(1);
    expect(m.submits[0]).toMatchObject({ target_node_id: "n-spare", task_id: t.id, agent_id: "codex@spare" });
    expect(m.submits[0].node_spec).toMatchObject({ kind: "launch-agent", payload: { harness: "codex" } });
    expect(m.mail).toEqual([]);
  });

  it("restores an open gap for a role the policy no longer requires", async () => {
    const m = memStore([], [task("review")]);
    await checkCoverage(m.store, policyOf({ seat_coverage: { remediate: false } }), { fetchImpl: fakeFetch().impl });
    m.state.tasks = [];
    const res = await checkCoverage(m.store, policyOf({ capabilities: { claude: { roles: ["develop"] } } }), { fetchImpl: fakeFetch().impl });
    expect(res.roles.find(r => r.role === "review")!.action).toBe("restored");
  });
});

// ---------------------------------------------------------------- stores

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const LAUNCH_POLICY = { allowed_task_types: ["launch-agent"] as const, workspace_ids: ["underwright"], repository_ids: [] as string[] };

async function enrolled(store: any, name: string) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, LAUNCH_POLICY, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session, name };
}

async function attest(store: any, n: any, harnesses: object[]) {
  const r = await store.putNodeCapabilities(n.token, n.session.session_id, 1, {
    protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ["launch-agent"], features: [], harnesses,
  });
  expect(r.error).toBeUndefined();
}

const storePolicy = (): Policy => policyOf({ dispatch: { enabled: false } });

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} seatCoverageSnapshot`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    const tag = `cov${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-seat-coverage-"));
      writeFileSync(join(dir, "policy.json"), JSON.stringify({
        dod: {}, enforcement: "observe", capabilities: MATRIX,
        dispatch: { enabled: false, default_workspace: "underwright", harness_order: ["codex", "claude"] },
      }));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("returns approved nodes with poll liveness, unblocked open tasks, and latest events per role/action", async () => {
      const n = await enrolled(store, `${tag}-a`);
      await attest(store, n, [harness("claude"), harness("codex", { quota: { state: "exhausted", resets_at: new Date(Date.now() + HOUR).toISOString() } })]);
      await store.pollNodeJob(n.token, n.session.session_id, 0);
      const blocker = await store.createTask({ title: `${tag} blocker`, type: "feature" });
      const free = await store.createTask({ title: `${tag} review`, type: "review" });
      const waiting = await store.createTask({ title: `${tag} waits`, type: "review", blocked_by: [blocker.id] });
      const role = `${tag}-role`;
      await store.log("seat_coverage", role, "coverage_gap", "coverage-monitor", { severity: "low" });
      await store.log("seat_coverage", role, "coverage_gap", "coverage-monitor", { severity: "high" });
      await store.log("seat_coverage", role, "coverage_restored", "coverage-monitor", {});

      const snap = await store.seatCoverageSnapshot();
      const mine = snap.nodes.find(x => x.name === `${tag}-a`)!;
      expect(mine.poll_liveness).toBe("polling");
      expect(JSON.parse(mine.capabilities_json).harnesses.map((h: any) => h.id)).toEqual(["claude", "codex"]);
      const ids = snap.tasks.map(t => t.id);
      expect(ids).toContain(free.id);
      expect(ids).toContain(blocker.id);
      expect(ids).not.toContain(waiting.id);
      expect(snap.tasks.find(t => t.id === free.id)).toMatchObject({ type: "review" });
      const ev = snap.events.filter(e => e.role === role);
      expect(ev.map(e => e.action).sort()).toEqual(["coverage_gap", "coverage_restored"]);
      expect(ev.find(e => e.action === "coverage_gap")!.data).toMatchObject({ severity: "high" });
      expect(Date.parse(ev[0].created_at)).toBeGreaterThan(Date.now() - 60_000);
    });

    if (backend === "sqlite") {
      it("end to end: quota-limited review seat warns once, board surfaces it, quota reset restores", async () => {
        const n = await enrolled(store, `${tag}-mini`);
        const exhausted = harness("codex", { quota: { state: "exhausted", resets_at: new Date(Date.now() + 48 * HOUR).toISOString() } });
        await attest(store, n, [harness("claude"), exhausted]);
        await store.pollNodeJob(n.token, n.session.session_id, 0);
        expect((await store.createTask({ title: "needs review", type: "review" }) as any).error).toBeUndefined();
        const f = fakeFetch();
        const policy = storePolicy();
        const first = await checkCoverage(store, policy, { fetchImpl: f.impl });
        expect(first.roles.find(r => r.role === "review")).toMatchObject({ action: "warned", severity: "high" });
        expect((await store.inbox("human", false)).map((m: any) => m.body).join("\n")).toMatch(/seat coverage gap: role "review"/);
        const second = await checkCoverage(store, policy, { fetchImpl: f.impl });
        expect(second.roles.find(r => r.role === "review")!.action).toBe("suppressed");
        expect((await store.inbox("human", false)).length).toBe(1);

        const board = await withCoverage(store, await store.board(), policy) as any;
        expect(board.coverage.gaps).toEqual(["review"]);
        expect(board.coverage.roles.find((r: any) => r.role === "review")).toMatchObject({
          covered: false, demand: 1, down: [{ agent_id: `codex@${tag}-mini`, reason: "quota_exhausted" }],
        });
        expect(board.coverage.roles.find((r: any) => r.role === "review").warned_at).toBeTruthy();

        await attest(store, n, [harness("claude"), harness("codex")]);
        await store.pollNodeJob(n.token, n.session.session_id, 0);
        const restored = await checkCoverage(store, policy, { fetchImpl: f.impl });
        expect(restored.roles.find(r => r.role === "review")!.action).toBe("restored");
        const surface = await coverageSurface(store, policy);
        expect(surface.gaps).toEqual([]);
        expect(surface.roles.find(r => r.role === "review")!.warned_at).toBeUndefined();
      });

      it("startCoverageMonitor ticks immediately and is skipped when disabled", async () => {
        await store.createTask({ title: "review me", type: "review" });
        const policy = storePolicy();
        const stop = startCoverageMonitor(store, { intervalMs: 60_000, fetchImpl: fakeFetch().impl, loadPolicy: () => policy });
        await stop();
        expect((await store.auditLog(10)).some((e: any) => e.action === "coverage_gap")).toBe(true);

        const mails = (await store.inbox("human", false)).length;
        expect(mails).toBeGreaterThan(0);
        const off = startCoverageMonitor(store, { intervalMs: 60_000, loadPolicy: () => ({ ...policy, seat_coverage: { enabled: false, cooldown_hours: 0.0000001 } }) as Policy });
        await off();
        expect((await store.inbox("human", false)).length).toBe(mails);
      });
    }

  });
}
