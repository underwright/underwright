import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { getPartylineBridgePolicy } from "../src/policy.js";
import {
  estimateFromPoints,
  feedPartyline,
  normalizeQueue,
  parseAcChecklist,
  parseDepRefs,
  partylineBridgeTick,
  partylineReceipt,
  writeBackPartyline,
  type BridgeIssue,
} from "../src/partyline-bridge.js";

// gh-526: Partyline queue → board bridge.

describe("partyline bridge parsing", () => {
  it("normalizes queue output shapes and keeps rank order", () => {
    const items = normalizeQueue({ items: [
      { source_ref: "covasant/Aura#7069", title: "b", points: 8, priority: "P1", claimed_by: "alan@x" },
      { number: 7067, title: "a", points: "3", priority: 2 },
      { url: "https://github.com/covasant/Aura/issues/12", title: "c", claimed: true },
      { title: "no number" },
    ] }, "covasant/Aura");
    expect(items.map(i => i.number)).toEqual([7069, 7067, 12]);
    expect(items[0]).toMatchObject({ repo: "covasant/Aura", points: 8, priority: 1, claimed_by: "alan@x" });
    expect(items[1]).toMatchObject({ points: 3, priority: 2, claimed_by: null });
    expect(items[2].claimed_by).toBe("unknown");
  });

  it("parses Blocked by / Depends on / Child of refs, ignoring prose-only lines", () => {
    const body = [
      "Blocked by the reviewed native assessment",
      "Blocked by #7067 and other/repo#5",
      "Depends on: https://github.com/covasant/Aura/issues/40",
      "Child of #1",
      "Mentions #99 without a keyword",
    ].join("\n");
    expect(parseDepRefs(body, "covasant/Aura", ["blocked by", "depends on", "child of"])).toEqual([
      { repo: "covasant/Aura", number: 7067 },
      { repo: "other/repo", number: 5 },
      { repo: "covasant/Aura", number: 40 },
      { repo: "covasant/Aura", number: 1 },
    ]);
  });

  it("parses the AC checklist under its heading, falling back to checkboxes", () => {
    const body = "Intro\n\n## Acceptance criteria\n\n- [ ] Feed command imports the item\n- [x] No duplicates on repeat\n1. Third `thing`\n\n## Notes\n- not an ac";
    expect(parseAcChecklist(body).map(([k]) => k)).toEqual([
      "feed-command-imports-the-item", "no-duplicates-on-repeat", "third-thing",
    ]);
    expect(parseAcChecklist("- [ ] alpha\n- [ ] alpha\ntext").map(([k]) => k)).toEqual(["alpha", "alpha-2"]);
    expect(parseAcChecklist("nothing here")).toEqual([]);
  });

  it("maps points to estimates", () => {
    expect([1, 2, 3, 5, 8, null, 0].map(estimateFromPoints)).toEqual(["S", "S", "M", "M", "L", undefined, undefined]);
  });

  it("policy block: disabled by default, validated values, event overrides", () => {
    expect(getPartylineBridgePolicy({ dod: {}, enforcement: "warn" })).toMatchObject({ enabled: false, identity: "uw-fleet", max_feed_per_tick: 3 });
    const p = getPartylineBridgePolicy({
      dod: {}, enforcement: "warn",
      partyline_bridge: { enabled: true, repos: ["covasant/Aura", "bad repo"], max_feed_per_tick: 0, identity: "fleet@yoga", events: { done: false, blocked: "custom_evt" } },
    });
    expect(p).toMatchObject({ enabled: true, repos: ["covasant/Aura"], max_feed_per_tick: 3, identity: "fleet@yoga" });
    expect(p.events).toMatchObject({ fed: "claimed", done: false, blocked: "custom_evt" });
  });
});

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} partyline bridge feed + write-back`, () => {
    let store: any;
    let dir: string;
    let oldPolicy: string | undefined;
    let repo: string;
    let slug: string;
    let issues: Map<number, BridgeIssue>;
    let queue: any[];
    let calls: string[][];
    let failClaims: Set<number>;

    const policy = (extra: Record<string, unknown> = {}) => writeFileSync(process.env.UNDERWRIGHT_POLICY!, JSON.stringify({
      github_sync: { primary_repo: "uw/primary-repo" },
      partyline_bridge: { enabled: true, repos: [repo], identity: "uw-fleet", max_feed_per_tick: 5, ...extra },
    }));
    const issue = (n: number, body = "", extra: Partial<BridgeIssue> = {}) => issues.set(n, {
      number: n, title: `issue ${n}`, body, url: `https://github.com/${repo}/issues/${n}`, state: "OPEN", labels: [], ...extra,
    });
    const deps = () => ({
      partyline: (argv: string[]) => {
        calls.push(argv);
        if (argv[0] === "queue") return JSON.stringify(queue);
        if (argv[0] === "claim-issue" && failClaims.has(Number(argv[1]))) throw new Error("issue claimed by someone@else");
        return "ok";
      },
      fetchIssue: (r: string, n: number) => (r === repo ? issues.get(n) ?? null : null),
    });
    const id = (n: number) => `gh-${slug}-${n}`;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-pl-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      slug = `pl${randomUUID().slice(0, 8)}`;
      repo = `covasant/${slug}`;
      issues = new Map();
      queue = [];
      calls = [];
      failClaims = new Set();
      policy();
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("feeds a selection once with DoR fields, claims it under the fleet identity, and dedupes on repeat", async () => {
      issue(10, "Body\n\n## Acceptance criteria\n- [ ] first thing\n- [ ] second thing\n", { labels: [{ name: "bug" }] });
      queue = [{ source_ref: `${repo}#10`, title: "issue 10", points: 3, priority: "P1" }];

      const first = await feedPartyline(store, deps());
      expect(first.fed.map(f => f.id)).toEqual([id(10)]);
      const t = await store.getTask(id(10));
      expect(t).toMatchObject({ estimate: "M", priority: 1, type: "bug", created_by: "partyline-bridge", spec_ref: `https://github.com/${repo}/issues/10` });
      expect(t.ac_ids).toEqual(["first-thing", "second-thing"]);
      expect(calls).toContainEqual(["claim-issue", "10", "--agent", "uw-fleet"]);
      expect(calls).toContainEqual(["sprint", "record-event", "--issue", "10", "--type", "claimed"]);
      expect((await store.lastScheduleFiring(partylineReceipt(id(10))))?.slot).toBe("fed");
      const audit = (await store.auditLog(200)).filter((e: any) => e.action === "partyline_feed" && e.entity_id === id(10));
      expect(audit).toHaveLength(1);

      calls = [];
      const second = await feedPartyline(store, deps());
      expect(second.fed).toEqual([]);
      expect(second.skipped).toEqual([{ ref: `${repo}#10`, reason: `already on board as ${id(10)}` }]);
      expect(calls.some(c => c[0] === "claim-issue")).toBe(false);
    });

    it("skips a spec_ref already on the board under a different task id", async () => {
      issue(11);
      await store.createTask({ id: `manual-${slug}`, title: "hand-fed", spec_ref: `https://github.com/${repo}/issues/11` });
      queue = [{ number: 11, points: 1 }];
      const r = await feedPartyline(store, deps());
      expect(r.fed).toEqual([]);
      expect(r.skipped[0].reason).toBe(`already on board as manual-${slug}`);
      expect(await store.getTask(id(11))).toBeNull();
    });

    it("feeds an open prerequisite first and models the dep edge so the dependent cannot dispatch ahead", async () => {
      issue(7067, "## Acceptance criteria\n- [ ] assessment reviewed");
      issue(7069, "Blocked by #7067\n\n## Acceptance criteria\n- [ ] native build");
      issue(5, "Depends on #6"); // #6 closed → satisfied, no edge
      issue(6, "", { state: "CLOSED" });
      queue = [{ number: 7069, points: 8 }, { number: 5, points: 2 }];

      const r = await feedPartyline(store, deps());
      expect(r.fed.map(f => f.id)).toEqual([id(7067), id(7069), id(5)]);
      expect(r.fed[0].prerequisite_of).toBe(id(7069));
      const dependent = await store.getTask(id(7069));
      expect(dependent.blocked_by).toEqual([id(7067)]);
      expect(dependent.unfinished_blockers).toEqual([id(7067)]);
      expect(dependent.estimate).toBe("L");
      expect((await store.getTask(id(5))).blocked_by).toEqual([]);
      expect(await store.claimTask(id(7069), "agent@x")).toMatchObject({ error: expect.stringMatching(/blocked by unfinished/) });
      // claim order: prerequisite before dependent
      const claims = calls.filter(c => c[0] === "claim-issue").map(c => c[1]);
      expect(claims.indexOf("7067")).toBeLessThan(claims.indexOf("7069"));
    });

    it("does not feed a dependent whose prerequisite cannot be fed", async () => {
      issue(20, "Blocked by #21");
      issue(21);
      failClaims.add(21);
      queue = [{ number: 20, points: 1 }];
      const r = await feedPartyline(store, deps());
      expect(r.fed).toEqual([]);
      expect(r.skipped[0].reason).toMatch(/prerequisite .*#21: .*partyline claim failed/);
      expect(await store.getTask(id(20))).toBeNull();
      expect(calls.some(c => c[0] === "claim-issue" && c[1] === "20")).toBe(false);
    });

    it("respects foreign claims, skip labels, closed issues and the per-tick cap", async () => {
      policy({ max_feed_per_tick: 1, skip_labels: ["privileged"] });
      issue(30); issue(31, "", { labels: [{ name: "Privileged" }] }); issue(32, "", { state: "CLOSED" }); issue(33); issue(34);
      queue = [
        { number: 30, claimed_by: "alan@desktop" },
        { number: 31 }, { number: 32 }, { number: 33 }, { number: 34 },
      ];
      const r = await feedPartyline(store, deps());
      expect(r.fed.map(f => f.id)).toEqual([id(33)]);
      expect(r.skipped).toEqual([
        { ref: `${repo}#30`, reason: "claimed in partyline by alan@desktop" },
        { ref: `${repo}#31`, reason: `${repo}#31 carries skip label "Privileged"` },
        { ref: `${repo}#32`, reason: "issue closed" },
      ]);
      expect(calls.some(c => c[0] === "claim-issue" && c[1] === "30")).toBe(false);
    });

    it("max_in_flight caps undone bridge-fed tasks across ticks", async () => {
      policy({ max_in_flight: 1 });
      issue(40); issue(41);
      queue = [{ number: 40 }, { number: 41 }];
      expect((await feedPartyline(store, deps())).fed.map(f => f.id)).toEqual([id(40)]);
      const again = await feedPartyline(store, deps());
      expect(again.fed).toEqual([]);
      expect(again.skipped).toContainEqual({ ref: `${repo}#41`, reason: "max_in_flight (1) reached" });
    });

    it("dry run plans without claiming, creating or emitting", async () => {
      issue(50, "Blocked by #51"); issue(51);
      queue = [{ number: 50, points: 2 }];
      const r = await feedPartyline(store, deps(), { dryRun: true });
      expect(r.fed.map(f => f.id)).toEqual([id(51), id(50)]);
      expect(r.fed[1].blocked_by).toEqual([id(51)]);
      expect(calls.filter(c => c[0] !== "queue")).toEqual([]);
      expect(await store.getTask(id(50))).toBeNull();
    });

    it("disabled policy feeds nothing unless forced", async () => {
      writeFileSync(process.env.UNDERWRIGHT_POLICY!, JSON.stringify({ github_sync: { primary_repo: "uw/primary-repo" }, partyline_bridge: { enabled: false, repos: [repo] } }));
      issue(60); queue = [{ number: 60 }];
      expect((await feedPartyline(store, deps())).fed).toEqual([]);
      expect(calls).toEqual([]);
      expect((await feedPartyline(store, deps(), { force: true })).fed.map(f => f.id)).toEqual([id(60)]);
    });

    it("writes lifecycle sprint events back exactly once per transition, only for fed tasks", async () => {
      issue(70, "## Acceptance criteria\n- [ ] works");
      queue = [{ number: 70, points: 1 }];
      await feedPartyline(store, deps());
      await store.createTask({ id: `other-${slug}`, title: "not fed", spec_ref: `https://github.com/${repo}/issues/71` });
      await store.claimTask(`other-${slug}`, "agent@x");
      calls = [];

      expect(await store.claimTask(id(70), "agent@x")).toMatchObject({ task_id: id(70) });
      const w1 = await writeBackPartyline(store, deps());
      expect(w1.emitted).toEqual([{ id: id(70), transition: "claimed", event: "branch_created" }]);
      expect(calls).toEqual([["sprint", "record-event", "--issue", "70", "--type", "branch_created"]]);
      expect((await writeBackPartyline(store, deps())).emitted).toEqual([]);

      await store.setTaskStatus(id(70), "done", "agent@x");
      calls = [];
      const w2 = await partylineBridgeTick(store, deps());
      expect(w2.writeback.emitted).toEqual([{ id: id(70), transition: "done", event: "validation_passed" }]);
      expect(calls).toContainEqual(["sprint", "record-event", "--issue", "70", "--type", "validation_passed", "--result", "PASS"]);
      const evts = (await store.auditLog(300)).filter((e: any) => e.action === "partyline_event" && e.entity_id === id(70));
      expect(evts).toHaveLength(3); // fed(claimed) + branch_created + validation_passed
    });

    it("records a failed event emission without retry storms", async () => {
      issue(80); queue = [{ number: 80 }];
      await feedPartyline(store, deps());
      await store.setTaskStatus(id(80), "blocked", "agent@x");
      const failing = { ...deps(), partyline: () => { throw new Error("lakebase down"); } };
      const w = await writeBackPartyline(store, failing);
      expect(w.failed).toEqual([{ id: id(80), transition: "blocked", error: "lakebase down" }]);
      expect((await store.auditLog(300)).some((e: any) => e.action === "partyline_event_failed" && e.entity_id === id(80))).toBe(true);
      expect((await writeBackPartyline(store, failing)).failed).toEqual([]);
    });
  });
}
