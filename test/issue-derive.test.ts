import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { syncIssues } from "../src/github.js";
import { dispatchGithubEvent } from "../src/webhook.js";
import { evaluateDoR } from "../src/policy.js";
import {
  deriveIssueFields,
  estimateFromPointLabels,
  parseAcceptanceIds,
  parseEstimateLine,
  pointsToEstimate,
  slugifyAc,
  MAX_DERIVED_ACS,
} from "../src/issue-derive.js";

// gh-568: sync-time derivation of ac_ids + estimate from issue structure.

const KRAFTINA_BODY = [
  "**Scope**",
  "- print the bracket",
  "- tune supports",
  "",
  "**Acceptance**",
  "- [ ] Bracket prints without supports",
  "- [x] `fit-check`: fits the M3 insert",
  "- Tolerance within 0.2mm",
  "",
  "**Notes**",
  "- not an ac",
].join("\n");

describe("parseAcceptanceIds: acceptance-section variants", () => {
  it("bold **Acceptance** section: checkbox, explicit-id and dash bullets; ends at next section", () => {
    expect(parseAcceptanceIds(KRAFTINA_BODY)).toEqual([
      "bracket-prints-without-supports",
      "fit-check",
      "tolerance-within-0-2mm",
    ]);
  });

  it("accepts **Acceptance criteria**, **Acceptance criteria:**, **Acceptance**: and ## headings", () => {
    for (const head of ["**Acceptance criteria**", "**Acceptance criteria:**", "**Acceptance**:", "## Acceptance criteria", "### Acceptance", "## AC"]) {
      expect(parseAcceptanceIds(`intro\n${head}\n- [ ] alpha works\n* beta works\n1. gamma works\n## Related\n- #1`), head)
        .toEqual(["alpha-works", "beta-works", "gamma-works"]);
    }
  });

  it("dedupes slugs, ignores fenced code, caps the count and slug length", () => {
    expect(parseAcceptanceIds("**Acceptance**\n- [ ] same\n- [ ] same")).toEqual(["same", "same-2"]);
    expect(parseAcceptanceIds("**Acceptance**\n```\n- not a bullet\n```\n- real")).toEqual(["real"]);
    const many = "**Acceptance**\n" + Array.from({ length: 40 }, (_, i) => `- item ${i}`).join("\n");
    expect(parseAcceptanceIds(many)).toHaveLength(MAX_DERIVED_ACS);
    const long = slugifyAc("A kraftina-style issue (`**Acceptance**` bullets + `sp-N` label) syncs onto the board with populated fields");
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long.endsWith("-")).toBe(false);
    expect(long.startsWith("a-kraftina-style-issue")).toBe(true);
  });

  it("gh-605: a leading non-slug code span is prose — slugify the whole bullet", () => {
    // The gh-597 shape: the bullet opens with a code command, not an id.
    expect(parseAcceptanceIds(
      "**Acceptance**\n- [ ] `underwright node enroll` (and service install) records the proxy/leader endpoint"
    )).toEqual(["underwright-node-enroll-and-service-install"]);
    for (const id of parseAcceptanceIds("**Acceptance**\n- `some phrase here` does a thing")) {
      expect(id).toMatch(/^[a-z0-9-]+$/);
    }
  });

  it("gh-605: slug-shaped code span + colon or whole bullet stays explicit", () => {
    expect(parseAcceptanceIds("**Acceptance**\n- `my-id`: text")).toEqual(["my-id"]);
    expect(parseAcceptanceIds("**Acceptance**\n- `a`, `b`")).toEqual(["a", "b"]);
    expect(parseAcceptanceIds("**Acceptance**\n- `whole-bullet`")).toEqual(["whole-bullet"]);
    // slug-shaped span + trailing prose is still an explicit id (groom convention)
    expect(parseAcceptanceIds("**Acceptance**\n- `a1` works")).toEqual(["a1"]);
    // bare id + colon (no backticks) unchanged
    expect(parseAcceptanceIds("**Acceptance**\n- my-id: text")).toEqual(["my-id"]);
    // code span with spaces + colon is still prose, not an id
    expect(parseAcceptanceIds("**Acceptance**\n- `some phrase`: text")).toEqual(["some-phrase-text"]);
  });

  it("missing section, empty section, or stray checkboxes elsewhere → no ACs", () => {
    expect(parseAcceptanceIds("just prose\n- [ ] a checkbox outside any AC section")).toEqual([]);
    expect(parseAcceptanceIds("**Acceptance**\n\n**Notes**\n- x")).toEqual([]);
    expect(parseAcceptanceIds("")).toEqual([]);
    expect(parseAcceptanceIds(undefined)).toEqual([]);
  });
});

