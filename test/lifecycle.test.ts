// gh-366: the declarative lifecycle. Three things are held here:
//  1. BUILTIN_LIFECYCLE is today's hard-coded behaviour as data — for every
//     store-enforced transition the evaluator's verdict (allowed / first unmet
//     gate) must equal what the store actually does, on SQLite AND Postgres.
//  2. A custom per-type pipeline declared only in policy JSON adds gates that
//     both stores enforce and lifecycle_status reports — no code changes.
//  3. lifecycle_status exposes stage, next allowed transitions, unmet gates,
//     required evidence and side-effect status.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { loadPolicy } from "../src/policy.js";
import {
  ALL_GATE_IDS, BUILTIN_LIFECYCLE, EFFECTS, LIFECYCLE_SCHEMA_VERSION, LIFECYCLE_STAGES,
  LifecycleConfigError, lifecycleDefinition, validateLifecyclePolicy, type LifecycleStatus,
} from "../src/lifecycle.js";

const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

/** The custom pipeline used throughout: declared as data, nothing else. */
const BUG_PIPELINE = {
  lifecycle: {
    version: 1,
    pipelines: {
      bug: {
        desc: "bugs need a reproduction artifact before claim and a passing smoke test before done",
        transitions: {
          claim: { require: [{ gate: "artifact", kind: "spec", desc: "bug needs a reproduction spec artifact" }] },
          complete: { require: [{ gate: "evidence_kind", kind: "smoke_test", exit_code: 0 }] },
        },
      },
    },
  },
};

