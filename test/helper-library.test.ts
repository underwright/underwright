import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { buildHelperCandidates, guessHelperSummary, guessHelperSymbol, helperContentHash, helperRubric, HELPER_RUBRIC_THRESHOLD, isHelperCandidatePath } from "../src/helper-library.js";
import { harvestJob, sweepHelperHarvest } from "../src/helper-harvest.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

function tmp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture() {
  const store: any = new SqliteStore(join(tmp("uw-helpers-"), "store.db"));
  cleanup.push(() => store.close());
  return store;
}
const SRC = `// Retry a promise-returning fn with backoff.\nexport async function retry(fn, n = 3) {\n  for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= n) throw e; } }\n}\n`;
// gh-729 quality gate: all four fields must be present for candidate/curated.
const QUALITY = { usage: "await retry(() => f())", why: "flake-prone IO calls", tests: "test/utils/retry.test.ts", test_evidence: "vitest run 2026-12-27 PASS" };

describe("helper-library (pure)", () => {
  it("selects helper-shaped paths only", () => {
    expect(isHelperCandidatePath("scripts/validate/558.mjs")).toBe(true);
    expect(isHelperCandidatePath("src/utils/retry.ts")).toBe(true);
    expect(isHelperCandidatePath("src/validators.ts")).toBe(true);
    expect(isHelperCandidatePath("src/store.ts")).toBe(false);
    expect(isHelperCandidatePath("test/utils/x.ts")).toBe(false);
    expect(isHelperCandidatePath("scripts/foo.test.ts")).toBe(false);
    expect(isHelperCandidatePath("scripts/README.md")).toBe(false);
    expect(isHelperCandidatePath("node_modules/utils/x.js")).toBe(false);
  });
  it("hash ignores line endings and trailing whitespace", () => {
    expect(helperContentHash("a  \r\nb\r\n")).toBe(helperContentHash("a\nb"));
    expect(helperContentHash("a\nb")).not.toBe(helperContentHash("a\nc"));
  });
  it("guesses symbol and summary", () => {
    expect(guessHelperSymbol(SRC, "javascript")).toBe("retry");
    expect(guessHelperSummary(SRC, "x")).toBe("Retry a promise-returning fn with backoff.");
    expect(guessHelperSummary("#!/bin/sh\n# Probe the port.\nset -e\n", "p.sh")).toBe("Probe the port.");
  });
  it("buildHelperCandidates dedupes within a batch and skips non-helpers", () => {
    const r = buildHelperCandidates([
      { path: "scripts/a.mjs", content: SRC }, { path: "scripts/b.mjs", content: SRC + "  " },
      { path: "src/server.ts", content: "x" }, { path: "scripts/empty.sh", content: "  " },
    ]);
    expect(r.candidates.map((c) => c.path)).toEqual(["scripts/a.mjs"]);
    expect(r.skipped.map((s) => s.reason)).toEqual(["duplicate in batch", "path not a helper location", "empty"]);
  });
});