describe("estimate derivation: label → estimate mapping and **Estimate** line", () => {
  it("buckets points S ≤3, M 4–8, L >8", () => {
    expect([1, 3, 4, 5, 8, 9, 13, 0, NaN].map(pointsToEstimate)).toEqual(["S", "S", "M", "M", "M", "L", "L", undefined, undefined]);
  });

  it("reads sp-N / est-N labels (object or string shape)", () => {
    expect(estimateFromPointLabels([{ name: "bug" }, { name: "sp-2" }])).toBe("S");
    expect(estimateFromPointLabels(["est-5"])).toBe("M");
    expect(estimateFromPointLabels([{ name: "SP-21" }])).toBe("L");
    expect(estimateFromPointLabels([{ name: "est:8" }])).toBe("M");
    expect(estimateFromPointLabels([{ name: "spike" }, { name: "sp-x" }])).toBeUndefined();
    expect(estimateFromPointLabels(undefined)).toBeUndefined();
  });

  it("reads an **Estimate** line or ## Estimate section", () => {
    expect(parseEstimateLine("**Estimate**: M")).toBe("M");
    expect(parseEstimateLine("**Estimate:** large")).toBe("L");
    expect(parseEstimateLine("- **Estimate**: 2 sp")).toBe("S");
    expect(parseEstimateLine("## Estimate\n\nsp-13")).toBe("L");
    expect(parseEstimateLine("**Estimate**: unknown")).toBeUndefined();
    expect(parseEstimateLine("no estimate here")).toBeUndefined();
  });

  it("deriveIssueFields: labels beat the body line; nothing parseable → empty object", () => {
    expect(deriveIssueFields({ body: "**Estimate**: L", labels: [{ name: "sp-1" }] })).toEqual({ estimate: "S" });
    expect(deriveIssueFields({ body: KRAFTINA_BODY, labels: [{ name: "sp-5" }] })).toEqual({
      ac_ids: ["bracket-prints-without-supports", "fit-check", "tolerance-within-0-2mm"],
      estimate: "M",
    });
    expect(deriveIssueFields({ body: "plain prose", labels: [{ name: "p1" }] })).toEqual({});
    expect(deriveIssueFields({ body: null, labels: null })).toEqual({});
  });
});

