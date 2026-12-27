import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import {
  enqueueHelperReview, helperReviewIssueBody, helperReviewQueue,
  parseHelperVerdicts, syncHelperReviews,
} from "../src/helper-review.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-helper-review-"));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}
const SRC = "export function dedupe(xs) { return [...new Set(xs)]; }\n";
const QUALITY = { usage: "dedupe(list)", why: "dedupe helpers everywhere", tests: "t.test.ts", test_evidence: "PASS" };

function seedInReview(store: any, n = 2) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    // Score in the 60-84 band → auto-review routes to in_review.
    const r = store.registerHelper({
      agent_id: "w", path: `scripts/h${i}.mjs`, kind: "util",
      summary: `helper number ${i} for tests`, content: SRC + `// ${i}\n`,
      usage: `h${i}()`, why: "reuse", tests: "t.test.ts",
      // deliberately no test_evidence → fails test_evidence hard gate? no — soft band:
      // test_evidence missing → hard fail → needs_revision. Give partial instead.
    });
    ids.push(r.id);
  }
  return ids;
}

// A helper that lands in_review needs score 60-84 with no hard failure.
// has_source ✓(15) safe ✓(15) purpose ✓(15) test_evidence ✓(20) usage_docs ✓(15)
// identity ✓(10) completeness ✗(0, missing a field) = 90 → curated. Instead drop
// usage too: 75 → in_review. Easiest: register then curate manually.
function makeInReview(store: any, i: number) {
  const r = store.registerHelper({
    agent_id: "w", path: `scripts/h${i}.mjs`, kind: "util",
    summary: `helper number ${i} for tests`, content: SRC + `// ${i}\n`,
    ...QUALITY,
  });
  store.curateHelper({ id: r.id, status: "in_review", agent_id: "ops" });
  return r.id;
}

describe("helper-review (gh-766)", () => {
  it("queue lists in_review helpers oldest first", () => {
    const s = fixture();
    const a = makeInReview(s, 0); const b = makeInReview(s, 1);
    s.registerHelper({ agent_id: "w", path: "scripts/c.mjs", kind: "util", summary: "curated one ok", content: SRC + "// c\n", ...QUALITY });
    const q = helperReviewQueue(s) as any;
    return q.then((list: any[]) => {
      expect(list.map((h) => h.id)).toEqual([a, b]);
    });
  });

  it("issue body renders a checkbox line per helper with score", async () => {
    const s = fixture();
    const id = makeInReview(s, 0);
    const body = helperReviewIssueBody(await helperReviewQueue(s));
    expect(body).toContain(`- [ ] \`${id}\``);
    expect(body).toContain("helper-review: approve");
    expect(body).toContain("score");
  });

  it("parseHelperVerdicts extracts approve/revise/reject, last wins", () => {
    const v = parseHelperVerdicts([
      "helper-review: approve hlp-abc12",
      "helper-review: revise hlp-def34 add a usage example",
      "helper-review: reject hlp-ghi56 duplicates hlp-abc12",
      "helper-review: approve hlp-def34", // later verdict for same id wins
      "unrelated prose helper-review: nothing",
    ].join("\n"));
    expect(v).toEqual([
      { action: "approve", id: "hlp-abc12", reason: undefined },
      { action: "approve", id: "hlp-def34", reason: undefined },
      { action: "reject", id: "hlp-ghi56", reason: "duplicates hlp-abc12" },
    ]);
    expect(parseHelperVerdicts("no verdicts here")).toEqual([]);
  });

  it("enqueue files one issue per batch via the injected runner", async () => {
    const s = fixture();
    const a = makeInReview(s, 0); const b = makeInReview(s, 1);
    const calls: string[] = [];
    const runner = (cmd: string, input?: string) => {
      calls.push(cmd);
      expect(cmd).toContain("issue create");
      expect(input).toContain(`\`${a}\``);
      return "https://github.com/o/r/issues/42\n";
    };
    const res = await enqueueHelperReview(s, { repo: "o/r", runner });
    expect(res.issue_url).toContain("issues/42");
    expect(res.helpers).toEqual([a, b]);
    expect(calls).toHaveLength(1);
    // Enqueue doesn't transition helpers — a second call re-files the same queue.
    const again = await enqueueHelperReview(s, { repo: "o/r", runner });
    expect(again.helpers).toEqual([a, b]);
  });

  it("enqueue returns error on empty queue", async () => {
    const s = fixture();
    const res = await enqueueHelperReview(s, { repo: "o/r", runner: () => "" });
    expect(res.error).toMatch(/no helpers/);
  });

  it("sync applies human verdicts through curate_helper, idempotent", async () => {
    const s = fixture();
    const approveId = makeInReview(s, 0);
    const reviseId = makeInReview(s, 1);
    const rejectId = makeInReview(s, 2);
    const runner = (cmd: string) => {
      if (cmd.startsWith("issue list")) return [{ number: 7, title: "x", url: "u" }];
      if (cmd.startsWith("api")) return [
        { body: `helper-review: approve ${approveId}\nhelper-review: revise ${reviseId} needs a usage example\nhelper-review: reject ${rejectId} superseded`, user: "alice" },
      ];
      return null;
    };
    const res = await syncHelperReviews(s, { repo: "o/r", runner });
    expect(res.errors).toEqual([]);
    expect(res.applied.map((x: any) => [x.id, x.to])).toEqual([
      [approveId, "curated"], [reviseId, "needs_revision"], [rejectId, "deprecated"],
    ]);
    expect(s.getHelper({ id: approveId }).status).toBe("curated");
    expect(s.getHelper({ id: reviseId }).error).toBeTruthy(); // not served
    expect(s.helperReviews(reviseId).at(-1)).toMatchObject({ status: "needs_revision", agent_id: "alice", note: "needs a usage example" });
    // second sync applies nothing
    const again = await syncHelperReviews(s, { repo: "o/r", runner });
    expect(again.applied).toEqual([]);
  });

  it("sync dry_run reports without transitioning", async () => {
    const s = fixture();
    const id = makeInReview(s, 0);
    const runner = (cmd: string) => cmd.startsWith("issue list")
      ? [{ number: 1, title: "x", url: "u" }]
      : [{ body: `helper-review: approve ${id}`, user: "bob" }];
    const res = await syncHelperReviews(s, { repo: "o/r", runner, dry_run: true });
    expect(res.applied[0]).toMatchObject({ id, to: "curated", dry_run: true });
    expect(s.getHelper({ id, include_unlisted: true }).status).toBe("in_review");
  });
});