describe("helperRubric (gh-765)", () => {
  const good = { content: SRC, summary: "retry with backoff", ...QUALITY, path: "src/utils/retry.ts", symbol: "retry", kind: "util" };
  it("approves a complete helper at the gate score", () => {
    const r = helperRubric(good);
    expect(r.decision).toBe("approve");
    expect(r.score).toBe(100);
    expect(r.threshold).toBe(HELPER_RUBRIC_THRESHOLD);
    expect(r.missing).toEqual([]);
  });
  it("hard-fails a helper with no source even when metadata is perfect", () => {
    const r = helperRubric({ ...good, content: "" });
    expect(r.decision).toBe("rework");
    expect(r.checks.find((c) => c.id === "has_source")).toMatchObject({ passed: false, hard: true });
    expect(r.missing.some((m) => m.startsWith("has_source"))).toBe(true);
    // safe_content also hard-fails when there is no source to scan
  });
  it("hard-fails secret-shaped content", () => {
    const r = helperRubric({ ...good, content: 'const KEY = "AKIAIOSFODNN7EXAMPLE";\n' });
    expect(r.decision).toBe("rework");
    expect(r.checks.find((c) => c.id === "safe_content")!.passed).toBe(false);
  });
  it("hard-fails failing tests and missing evidence", () => {
    expect(helperRubric({ ...good, test_status: "failing" }).decision).toBe("rework");
    expect(helperRubric({ ...good, test_evidence: "" }).checks.find((c) => c.id === "test_evidence")!.passed).toBe(false);
  });
  it("rework decision below the threshold without hard failures", () => {
    const r = helperRubric({ ...good, usage: "", tests: "", test_evidence: "" });
    // test_evidence hard-fails too, so force only the soft dims down:
    const soft = helperRubric({ ...good, usage: "" });
    expect(soft.decision).toBe("rework");
    expect(soft.score).toBe(75); // 100 - 15 usage_docs - 10 completeness (soft dims only)
    expect(soft.checks.find((c) => c.id === "usage_docs")!.passed).toBe(false);
    expect(r.decision).toBe("rework");
  });
  it("weights sum to 100", () => {
    expect(helperRubric({}).checks.reduce((n, c) => n + c.weight, 0)).toBe(100);
  });
});

