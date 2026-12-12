// gh-94: work-class capability matrix — allow / deny / prefer paths at the
// claim gate, the dispatcher, idle-sweep reassignment, and review routing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import Database from "better-sqlite3";
import type { IStore } from "../src/istore.js";
import {
  capabilityError, capabilityFor, capabilityRouting, capabilitySqlFilter, costTierOf, getCapabilities, orderByPreference, roleOf,
} from "../src/capabilities.js";
import { chooseReassignAgent, chooseReviewer, nextTaskMessage } from "../src/dispatcher.js";
import type { Policy } from "../src/policy.js";

const policyWith = (capabilities: unknown): Policy => ({ dod: {}, enforcement: "observe", capabilities } as Policy);

const MATRIX = {
  claude: { roles: ["review"], review_kind: ["code"] },
  kimi: { roles: ["develop"], types: ["feature", "bug"] },
  codex: { roles: ["develop", "design"], estimates: ["S", "M", "L"], prefer: { roles: ["design"] } },
  devin: { roles: ["develop"], cost_tier: "free", types: ["feature"] },
  "special@box": {},
  "*": { roles: ["triage", "groom"] },
};

describe("capabilities policy (pure)", () => {
  const caps = getCapabilities(policyWith(MATRIX));

  it("is inactive when the block is absent, empty, or malformed", () => {
    expect(getCapabilities(policyWith(undefined)).active).toBe(false);
    expect(getCapabilities(policyWith({})).active).toBe(false);
    expect(getCapabilities(policyWith(["claude"])).active).toBe(false);
    expect(getCapabilities(policyWith({ claude: "review" })).active).toBe(false);
    expect(capabilityError("claude@x", { type: "feature" }, getCapabilities(policyWith(undefined)))).toBeNull();
  });

  it("fails closed on a malformed allow-list and reads a bare string as one item (grok P1 on 915d17f)", () => {
    const str = getCapabilities(policyWith({ claude: { roles: "review", types: "review" } }));
    expect(capabilityFor("claude@x", str)?.roles).toEqual(["review"]);
    expect(capabilityError("claude@x", { type: "feature" }, str)).toMatch(/role "develop".*allowed: review/);
    expect(capabilityError("claude@x", { type: "review" }, str)).toBeNull();
    for (const bad of [42, true, { review: true }]) {
      for (const field of ["roles", "types", "review_kind", "estimates"]) {
        const c = getCapabilities(policyWith({ claude: { [field]: bad } }));
        const task = field === "review_kind" ? { type: "review", review_kind: "code" }
          : field === "estimates" ? { type: "feature", estimate: "S" } : { type: "feature" };
        expect(capabilityError("claude@x", task, c), `${field}=${JSON.stringify(bad)}`).toMatch(/allowed: none/);
        expect(capabilitySqlFilter(["claude@x"], c)?.sql, `${field} sql`).toContain("1=0");
      }
    }
    // a list with a non-string entry is malformed as a whole (grok P2 on 8a08b14)
    expect(capabilityError("claude@x", { type: "review" }, getCapabilities(policyWith({ claude: { roles: ["review", 1] } })))).toMatch(/allowed: none/);
    // null still means "no restriction" for that field
    expect(capabilityError("claude@x", { type: "feature" }, getCapabilities(policyWith({ claude: { roles: null } })))).toBeNull();
  });

  it("resolves exact agent_id over harness over '*'", () => {
    expect(capabilityFor("special@box", caps)).toMatchObject({ roles: undefined });
    expect(capabilityFor("kimi@laptop", caps)?.roles).toEqual(["develop"]);
    expect(capabilityFor("grok@desk", caps)?.roles).toEqual(["triage", "groom"]);
    expect(capabilityFor("Kimi@Laptop", caps)?.types).toEqual(["feature", "bug"]);
  });

  it("maps task types to lifecycle roles", () => {
    expect(roleOf("review")).toBe("review");
    expect(roleOf("architecture")).toBe("design");
    expect(roleOf("triage")).toBe("triage");
    expect(roleOf("feature")).toBe("develop");
    expect(roleOf("docs")).toBe("develop");
    expect(roleOf(null)).toBe("develop");
  });

  it("allows in-class work and denies role, type, review_kind, and estimate mismatches", () => {
    expect(capabilityError("kimi@a", { type: "bug", estimate: "M" }, caps)).toBeNull();
    expect(capabilityError("claude@a", { type: "review", review_kind: "code" }, caps)).toBeNull();
    expect(capabilityError("grok@a", { type: "triage" }, caps)).toBeNull();
    expect(capabilityError("special@box", { type: "review", review_kind: "design" }, caps)).toBeNull();
    expect(capabilityError("dispatcher", { type: "feature" }, caps)).toBeNull();

    expect(capabilityError("claude@a", { type: "feature" }, caps)).toMatch(/role "develop".*allowed: review/);
    expect(capabilityError("kimi@a", { type: "docs" }, caps)).toMatch(/task type "docs"/);
    expect(capabilityError("kimi@a", { type: "review", review_kind: "code" }, caps)).toMatch(/role "review"/);
    expect(capabilityError("claude@a", { type: "review", review_kind: "design" }, caps)).toMatch(/review_kind "design"/);
    expect(capabilityError("codex@a", { type: "feature", estimate: "XL" }, caps)).toMatch(/estimate "XL"/);
    // a review_kind allow-list also refuses a standalone review with no kind (codex P2 on e3fb39f)
    expect(capabilityError("claude@a", { type: "review", review_kind: null }, caps)).toMatch(/review with no review_kind.*allowed: code/);
    expect(capabilityError("claude@a", { type: "review" }, caps)).toMatch(/no review_kind/);
    expect(capabilityError("claude@a", { type: "review", review_kind: null }, getCapabilities(policyWith({ claude: { review_kind: [] } })))).toMatch(/allowed: none/);
    expect(capabilityError("special@box", { type: "review", review_kind: null }, caps)).toBeNull();
    expect(capabilityError("codex@a", { type: "feature", estimate: null }, caps)).toBeNull();
    expect(capabilityError("grok@a", { type: "feature" }, caps)).toMatch(/not allowed role "develop"/);
  });

  it("capabilitySqlFilter selects exactly the rows the JS gate admits (pool gate before LIMIT)", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, type TEXT, review_kind TEXT, estimate TEXT, status TEXT)");
    const ins = db.prepare("INSERT INTO tasks (type, review_kind, estimate, status) VALUES (?,?,?,?)");
    const rows: Array<{ id: number; type: string | null; review_kind: string | null; estimate: string | null; status: string }> = [];
    for (const type of [null, "", "feature", " Bug ", "docs", "review", "REVIEW", "design", "architecture", "triage", "groom", "verify", "weird"])
      for (const review_kind of [null, "", "code", " Design "])
        for (const estimate of [null, "", "S", "m", "XL"])
          for (const status of ["open", "claimed"]) {
            const id = Number(ins.run(type, review_kind, estimate, status).lastInsertRowid);
            rows.push({ id, type, review_kind, estimate, status });
          }
    const agentSets = [
      ["claude@n"], ["kimi@n"], ["codex@n"], ["devin@n"], ["grok@n"], ["claude@n", "kimi@n"],
      ["codex@n", "devin@n", "grok@n"], ["special@box"], ["claude@n", "special@box"],
    ];
    const matrices = [MATRIX, { claude: { roles: [] } }, { claude: { types: [], review_kind: [] } },
      { claude: { roles: ["develop", "review"], review_kind: ["design"], estimates: ["s", "XL"] } }];
    for (const m of matrices) {
      const c = getCapabilities(policyWith(m));
      for (const agents of agentSets) {
        const expected = rows
          .filter(r => r.status === "claimed" || agents.some(a => !capabilityError(a, r, c)))
          .map(r => r.id);
        const f = capabilitySqlFilter(agents, c);
        const got = f
          ? (db.prepare(`SELECT id FROM tasks WHERE ${f.sql} ORDER BY id`).all(...f.params) as Array<{ id: number }>).map(r => r.id)
          : rows.map(r => r.id);
        expect(got, `${JSON.stringify(m)} / ${agents.join(",")}`).toEqual(expected);
      }
    }
    expect(capabilitySqlFilter(["claude@n"], getCapabilities(policyWith(undefined)))).toBeNull();
    expect(capabilitySqlFilter([], caps)).toBeNull();
    db.close();
  });

  it("capabilitySqlFilter with `now` exempts only claimed rows with a live lease; expired claims are gated like open work", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, type TEXT, review_kind TEXT, estimate TEXT, status TEXT)");
    db.exec("CREATE TABLE claims (task_id TEXT PRIMARY KEY, agent_id TEXT, lease_expires TEXT NOT NULL)");
    const now = new Date().toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const rows: Array<{ id: string; type: string; status: string; live: boolean }> = [];
    for (const type of ["feature", "docs", "review"])
      for (const [status, lease] of [["open", null], ["claimed", past], ["claimed", future]] as const) {
        const id = `${type}-${status}-${lease === future ? "live" : lease ? "expired" : "none"}`;
        db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?)").run(id, type, null, "", status);
        if (lease) db.prepare("INSERT INTO claims VALUES (?,?,?)").run(id, "claude@n", lease);
        rows.push({ id, type, status, live: lease === future });
      }
    const c = getCapabilities(policyWith({ claude: { roles: ["develop"], types: ["feature"] } }));
    const f = capabilitySqlFilter(["claude@n"], c, now)!;
    const got = (db.prepare(`SELECT id FROM tasks WHERE ${f.sql} ORDER BY id`).all(...f.params) as Array<{ id: string }>).map(r => r.id);
    const expected = rows.filter(r => (r.status === "claimed" && r.live) || !capabilityError("claude@n", r, c)).map(r => r.id).sort();
    expect(got).toEqual(expected);
    expect(got).toContain("docs-claimed-live");          // live holder exempt
    expect(got).not.toContain("docs-claimed-expired");   // stale claim on barred work is gated
    expect(got).toContain("feature-claimed-expired");    // stale claim on allowed work still eligible
    db.close();
  });

  it("orders preferred tasks first and keeps priority order otherwise", () => {
    const tasks = [
      { id: "f1", type: "feature" },
      { id: "a1", type: "architecture" },
      { id: "f2", type: "feature" },
    ];
    expect(orderByPreference("codex@a", tasks, caps).map(t => t.id)).toEqual(["a1", "f1", "f2"]);
    expect(orderByPreference("kimi@a", tasks, caps).map(t => t.id)).toEqual(["f1", "a1", "f2"]);
    expect(orderByPreference("codex@a", tasks, getCapabilities(policyWith(undefined)))).toBe(tasks);
  });

  it("uses cost_tier overrides, else the harness tier", () => {
    const cheapClaude = getCapabilities(policyWith({ claude: { cost_tier: "free" }, codex: { cost_tier: 2 } }));
    expect(costTierOf("claude@a", cheapClaude)).toBe(0);
    expect(costTierOf("codex@a", cheapClaude)).toBe(2);
    expect(costTierOf("grok@a", cheapClaude)).toBe(1);
    expect(costTierOf("devin@a", caps)).toBe(0);
  });

  it("reassigns only within the allowed set, cheapest tier before workload", () => {
    const agents = [
      { id: "claude@a", workload: 0 },
      { id: "kimi@a", workload: 3 },
      { id: "devin@a", workload: 5 },
    ];
    const feature = capabilityRouting({ type: "feature" }, caps);
    expect(chooseReassignAgent({ assignee: "x", agents, max: 0, ...feature })).toBe("devin@a");
    const bug = capabilityRouting({ type: "bug" }, caps);
    expect(chooseReassignAgent({ assignee: "x", agents, max: 0, ...bug })).toBe("kimi@a");
    const docs = capabilityRouting({ type: "docs" }, caps);
    expect(chooseReassignAgent({ assignee: "x", agents, max: 0, ...docs })).toBeNull();
    // No capabilities: unchanged least-workload behaviour.
    expect(chooseReassignAgent({ assignee: "x", agents, max: 0 })).toBe("claude@a");
  });

  it("requires both a different harness and the review role for reviewers", () => {
    const review = capabilityRouting({ type: "review", review_kind: "code" }, caps);
    const base = { max: 0, requireDifferentHarness: true, preferStronger: true, designReview: false };
    expect(chooseReviewer({
      ...base, ...review, implementer: "kimi@a",
      agents: [{ id: "kimi@b", workload: 0 }, { id: "claude@a", workload: 9 }, { id: "codex@a", workload: 0 }],
    })).toBe("claude@a");
    // Only the implementer's harness holds the review role → stays open.
    const claudeOnly = capabilityRouting({ type: "review", review_kind: "code" },
      getCapabilities(policyWith({ claude: { roles: ["review"] }, "*": { roles: ["develop"] } })));
    expect(chooseReviewer({
      ...base, ...claudeOnly, implementer: "claude@a",
      agents: [{ id: "claude@b", workload: 0 }, { id: "codex@a", workload: 0 }],
    })).toBeNull();
    // Without capabilities codex would have been picked.
    expect(chooseReviewer({
      ...base, implementer: "claude@a",
      agents: [{ id: "claude@b", workload: 0 }, { id: "codex@a", workload: 0 }],
    })).toBe("codex@a");
  });
});