describe("github sync + webhook apply derivation on create only", () => {
  const DB = "/tmp/uw-test-issue-derive.db";
  let store: SqliteStore;
  const dor = { dod: {}, enforcement: "observe" as const, dor: { require_ac_ids: true, require_estimate: true } } as any;
  const runner = (open: any[]) => (cmd: string) => {
    if (cmd.startsWith("issue list") && cmd.includes("--state open")) return open;
    if (cmd.startsWith("issue list") && cmd.includes("--state closed")) return [];
    throw new Error(`Unexpected command: ${cmd}`);
  };
  const issue = (number: number, body: string, labels: string[]) => ({
    number, title: `issue ${number}`, body, state: "OPEN",
    url: `https://github.com/org/kraftina/issues/${number}`,
    labels: labels.map((name) => ({ name })),
  });

  beforeEach(() => {
    for (const s of ["", "-wal", "-shm"]) rmSync(DB + s, { force: true });
    process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
    store = new SqliteStore(DB);
  });
  afterEach(() => store.close());

  it("a kraftina-style issue syncs with ac_ids + estimate and passes the DoR", async () => {
    const res = await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(7, KRAFTINA_BODY, ["sp-5"])]), policy: dor });
    expect(res.imported).toBe(1);
    const task = store.getTask("gh-7");
    expect(task.ac_ids).toEqual(["bracket-prints-without-supports", "fit-check", "tolerance-within-0-2mm"]);
    expect(task.estimate).toBe("M");
    expect(evaluateDoR(task, dor)).toEqual({ ready: true, missing: [] });
  });

  it("an unstructured issue syncs exactly as before: untriaged and DoR-gated", async () => {
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(8, "please fix the thing", [])]), policy: dor });
    const task = store.getTask("gh-8");
    expect(task.ac_ids).toEqual([]);
    expect(task.estimate).toBe("");
    expect(evaluateDoR(task, dor).ready).toBe(false);
  });

  it("re-sync never overwrites hand-triaged ac_ids/estimate, even when the body changes", async () => {
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(9, "no structure", [])]), policy: dor });
    store.updateTask("gh-9", { ac_ids: ["human-ac"], estimate: "L" }, "human");
    const res = await syncIssues(store, "org/kraftina", "github-sync", {
      runner: runner([issue(9, "**Acceptance**\n- [ ] new derived\n\n**Estimate**: S", [])]), policy: dor,
    });
    expect(res.imported).toBe(0);
    expect(res.updated).toEqual([]);
    const task = store.getTask("gh-9");
    expect(task.ac_ids).toEqual(["human-ac"]);
    expect(task.estimate).toBe("L");

    // Also: a derived-at-import task is not re-derived when the body changes.
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(10, KRAFTINA_BODY, ["sp-5"])]), policy: dor });
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(10, "**Acceptance**\n- other", ["sp-5"])]), policy: dor });
    expect(store.getTask("gh-10").ac_ids).toEqual(["bracket-prints-without-supports", "fit-check", "tolerance-within-0-2mm"]);
  });

  it("label policy table estimate wins over the derived sp-N bucket", async () => {
    // default table maps sp-3 → M; the generic bucket would say S.
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(11, KRAFTINA_BODY, ["sp-3"])]), policy: dor });
    expect(store.getTask("gh-11").estimate).toBe("M");
  });

  it("per-repo opt-out: github_labels[repo].derive_from_body=false keeps today's behavior", async () => {
    const policy = { ...dor, github_labels: { "org/kraftina": { derive_from_body: false } } };
    await syncIssues(store, "org/kraftina", "github-sync", { runner: runner([issue(12, KRAFTINA_BODY, ["est-5"])]), policy });
    const task = store.getTask("gh-12");
    expect(task.ac_ids).toEqual([]);
    expect(task.estimate).toBe("");
  });

  it("webhook issues.opened derives the same fields; issues.edited does not clobber", async () => {
    const payload = (action: string, body: string) => ({
      action,
      issue: { number: 13, title: "hook", body, state: "open", html_url: "https://github.com/org/kraftina/issues/13", labels: [{ name: "est-2" }] },
      repository: { full_name: "org/kraftina" },
    });
    const opened = await dispatchGithubEvent(store, "issues", payload("opened", KRAFTINA_BODY));
    expect(opened.effects).toEqual([{ action: "created", task_id: "gh-13" }]);
    expect(store.getTask("gh-13")).toMatchObject({ ac_ids: ["bracket-prints-without-supports", "fit-check", "tolerance-within-0-2mm"], estimate: "S" });

    store.updateTask("gh-13", { ac_ids: ["triaged"] }, "human");
    await dispatchGithubEvent(store, "issues", payload("edited", "**Acceptance**\n- [ ] replaced"));
    expect(store.getTask("gh-13").ac_ids).toEqual(["triaged"]);
  });
});