describe("SqliteStore reuse library", () => {
  it("register → get round trip serves source, status and module specifier", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", symbol: "retry", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    // gh-767: score 100 ≥85 auto-approves on entry.
    expect(r.status).toBe("curated");
    const h = s.getHelper({ id: r.id });
    expect(h).toMatchObject({ id: r.id, status: "curated", content: SRC, usage: QUALITY.usage, language: "typescript", module: `underwright:helper/${r.id}` });
    expect(h.rubric_score).toBe(100);
    expect(s.getHelper({ path: "src/utils/retry.ts", symbol: "retry" }).id).toBe(r.id);
    expect(s.curateHelper({ id: r.id, status: "curated", agent_id: "reviewer" })).toMatchObject({ unchanged: true });
    expect(s.getHelper({ id: r.id }).status).toBe("curated");
    expect(s.listHelpers({ status: "curated" }).map((x: any) => x.id)).toEqual([r.id]);
    expect(s.listHelpers({ status: "candidate" })).toEqual([]);
    const hit = s.searchContext("backoff", ["helper"]);
    expect(hit[0]).toMatchObject({ entity_id: r.id, status: "curated" });
    const actions = s.db.prepare("SELECT action FROM events WHERE entity_type='helper' AND entity_id=? ORDER BY id").all(r.id).map((e: any) => e.action);
    expect(actions).toEqual(["registered", "auto_review"]);
  });

  it("rejects duplicate content as new, under any path", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "x", content: SRC });
    const dup = s.registerHelper({ agent_id: "b", path: "scripts/retry-copy.mjs", kind: "util", summary: "y", content: SRC.replace(/\n/g, "\r\n") });
    expect(dup).toMatchObject({ duplicate_of: r.id });
    expect(dup.error).toMatch(/duplicate content/);
    expect(s.db.prepare("SELECT COUNT(*) n FROM helpers").get().n).toBe(1);
  });

  it("deprecated helpers are not served, searched, listed, or revived by re-registration", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    s.curateHelper({ id: r.id, status: "deprecated", agent_id: "reviewer", reason: "superseded" });
    expect(s.getHelper({ id: r.id })).toMatchObject({ error: expect.stringMatching(/deprecated/), status: "deprecated" });
    expect(s.getHelper({ id: r.id, include_deprecated: true }).content).toBe(SRC);
    expect(s.searchContext("backoff", ["helper"])).toEqual([]);
    expect(s.listHelpers()).toEqual([]);
    expect(s.registerHelper({ agent_id: "b", path: "scripts/again.mjs", kind: "util", summary: "z", content: SRC })).toMatchObject({ duplicate_of: r.id, status: "deprecated" });
    expect(s.registerHelper({ agent_id: "b", path: "src/utils/retry.ts", kind: "util", summary: "z", content: SRC + "// v2\n" }).error).toMatch(/deprecated/);
  });

  it("path re-registration with new content updates in place and re-scores", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "x", content: SRC, status: "curated" });
    const u = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "retry with backoff", content: SRC + "// v2\n", ...QUALITY });
    // gh-767: re-scored on update; rubric auto-approves the quality-complete v2.
    expect(u).toMatchObject({ id: r.id, updated: true, status: "curated" });
    // metadata-only legacy registration still works and returns the real id
    const m = s.registerHelper({ agent_id: "a", path: "docs/pattern.md", kind: "pattern", summary: "a pattern" });
    expect(s.registerHelper({ agent_id: "a", path: "docs/pattern.md", kind: "pattern", summary: "edited" }).id).toBe(m.id);
  });

  it("harvestHelpers proposes candidates, reports duplicates, and never demotes curated paths", () => {
    const s = fixture();
    s.createTask({ id: "t1", title: "t" });
    const first = s.harvestHelpers({ agent_id: "w", job_id: "job-1", task_id: "t1", files: [{ path: "scripts/probe.mjs", content: SRC }, { path: "src/x.ts", content: "x" }] });
    expect(first.proposed).toHaveLength(1);
    // gh-767: harvested helpers have content but no quality fields → the auto
    // review routes them to needs_revision with the rework criteria.
    expect(s.getHelper({ id: first.proposed[0].id, include_unlisted: true }))
      .toMatchObject({ status: "needs_revision", source_job_id: "job-1", source_task_id: "t1" });
    const again = s.harvestHelpers({ agent_id: "w", job_id: "job-2", files: [{ path: "scripts/probe.mjs", content: SRC }] });
    expect(again.proposed).toEqual([]);
    expect(again.duplicates[0].duplicate_of).toBe(first.proposed[0].id);
    // rework: filling the quality fields re-scores → auto-approves to curated.
    const rework = s.registerHelper({ agent_id: "w", path: "scripts/probe.mjs", symbol: "retry", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    expect(rework.status).toBe("curated");
    expect(s.getHelper({ id: first.proposed[0].id })).toMatchObject({ status: "curated" });
    s.curateHelper({ id: first.proposed[0].id, status: "curated", agent_id: "r" });
    const edit = s.harvestHelpers({ agent_id: "w", job_id: "job-3", files: [{ path: "scripts/probe.mjs", content: SRC + "// tweak\n" }] });
    expect(edit.proposed).toEqual([]);
    expect(edit.skipped[0].reason).toMatch(/held by curated/);
    expect(s.getHelper({ id: first.proposed[0].id }).content).toBe(SRC);
  });

  it("gh-729: metadata-only registrations land incomplete; bare source lands needs_revision", () => {
    const s = fixture();
    const meta = s.registerHelper({ agent_id: "a", path: "docs/pattern.md", kind: "pattern", summary: "a pattern" });
    expect(meta.status).toBe("incomplete"); // no content → nothing to review
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "x", content: SRC });
    expect(r.status).toBe("needs_revision"); // gh-767 auto-review: hard-fail gate
    expect(s.getHelper({ id: r.id }).error).toMatch(/needs_revision/);
    expect(s.getHelper({ id: r.id, include_unlisted: true }).content).toBe(SRC);
    expect(s.searchContext("backoff", ["helper"])).toEqual([]);
    // rework: filling the fields re-scores and auto-approves
    const u = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    expect(u).toMatchObject({ id: r.id, status: "curated" });
    expect(s.getHelper({ id: r.id }).content).toBe(SRC);
  });

  it("gh-729: curate gate — curated needs all quality fields, needs_revision needs a note", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "x", content: SRC });
    expect(s.curateHelper({ id: r.id, status: "curated", agent_id: "rev" }).error).toMatch(/missing|usage|why|tests/);
    expect(s.curateHelper({ id: r.id, status: "in_review", agent_id: "rev" })).toMatchObject({ status: "in_review" });
    expect(s.getHelper({ id: r.id }).status).toBe("in_review");
    expect(s.curateHelper({ id: r.id, status: "needs_revision", agent_id: "rev" }).error).toMatch(/note|reason/);
    expect(s.curateHelper({ id: r.id, status: "needs_revision", agent_id: "rev", note: "add usage example" })).toMatchObject({ status: "needs_revision" });
    expect(s.getHelper({ id: r.id, include_unlisted: true }).status).toBe("needs_revision");
    expect(s.getHelper({ id: r.id }).error).toMatch(/needs_revision/);
    // rework: attach the fields → auto-review approves it straight to curated
    s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    expect(s.getHelper({ id: r.id }).status).toBe("curated");
    const notes = s.helperReviews(r.id);
    expect(notes.some((n: any) => n.status === "needs_revision" && n.note === "add usage example")).toBe(true);
    expect(notes.some((n: any) => n.agent_id === "auto-reviewer" && n.status === "needs_revision")).toBe(true);
    // failing tests can never be curated, by auto or human path
    const bad = s.registerHelper({ agent_id: "a", path: "src/utils/bad.ts", kind: "util", summary: "x", content: SRC + "// bad\n", ...QUALITY, test_status: "failing" });
    expect(bad.status).toBe("needs_revision");
    expect(s.curateHelper({ id: bad.id, status: "curated", agent_id: "rev" }).error).toMatch(/failing/);
  });

  it("gh-729: read telemetry records hits/misses with caller attribution and feeds metrics", () => {
    const s = fixture();
    const r = s.registerHelper({ agent_id: "a", path: "src/utils/retry.ts", kind: "util", summary: "retry with backoff", content: SRC, ...QUALITY });
    s.searchContext("backoff", ["helper"], { agent_id: "w1", job_id: "j1", task_id: "t1" });
    s.searchContext("nonexistentterm", ["helper"], { agent_id: "w2" });
    s.getHelper({ id: r.id }, { agent_id: "w1", job_id: "j1", task_id: "t1" });
    s.getHelper({ id: "hlp-missing" }, { agent_id: "w3" });
    const reads = s.db.prepare("SELECT * FROM helper_reads ORDER BY id").all();
    expect(reads).toHaveLength(4);
    expect(reads.map((x: any) => [x.tool, x.hit])).toEqual([["search_context", 1], ["search_context", 0], ["get_helper", 1], ["get_helper", 0]]);
    expect(reads[0]).toMatchObject({ agent_id: "w1", job_id: "j1", task_id: "t1" });
    expect(JSON.parse(reads[0].helper_ids)).toEqual([r.id]);
    const m = s.helperMetrics();
    expect(m.reads.find((x: any) => x.tool === "search_context" && x.hit === 1).n).toBe(1);
    expect(m.top_helpers[0]).toMatchObject({ helper_id: r.id });
    expect(m.statuses.find((x: any) => x.status === "curated").n).toBe(1);
    expect(m.reviews_by_agent.some((x: any) => x.agent_id === "auto-reviewer")).toBe(true);
  });
});