describe("capabilities docs", () => {
  it("documents the policy block and the dispatch stage", () => {
    const harness = readFileSync(new URL("../docs/multi-harness.md", import.meta.url), "utf8");
    const flow = readFileSync(new URL("../docs/process-flow.md", import.meta.url), "utf8");
    expect(harness).toMatch(/## Capabilities/);
    expect(harness).toMatch(/cost_tier/);
    expect(flow).toMatch(/policy\.capabilities/);
    expect(flow).toMatch(/\| Capabilities \| `capabilities`/);
  });
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} capabilities`, () => {
    let store: IStore;
    let dir: string;
    let policyPath: string;
    let oldPolicy: string | undefined;

    const basePolicy = {
      dod: { default: { evidence: ["test_run"] } },
      enforcement: "observe",
      dor: { require_type: true, require_ac_ids: true, require_estimate: true },
      dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
    };

    function writePolicy(capabilities?: unknown) {
      writeFileSync(policyPath, JSON.stringify({ ...basePolicy, ...(capabilities ? { capabilities } : {}) }));
    }

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-caps-"));
      policyPath = join(dir, "policy.json");
      writePolicy();
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = policyPath;
      store = backend === "sqlite"
        ? new SqliteStore(join(dir, "store.db"))
        : await PgStore.connect(process.env.DATABASE_URL!);
    });

    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    async function ready(title: string, extra: Record<string, unknown> = {}) {
      return store.createTask({
        title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal", ...extra,
      });
    }

    async function finish(id: string, agentId: string) {
      await store.reportEvidence({ task_id: id, agent_id: agentId, kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
      return store.completeTask(id, agentId) as any;
    }

    /** Make an agent a known, recent actor (runs before capabilities apply). */
    async function register(agentId: string, times = 1) {
      for (let i = 0; i < times; i++) {
        const task = await ready(`reg-${agentId}-${i}`, { priority: 4 });
        await store.claimTask(task.id, agentId);
        expect((await finish(task.id, agentId)).error).toBeUndefined();
      }
    }

    it("claim_task allows in-class claims and refuses out-of-class claims with a clear error", async () => {
      writePolicy(MATRIX);
      const feature = await ready("feature");
      const docs = await ready("docs", { type: "docs" });
      const triage = await ready("triage", { type: "triage" });

      expect(await store.claimTask(feature.id, "kimi@laptop")).toMatchObject({ agent_id: "kimi@laptop" });
      const denied = await store.claimTask(docs.id, "kimi@laptop") as { error?: string };
      expect(denied.error).toMatch(new RegExp(`cannot claim task ${docs.id}: agent kimi@laptop is not allowed task type "docs"`));
      expect((await store.getTask(docs.id)).claim).toBeNull();
      expect((await store.claimTask(docs.id, "claude@minipc") as any).error).toMatch(/role "develop"/);
      expect(await store.claimTask(triage.id, "grok@desk")).toMatchObject({ agent_id: "grok@desk" });
    });

    it("does not gate claims when no capabilities block is set", async () => {
      const docs = await ready("docs", { type: "docs" });
      expect(await store.claimTask(docs.id, "claude@minipc")).toMatchObject({ agent_id: "claude@minipc" });
    });

    it("lets a holder renew after the policy tightens but refuses a new claimant", async () => {
      const feature = await ready("feature");
      await store.claimTask(feature.id, "claude@minipc", 1);
      writePolicy(MATRIX);
      expect(await store.claimTask(feature.id, "claude@minipc")).toMatchObject({ agent_id: "claude@minipc" });
      const t = await ready("other");
      expect((await store.claimTask(t.id, "claude@other") as any).error).toMatch(/not allowed role "develop"/);
    });

    it("re-gates a holder whose lease has expired (grok P1 on 915d17f)", async () => {
      const feature = await ready("feature");
      await store.claimTask(feature.id, "claude@minipc", -60); // lease already expired, row not yet swept
      writePolicy(MATRIX);
      const res = await store.claimTask(feature.id, "claude@minipc") as any;
      expect(res.error).toMatch(/cannot claim task .*not allowed role "develop"/);
      // an in-class holder with an expired lease may still reclaim
      const bug = await ready("bug", { type: "bug" });
      writePolicy();
      await store.claimTask(bug.id, "kimi@laptop", -60);
      writePolicy(MATRIX);
      expect(await store.claimTask(bug.id, "kimi@laptop")).toMatchObject({ agent_id: "kimi@laptop" });
    });

    it("renew_lease re-gates an expired lease but renews a live one (grok P1 on 8a08b14)", async () => {
      const stale = await ready("stale");
      const live = await ready("live");
      await store.claimTask(stale.id, "claude@minipc", -60);
      await store.claimTask(live.id, "claude@minipc");
      writePolicy(MATRIX);
      expect((await store.renewLease(stale.id, "claude@minipc") as any).error).toMatch(/cannot renew expired lease .*not allowed role "develop"/);
      expect((await store.claimTask(stale.id, "claude@minipc") as any).error).toMatch(/not allowed role "develop"/);
      expect(await store.renewLease(live.id, "claude@minipc")).toMatchObject({ task_id: live.id });
      // an in-class agent may still revive its expired lease
      writePolicy();
      const bug = await ready("bug", { type: "bug" });
      await store.claimTask(bug.id, "kimi@laptop", -60);
      writePolicy(MATRIX);
      expect(await store.renewLease(bug.id, "kimi@laptop")).toMatchObject({ task_id: bug.id });
    });

    it("dispatches only allowed tasks, preferred first", async () => {
      writePolicy(MATRIX);
      const docs = await ready("docs", { type: "docs", priority: 0 });
      const feat = await ready("feat", { priority: 2 });
      const mine = await ready("mine");
      await store.claimTask(mine.id, "kimi@laptop");
      const result = await finish(mine.id, "kimi@laptop");
      expect(result.dispatched).toEqual({ task_id: feat.id, agent_id: "kimi@laptop" });
      expect((await store.getTask(docs.id)).claim).toBeNull();

      const later = await ready("later-feature", { priority: 0 });
      const arch = await ready("arch", { type: "architecture", priority: 3 });
      const codexWork = await ready("codex-work", { priority: 4 });
      await store.claimTask(codexWork.id, "codex@laptop");
      const codexResult = await finish(codexWork.id, "codex@laptop");
      expect(codexResult.dispatched).toEqual({ task_id: arch.id, agent_id: "codex@laptop" });
      expect((await store.getTask(later.id)).claim).toBeNull();
    });

    it("routes reviews only to agents holding the review role on a different harness", async () => {
      await register("claude@minipc");
      await register("codex@laptop");
      writePolicy({
        claude: { roles: ["develop"] },
        codex: { roles: ["review"] },
        grok: { roles: ["develop"] },
      });
      const feature = await ready("feature");
      await store.claimTask(feature.id, "grok@alandesktop");
      const review = await store.createTask({
        title: "review feature", review_of: feature.id, ac_ids: ["ac"], estimate: "S", priority: 1,
      });
      await finish(feature.id, "grok@alandesktop");
      // claude is stronger but lacks the review role; codex gets it.
      expect((await store.getTask(review.id)).claim.agent_id).toBe("codex@laptop");
      expect((await store.inbox("codex@laptop")).map((m: any) => m.body)).toContain(nextTaskMessage(review.id));
    });

    it("leaves a review open when the only review-role agent shares the implementer's harness", async () => {
      await register("claude@minipc");
      await register("grok@other");
      writePolicy({ claude: { roles: ["develop"] }, grok: { roles: ["develop", "review"] } });
      const feature = await ready("feature");
      await store.claimTask(feature.id, "grok@alandesktop");
      const review = await store.createTask({
        title: "review feature", review_of: feature.id, ac_ids: ["ac"], estimate: "S", priority: 1,
      });
      await finish(feature.id, "grok@alandesktop");
      expect((await store.getTask(review.id)).claim).toBeNull();
      expect((await store.claimTask(review.id, "claude@minipc") as any).error).toMatch(/role "review"/);
    });

    it("idle-sweep reassigns within the allowed set, cheapest cost_tier first", async () => {
      await register("claude@minipc");
      await register("devin@swe", 3);
      await register("kimi@laptop");
      writePolicy(MATRIX);
      const feature = await ready("feature");
      await store.sendMessage("ghost@nowhere", "dispatcher", nextTaskMessage(feature.id), feature.id);
      const sweep = await store.sweepIdleDispatches();
      expect(sweep.reassigned).toEqual([feature.id]);
      // devin is busiest but free-tier; claude (least busy) is not allowed develop.
      expect((await store.getTask(feature.id)).claim.agent_id).toBe("devin@swe");
    });

    it("idle-sweep logs instead of assigning when no agent is allowed the task", async () => {
      await register("claude@minipc");
      writePolicy({ claude: { roles: ["review"] } });
      const docs = await ready("docs", { type: "docs" });
      await store.sendMessage("ghost@nowhere", "dispatcher", nextTaskMessage(docs.id), docs.id);
      const sweep = await store.sweepIdleDispatches();
      expect(sweep.reassigned).toEqual([]);
      expect(sweep.logged).toEqual([docs.id]);
      expect((await store.getTask(docs.id)).claim).toBeNull();
    });
  });
}
