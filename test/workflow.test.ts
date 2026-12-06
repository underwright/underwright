// gh-117: workflow phases, gates and transitions as policy data.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { loadPolicy, type Policy } from "../src/policy.js";
import { needsGroom, groomExitGate, DEFAULT_GROOM_PIPELINES } from "../src/groom.js";
import {
  DEFAULT_WORKFLOW, WorkflowConfigError, getWorkflow, parseWorkflow, phaseAppliesTo, phaseHasGate, transitionAllowed,
} from "../src/workflow.js";

const pol = (extra: Record<string, unknown> = {}): Policy => ({ dod: {}, enforcement: "observe", ...extra } as Policy);

describe("workflow definition (workflow-data)", () => {
  it("default workflow is today's lifecycle", () => {
    expect(getWorkflow(pol()).phases.map(p => p.id)).toEqual(["groom", "claim", "implement", "review", "verify", "done"]);
    expect(phaseHasGate(DEFAULT_WORKFLOW, "groom", "dor")).toBe(true);
    for (const [type, on] of Object.entries(DEFAULT_GROOM_PIPELINES)) {
      expect(phaseAppliesTo(DEFAULT_WORKFLOW, "groom", type === "default" ? "custom" : type)).toBe(on);
    }
    for (const from of ["open", "claimed", "in_review", "done", "blocked"]) {
      for (const to of ["open", "claimed", "in_review", "done", "blocked"]) expect(transitionAllowed(DEFAULT_WORKFLOW, from, to)).toBe(true);
    }
  });

  it("policy phases drive groom membership and the DoR gate", () => {
    const noGroom = pol({ lifecycle: { workflow: { phases: [{ id: "claim" }, { id: "done" }] } } });
    expect(needsGroom("feature", noGroom)).toBe(false);
    const onlyBugs = pol({ lifecycle: { workflow: { phases: [{ id: "groom", applies_to: ["bug"], gates: ["dor"] }] } } });
    expect(needsGroom("bug", onlyBugs)).toBe(true);
    expect(needsGroom("feature", onlyBugs)).toBe(false);
    // legacy lifecycle.pipelines still wins
    expect(needsGroom("feature", pol({ lifecycle: { pipelines: { feature: { groom: true } }, workflow: { phases: [] } } }))).toBe(true);

    const subject = { id: "s", status: "open", type: "feature", ac_ids: [] };
    const gated = pol({ dor: { require_ac_ids: true } });
    expect(groomExitGate({ id: "g", type: "groom" }, [subject], gated)).toMatch(/groom exit gate/);
    const ungated = pol({ dor: { require_ac_ids: true }, lifecycle: { workflow: { phases: [{ id: "groom" }] } } });
    expect(groomExitGate({ id: "g", type: "groom" }, [subject], ungated)).toBeNull();
  });

  it("transitions restrict status moves, with * wildcards", () => {
    const wf = parseWorkflow({ transitions: { open: ["claimed"], claimed: ["in_review", "open"], "*": ["blocked"] } });
    expect(transitionAllowed(wf, "open", "claimed")).toBe(true);
    expect(transitionAllowed(wf, "open", "blocked")).toBe(true);
    expect(transitionAllowed(wf, "open", "done")).toBe(false);
    expect(transitionAllowed(wf, "done", "done")).toBe(true);
  });

  it("rejects invalid definitions, also at policy load (negative)", () => {
    expect(() => parseWorkflow("x")).toThrow(WorkflowConfigError);
    expect(() => parseWorkflow({ phases: [{ id: "a" }, { id: "a" }] })).toThrow(/duplicated/);
    expect(() => parseWorkflow({ phases: [{ id: "a", gates: ["nope"] }] })).toThrow(/unknown gate "nope"/);
    expect(() => parseWorkflow({ transitions: { open: "claimed" } })).toThrow(/transitions.open/);
    const d = mkdtempSync(join(tmpdir(), "uw-wf-"));
    try {
      const f = join(d, "p.json");
      writeFileSync(f, JSON.stringify({ lifecycle: { workflow: { phases: [{}] } } }));
      expect(() => loadPolicy(f)).toThrow(/p\.json: phases\[0\]\.id is required/);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} setTaskStatus reads workflow transitions (workflow-data)`, () => {
    let store: any;
    let dir: string;
    let oldPolicy: string | undefined;
    const setPolicy = (p: unknown) => writeFileSync(process.env.UNDERWRIGHT_POLICY!, JSON.stringify(p));
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-wfs-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      setPolicy({ enforcement: "warn" });
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("allows any move by default and refuses a move the policy forbids", async () => {
      const id = `wf-${randomUUID().slice(0, 8)}`;
      await store.createTask({ id, title: "t" });
      expect(await store.setTaskStatus(id, "blocked", "human")).toMatchObject({ id, status: "blocked" });
      setPolicy({ enforcement: "warn", lifecycle: { workflow: { transitions: { blocked: ["open"] } } } });
      expect(await store.setTaskStatus(id, "claimed", "human")).toMatchObject({ error: expect.stringMatching(/workflow does not allow blocked → claimed/) });
      expect((await store.getTask(id)).status).toBe("blocked");
      expect(await store.setTaskStatus(id, "open", "human")).toMatchObject({ id, status: "open" });
    });
  });
}