describe("harvest sweep from git", () => {
  const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  function repo() {
    const dir = tmp("uw-harvest-repo-");
    g(dir, "init", "-q", "-b", "main");
    g(dir, "config", "user.email", "t@example.invalid"); g(dir, "config", "user.name", "t");
    const put = (p: string, c: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
    put("README.md", "x\n"); g(dir, "add", "-A"); g(dir, "commit", "-qm", "base");
    g(dir, "checkout", "-qb", "uw/t1");
    put("scripts/check-ports.sh", "#!/bin/sh\n# Check that listed ports are free.\nfor p in \"$@\"; do :; done\n");
    put("src/utils/slug.ts", "// Slugify a title.\nexport function slugify(s: string) { return s.toLowerCase(); }\n");
    put("src/core.ts", "export const core = 1;\n");
    put("test/utils/fake.ts", "export const fake = 1;\n");
    g(dir, "add", "-A"); g(dir, "commit", "-qm", "work");
    const head = g(dir, "rev-parse", "HEAD");
    g(dir, "checkout", "-q", "main");
    return { dir, head };
  }

  it("a completed job's commit yields candidates without any prompt; re-sweep is idempotent", async () => {
    const { dir, head } = repo();
    const s = fixture();
    s.createTask({ id: "t1", title: "t" });
    const job = { id: "job-h1", task_id: "t1", agent_id: "claude@test", result: `done\nUW-RESULT branch=uw/t1 head=${head} pr=none tests=ok` };
    const r: any = await harvestJob(s, dir, job);
    expect(r.head).toBe(head);
    expect(r.proposed.map((p: any) => p.path).sort()).toEqual(["scripts/check-ports.sh", "src/utils/slug.ts"]);
    const slug = s.getHelper({ path: "src/utils/slug.ts", symbol: "slugify", include_unlisted: true });
    expect(slug).toMatchObject({ status: "needs_revision", source_job_id: "job-h1", summary: "Slugify a title." });
    // via the sweep + recentFinishedJobs: a done agent job row
    s.db.prepare("INSERT INTO jobs (id, task_id, agent_id, type, command, status, result, finished_at) VALUES (?,?,?,?,?,?,?,datetime('now'))")
      .run("job-h2", "t1", "claude@test", "agent", "", "done", `UW-RESULT branch=uw/t1 head=${head}`);
    const swept = await sweepHelperHarvest(s, dir, new Date(Date.now() - 3600_000).toISOString());
    expect(swept).toHaveLength(1);
    expect(swept[0].proposed).toEqual([]);
    expect(swept[0].duplicates).toHaveLength(2);
    expect(s.db.prepare("SELECT COUNT(*) n FROM helpers").get().n).toBe(2);
  });

  it("falls back to uw/<task_id> and skips jobs whose commit is unknown", async () => {
    const { dir } = repo();
    const s = fixture();
    expect((await harvestJob(s, dir, { id: "j", task_id: "t1", result: "no trailer" }) as any).proposed).toHaveLength(2);
    expect((await harvestJob(s, dir, { id: "k", task_id: "nope", result: "UW-RESULT head=deadbeef" }) as any).skipped).toMatch(/not found/);
  });
});

// Same contract on Postgres; needs a dedicated test database.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)("PgStore reuse library parity: dedupe, lifecycle, harvest (gh-558)", async () => {
  const { PgStore } = await import("../src/pstore.js");
  const s = await PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!);
  const tag = Math.random().toString(36).slice(2, 10);
  const body = `${SRC}// ${tag}\n`;
  const ids: string[] = [];
  try {
    const r = await s.registerHelper({ agent_id: "a", path: `src/utils/${tag}.ts`, symbol: "retry", kind: "util", summary: "retry with backoff", content: body, ...QUALITY });
    ids.push(r.id);
    expect(await s.getHelper({ id: r.id })).toMatchObject({ content: body, status: "curated", module: `underwright:helper/${r.id}` });
    expect(await s.registerHelper({ agent_id: "b", path: `scripts/${tag}.mjs`, kind: "util", summary: "y", content: body.replace(/\n/g, "\r\n") })).toMatchObject({ duplicate_of: r.id });
    const h = await s.harvestHelpers({ agent_id: "w", job_id: `job-${tag}`, files: [{ path: `scripts/${tag}-probe.sh`, content: `# probe ${tag}\necho ok\n` }, { path: `scripts/${tag}-again.mjs`, content: body }] });
    expect(h.proposed).toHaveLength(1); ids.push(h.proposed[0].id);
    expect(h.duplicates[0].duplicate_of).toBe(r.id);
    await s.curateHelper({ id: r.id, status: "deprecated", agent_id: "r" });
    expect((await s.getHelper({ id: r.id })).error).toMatch(/deprecated/);
    expect((await s.listHelpers()).some((x: any) => x.id === r.id)).toBe(false);
    expect((await s.searchContext("backoff", ["helper"])).some((x: any) => x.entity_id === r.id)).toBe(false);
  } finally {
    for (const id of ids) await (s as any).sql`DELETE FROM helpers WHERE id=${id}`;
    await s.close();
  }
});