describe("lifecycle schema (pure)", () => {
  it("built-in lifecycle is well-formed: closed gate/effect vocabulary, known stages", () => {
    expect(BUILTIN_LIFECYCLE.version).toBe(LIFECYCLE_SCHEMA_VERSION);
    const ids = BUILTIN_LIFECYCLE.transitions.map(t => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of BUILTIN_LIFECYCLE.transitions) {
      expect(LIFECYCLE_STAGES).toContain(t.to);
      for (const f of t.from) expect(f === "*" || (LIFECYCLE_STAGES as readonly string[]).includes(f)).toBe(true);
      for (const g of t.gates) expect(ALL_GATE_IDS).toContain(g.gate);
      for (const e of t.effects) expect(Object.keys(EFFECTS)).toContain(e);
    }
    // The invariants every pipeline inherits (pipelines can only add gates).
    const gatesOf = (id: string) => BUILTIN_LIFECYCLE.transitions.find(t => t.id === id)!.gates.map(g => g.gate);
    expect(gatesOf("complete")).toEqual(["not_claimed_by_other", "acs_proven", "evidence_present", "sweeper_close_out", "groom_exit", "dod"]);
    expect(gatesOf("claim")).toEqual(["not_done", "lease_available", "deps_satisfied", "dor_ready", "review_independent"]);
  });

  it("validation rejects typos, unknown transitions, malformed conditions and future versions", () => {
    expect(validateLifecyclePolicy(undefined)).toEqual([]);
    expect(validateLifecyclePolicy(BUG_PIPELINE.lifecycle)).toEqual([]);
    expect(validateLifecyclePolicy({ enabled: true, design_estimates: ["L"], pipelines: {}, groom: { stale_days: 14 } })).toEqual([]);
    expect(validateLifecyclePolicy({ pipelines: { docs: { groom: false } } })).toEqual([]);
    const bad = validateLifecyclePolicy({
      version: LIFECYCLE_SCHEMA_VERSION + 1,
      pipelines: {
        bug: { transitions: {
          complete: { require: [{ gate: "evidense_kind", kind: "x" }, { gate: "artifact" }, { gate: "field_set", field: "title" }] },
          teleport: { require: [] },
          claim: { require: [{ gate: "artifact", kind: "spec", when: { colour: ["red"] } }, { gate: "artifact", kind: "spec", min: 0 }] },
        } },
        docs: { groom: "no" },
      },
    });
    expect(bad.join("\n")).toMatch(/version 2 unsupported/);
    expect(bad.join("\n")).toMatch(/unknown gate 'evidense_kind'/);
    expect(bad.join("\n")).toMatch(/artifact needs kind/);
    expect(bad.join("\n")).toMatch(/field_set needs field/);
    expect(bad.join("\n")).toMatch(/teleport: unknown transition/);
    expect(bad.join("\n")).toMatch(/when\.colour: unknown condition/);
    expect(bad.join("\n")).toMatch(/min must be a positive integer/);
    expect(bad.join("\n")).toMatch(/groom must be boolean/);
    // Gates on transitions the stores don't enforce would make the view lie — refuse them.
    const unenforced = validateLifecyclePolicy({ pipelines: { bug: { transitions: { release: { require: [{ gate: "artifact", kind: "spec" }] } } } } });
    expect(unenforced.join("\n")).toMatch(/release: pipeline gates are only enforced on claim, complete/);
  });

  it("loadPolicy refuses an invalid lifecycle at load time", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-lc-"));
    try {
      const p = join(dir, "policy.json");
      writeFileSync(p, JSON.stringify({ lifecycle: { pipelines: { bug: { transitions: { complete: { require: [{ gate: "nope" }] } } } } } }));
      expect(() => loadPolicy(p)).toThrow(LifecycleConfigError);
      writeFileSync(p, JSON.stringify(BUG_PIPELINE));
      expect(loadPolicy(p).lifecycle?.pipelines?.bug).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("lifecycleDefinition resolves pipelines per type; enabled:false turns pipelines off", () => {
    const bug = lifecycleDefinition(BUG_PIPELINE as any, "bug");
    expect(bug.pipeline).toBe("bug");
    expect(bug.transitions.find(t => t.id === "complete")!.pipeline_gates).toEqual([{ gate: "evidence_kind", kind: "smoke_test", exit_code: 0 }]);
    const feature = lifecycleDefinition(BUG_PIPELINE as any, "feature");
    expect(feature.pipeline).toBeNull();
    expect(feature.transitions.every(t => t.pipeline_gates.length === 0)).toBe(true);
    const off = lifecycleDefinition({ lifecycle: { ...BUG_PIPELINE.lifecycle, enabled: false } } as any, "bug");
    expect(off.pipeline).toBeNull();
    // Types named like Object.prototype members must not shadow the default pipeline.
    const withDefault = { lifecycle: { pipelines: { default: BUG_PIPELINE.lifecycle.pipelines.bug } } } as any;
    for (const t of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(lifecycleDefinition(withDefault, t).pipeline).toBe("default");
    }
  });
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !PG_URL)(`lifecycle parity (${backend})`, () => {
    let store: IStore;
    let dir: string;
    let policyPath: string;
    let oldPolicy: string | undefined;
    const setPolicy = (p: object) => writeFileSync(policyPath, JSON.stringify(p));

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-lc-"));
      policyPath = join(dir, "policy.json");
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = policyPath;
      setPolicy({});
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(PG_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    const status = async (id: string, actor?: string) => await store.lifecycleStatus(id, actor) as LifecycleStatus;
    const verdict = async (id: string, transition: string, actor?: string) =>
      (await status(id, actor)).transitions.find(t => t.id === transition)!;
    /** Predict with the evaluator, then act with the store: they must agree. */
    async function agree(id: string, transition: string, actor: string, act: () => Promise<any>) {
      const v = await verdict(id, transition, actor);
      const res = await act();
      expect({ allowed: v.allowed, error: !!res?.error }, `${transition} ${JSON.stringify(v.unmet)} vs ${JSON.stringify(res)}`)
        .toEqual({ allowed: !res?.error, error: !!res?.error });
      return { v, res };
    }
    const prove = (id: string, agent: string, ac_ids: string[], kind = "test_run") =>
      store.reportEvidence({ task_id: id, agent_id: agent, kind, exit_code: 0, output: "ok", ac_ids });

    it("claim: open → claimed; lease held by another refuses; re-claim by holder allowed", async () => {
      const t = await store.createTask({ title: "lc claim", ac_ids: ["a1"] });
      expect((await status(t.id)).stage).toBe("open");
      await agree(t.id, "claim", "alice", () => store.claimTask(t.id, "alice"));
      expect((await status(t.id)).stage).toBe("claimed");
      const { v, res } = await agree(t.id, "claim", "bob", () => store.claimTask(t.id, "bob"));
      expect(v.unmet[0].gate).toBe("lease_available");
      expect(res.error).toMatch(/claimed by alice/);
      await agree(t.id, "claim", "alice", () => store.claimTask(t.id, "alice"));
    });

    it("claim: unfinished dependency and DoR gates match the store", async () => {
      const blocker = await store.createTask({ title: "lc blocker", ac_ids: ["b"] });
      const dep = await store.createTask({ title: "lc dependent", ac_ids: ["d"], blocked_by: [blocker.id] });
      const { v, res } = await agree(dep.id, "claim", "alice", () => store.claimTask(dep.id, "alice"));
      expect(v.unmet.map(u => u.gate)).toContain("deps_satisfied");
      expect(v.unmet[0].reason).toBe(res.error);

      setPolicy({ dor: { require_estimate: true } });
      const raw = await store.createTask({ title: "lc not ready", ac_ids: ["r"] });
      const dor = await agree(raw.id, "claim", "alice", () => store.claimTask(raw.id, "alice"));
      expect(dor.v.unmet[0].gate).toBe("dor_ready");
      expect(dor.v.unmet[0].reason).toBe(dor.res.error);
    });

    it("claim: review independence matches the store", async () => {
      const subject = await store.createTask({ title: "lc subject", ac_ids: ["s"] });
      await store.claimTask(subject.id, "impl");
      await prove(subject.id, "impl", ["s"]);
      expect(await store.completeTask(subject.id, "impl", true)).toHaveProperty("completed", subject.id);
      const review = await store.createTask({ title: "lc review", review_of: subject.id, ac_ids: ["r"] });
      const own = await agree(review.id, "claim", "impl", () => store.claimTask(review.id, "impl"));
      expect(own.v.unmet[0]).toMatchObject({ gate: "review_independent", source: "builtin" });
      expect(own.v.unmet[0].reason).toBe(own.res.error);
      await agree(review.id, "claim", "reviewer", () => store.claimTask(review.id, "reviewer"));
    });

    it("complete: claim ownership, unproven ACs, no-evidence and DoD gates match the store", async () => {
      const t = await store.createTask({ title: "lc complete", ac_ids: ["x", "y"] });
      await store.claimTask(t.id, "alice");
      const other = await agree(t.id, "complete", "bob", () => store.completeTask(t.id, "bob", true));
      expect(other.v.unmet[0].gate).toBe("not_claimed_by_other");
      await prove(t.id, "alice", ["x"]);
      const partial = await agree(t.id, "complete", "alice", () => store.completeTask(t.id, "alice", true));
      expect(partial.v.unmet[0]).toMatchObject({ gate: "acs_proven", reason: partial.res.error });
      expect((await status(t.id, "alice")).required_evidence.unproven_ac_ids).toEqual(["y"]);
      await prove(t.id, "alice", ["y"]);
      await agree(t.id, "complete", "alice", () => store.completeTask(t.id, "alice", true));
      expect((await status(t.id)).stage).toBe("done");

      const bare = await store.createTask({ title: "lc no acs" });
      const none = await agree(bare.id, "complete", "alice", () => store.completeTask(bare.id, "alice", true));
      expect(none.v.unmet[0]).toMatchObject({ gate: "evidence_present", reason: none.res.error });

      setPolicy({ enforcement: "block", dod: { feature: { artifacts: ["design"] } } });
      const f = await store.createTask({ title: "lc dod", type: "feature", ac_ids: ["f"] });
      await prove(f.id, "alice", ["f"]);
      const dod = await agree(f.id, "complete", "alice", () => store.completeTask(f.id, "alice", true));
      expect(dod.v.unmet[0]).toMatchObject({ gate: "dod", reason: dod.res.error });
    });

    it("complete: sweeper close-out and groom exit gates match the store", async () => {
      const bare = await store.createTask({ title: "lc sweeper" });
      await prove(bare.id, "alice", []);
      const sw = await agree(bare.id, "complete", "sweeper", () => store.completeTask(bare.id, "sweeper", true));
      expect(sw.v.unmet[0]).toMatchObject({ gate: "sweeper_close_out", reason: sw.res.error });

      const groom = await store.createTask({ title: "lc groom", type: "groom", ac_ids: ["g"] });
      await store.createTask({ title: "lc unready subject", type: "feature", blocked_by: [groom.id] });
      await prove(groom.id, "groomer", ["g"]);
      const g = await agree(groom.id, "complete", "groomer", () => store.completeTask(groom.id, "groomer", true));
      expect(g.v.unmet[0]).toMatchObject({ gate: "groom_exit", reason: g.res.error });
    });

    it("release, lease expiry, reopen and reconciliation match the store", async () => {
      const t = await store.createTask({ title: "lc release", ac_ids: ["a"] });
      const notHeld = await agree(t.id, "release", "alice", () => store.releaseTask(t.id, "alice", true));
      expect(notHeld.v.applicable).toBe(false); // open → open is not a transition
      expect(notHeld.v.unmet[0].gate).toBe("claim_held_by_actor");
      await store.claimTask(t.id, "alice");
      await agree(t.id, "release", "bob", () => store.releaseTask(t.id, "bob", true));
      await agree(t.id, "release", "alice", () => store.releaseTask(t.id, "alice", true));
      expect((await status(t.id)).stage).toBe("open");

      // Lease expiry: a negative ttl leaves an already-expired claim.
      await store.claimTask(t.id, "alice", -60);
      const exp = await verdict(t.id, "lease_expiry");
      expect(exp.allowed).toBe(true);
      expect((await verdict(t.id, "claim", "bob")).allowed).toBe(true); // expired lease is takeable
      expect((await store.sweepExpiredClaims()).reclaimed).toContain(t.id);
      expect((await status(t.id)).stage).toBe("open");

      // Reopen: refused unless stored status is blocked.
      const notBlocked = await verdict(t.id, "reopen", "op");
      expect(notBlocked.applicable).toBe(false);
      expect(notBlocked.unmet.map(u => u.gate)).toContain("stored_blocked");
      expect((await store.reopenTask(t.id, "op")).error).toMatch(/not blocked/);
      await store.setTaskStatus(t.id, "blocked", "op");
      expect((await status(t.id)).stage).toBe("blocked");
      await agree(t.id, "reopen", "op", () => store.reopenTask(t.id, "op", "test"));

      // Reconciliation: in_review needs delivery; the evaluator predicts which
      // in_review tasks reconcileInReview will move.
      const r = await store.createTask({ title: "lc review gate", ac_ids: ["r"] });
      const undelivered = await verdict(r.id, "submit_review");
      expect(undelivered.unmet[0].gate).toBe("delivered");
      expect((await store.setTaskStatus(r.id, "in_review", "sys"))?.error).toBeTruthy();
      await prove(r.id, "alice", ["r"]);
      expect((await verdict(r.id, "submit_review")).allowed).toBe(true);
      await store.setTaskStatus(r.id, "in_review", "sys");
      const rec = await verdict(r.id, "reconcile");
      const { reconciled } = await store.reconcileInReview("sweeper");
      expect(reconciled.includes(r.id)).toBe(rec.allowed);
      expect(rec.allowed).toBe(false); // delivered work stays in review
    });

    it("custom per-type pipeline from policy data is enforced and reported (no code changes)", async () => {
      setPolicy(BUG_PIPELINE);
      const bug = await store.createTask({ title: "lc bug", type: "bug", ac_ids: ["fix"] });
      const feat = await store.createTask({ title: "lc feature", type: "feature", ac_ids: ["f"] });

      // claim gate: reproduction spec artifact, bug only.
      const blocked = await agree(bug.id, "claim", "alice", () => store.claimTask(bug.id, "alice"));
      expect(blocked.v.unmet).toEqual([{ gate: "artifact", source: "pipeline", reason: "bug needs a reproduction spec artifact" }]);
      expect(blocked.res.error).toMatch(/lifecycle gate not met \(bug pipeline, claim\)/);
      const fs = await status(feat.id);
      expect(fs.pipeline).toBeNull();
      await agree(feat.id, "claim", "alice", () => store.claimTask(feat.id, "alice"));

      await store.postArtifact({ task_id: bug.id, agent_id: "alice", kind: "spec", content: "repro: ..." });
      await agree(bug.id, "claim", "alice", () => store.claimTask(bug.id, "alice"));

      // complete gate: passing smoke_test evidence, on top of the AC proof.
      await prove(bug.id, "alice", ["fix"]);
      const st = await status(bug.id, "alice");
      expect(st.pipeline).toBe("bug");
      expect(st.next_allowed).not.toContain("complete");
      expect(st.blockers).toEqual([{ gate: "evidence_kind", source: "pipeline", reason: "missing evidence kind: smoke_test with exit_code 0" }]);
      const refused = await agree(bug.id, "complete", "alice", () => store.completeTask(bug.id, "alice", true));
      expect(refused.res.error).toMatch(/smoke_test/);
      await store.reportEvidence({ task_id: bug.id, agent_id: "alice", kind: "smoke_test", exit_code: 1, output: "fail" });
      expect((await store.completeTask(bug.id, "alice", true)).error).toMatch(/smoke_test/);
      await store.reportEvidence({ task_id: bug.id, agent_id: "alice", kind: "smoke_test", exit_code: 0, output: "pass" });
      expect((await status(bug.id, "alice")).next_allowed).toContain("complete");
      await agree(bug.id, "complete", "alice", () => store.completeTask(bug.id, "alice", true));

      // Features are untouched by the bug pipeline.
      await prove(feat.id, "alice", ["f"]);
      await agree(feat.id, "complete", "alice", () => store.completeTask(feat.id, "alice", true));

      // Turning the engine off restores built-in behaviour.
      setPolicy({ lifecycle: { ...BUG_PIPELINE.lifecycle, enabled: false } });
      const bug2 = await store.createTask({ title: "lc bug off", type: "bug", ac_ids: ["z"] });
      expect((await store.claimTask(bug2.id, "alice")).error).toBeUndefined();
    });

    it("independent_evidence: the implementer's own review never passes, even when someone else closes", async () => {
      setPolicy({ lifecycle: { pipelines: { feature: { transitions: { complete: { require: [{ gate: "independent_evidence", kind: "review" }] } } } } } });
      const t = await store.createTask({ title: "lc indep", type: "feature", ac_ids: ["x"] });
      await store.claimTask(t.id, "alice");
      await prove(t.id, "alice", ["x"]);
      await store.reportEvidence({ task_id: t.id, agent_id: "alice", kind: "review", exit_code: 0, output: "lgtm (self)" });
      await store.releaseTask(t.id, "alice");
      // Unclaimed now: the closer (bob / sweeper) must not become the "implementer".
      for (const closer of ["bob", "sweeper"]) {
        const r = await agree(t.id, "complete", closer, () => store.completeTask(t.id, closer, true));
        expect(r.v.allowed).toBe(false);
        expect(r.res.error).toMatch(/independent_evidence|other than alice/);
      }
      await store.reportEvidence({ task_id: t.id, agent_id: "bob", kind: "review", exit_code: 0, output: "lgtm" });
      await agree(t.id, "complete", "bob", () => store.completeTask(t.id, "bob", true));
      // Never claimed, no implementation evidence, synced creator: the implementer is
      // unknowable, so even a review fails closed rather than counting as independent.
      const orphan = await store.createTask({ title: "lc indep orphan", type: "feature", created_by: "github-sync" } as any);
      await store.reportEvidence({ task_id: orphan.id, agent_id: "carol", kind: "review", exit_code: 0, output: "lgtm" });
      const o = await agree(orphan.id, "complete", "carol", () => store.completeTask(orphan.id, "carol", true));
      expect(o.res.error).toMatch(/cannot determine the implementer/);
    });

    it("observability: stage, next allowed, blockers, required evidence, side-effect status", async () => {
      const blocker = await store.createTask({ title: "lc obs blocker", ac_ids: ["b"] });
      const dep = await store.createTask({ title: "lc obs dep", ac_ids: ["d"], blocked_by: [blocker.id] });
      const s = await status(dep.id, "alice");
      expect(s).toMatchObject({ schema_version: LIFECYCLE_SCHEMA_VERSION, task_id: dep.id, stage: "open", display_status: "blocked", claim: null });
      expect(s.next_allowed).not.toContain("claim");
      expect(s.blockers.map(b => b.gate)).toEqual(["deps_satisfied"]);
      expect(s.required_evidence.unproven_ac_ids).toEqual(["d"]);
      expect(s.transitions.map(t => t.id)).toEqual(BUILTIN_LIFECYCLE.transitions.map(t => t.id));

      await store.claimTask(blocker.id, "alice");
      expect((await status(blocker.id, "alice")).claim?.agent_id).toBe("alice");
      expect((await status(blocker.id, "alice")).next_allowed).toEqual(expect.arrayContaining(["release", "block"]));
      await prove(blocker.id, "alice", ["b"]);
      await store.completeTask(blocker.id, "alice", true);
      const effects = (await status(blocker.id)).side_effects;
      expect(effects.find(e => e.effect === "unblock_dependents")).toMatchObject({ status: "ran", last_action: "unblocked" });
      expect(effects.find(e => e.effect === "audit")?.status).toBe("untracked");
      const after = await status(dep.id, "alice");
      expect(after.display_status).toBe("open");
      expect(after.next_allowed).toContain("claim");
      expect((await store.lifecycleStatus("nope-404"))).toHaveProperty("error");
    });
  });
}
