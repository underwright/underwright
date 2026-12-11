/** task-3507c835 validation: rubric validation gate re-verifies self-reported evidence.
 *  Positive: under rubrics.<repo>.validate + enforcement=block, complete_task parks
 *  the task in_review, queues a re-run on the claimed head_sha, and a passing
 *  re-run closes it with ci_check evidence from actor "rubric".
 *  Negative: (1) a reported pass whose re-run fails → evidence rejected, task
 *  reopened with a findings artifact; (2) a pass with no head_sha is refused.
 *  Hermetic — drives dist/ SqliteStore in a temp dir with a temp git repo and
 *  temp policy (UNDERWRIGHT_POLICY); no server, no shared state.
 *  Requires: node 18+, git, /bin/sh. Run: npm run build && node scripts/validate-task-3507c835.mjs
 *  Optional: UNDERWRIGHT_TEST_DATABASE_URL=postgres://… also runs the Pg backend (dedicated test DB only). */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SqliteStore } = await import("../dist/store.js");
const { PgStore } = await import("../dist/pstore.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const dirs = [];
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const SPEC = "https://github.com/example/repo/issues/1";
const AGENT = "validator@local";

function gitRepo() {
  const dir = tmp("uw-v3507-repo-");
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q"); git("config", "user.email", "v@example.com"); git("config", "user.name", "v");
  writeFileSync(join(dir, "ok.txt"), "ok\n");
  git("add", "."); git("commit", "-q", "-m", "init");
  return { dir, sha: git("rev-parse", "HEAD") };
}
function policy(command) {
  const p = join(tmp("uw-v3507-pol-"), "policy.json");
  writeFileSync(p, JSON.stringify({ dod: {}, enforcement: "warn",
    rubrics: { "example/repo": { enforcement: "block", validate: { commands: [{ name: "probe", command }] } } } }));
  process.env.UNDERWRIGHT_POLICY = p;
}
async function seed(store, sha) {
  const t = await store.createTask({ title: "v", spec_ref: SPEC, type: "bug", estimate: "S", ac_ids: ["ac1"] });
  await store.claimTask(t.id, AGENT);
  await store.reportEvidence({ task_id: t.id, agent_id: AGENT, kind: "test_run", command: "npm test",
    output: sha ? `head_sha: ${sha}\nok` : "ok", exit_code: 0, ac_ids: ["ac1"] });
  return t;
}
async function runJob(store, dir) {
  const job = await store.nextJob("runner@local");
  const r = spawnSync("/bin/sh", ["-c", job.command], { cwd: dir, encoding: "utf8" });
  await store.finishJob(job.id, r.status === 0 ? "done" : "failed", `${r.stdout}${r.stderr}`, "runner@local", job.lease_token);
}

async function scenarios(label, make) {
  { // positive
    const { dir, sha } = gitRepo(); policy("test -f ok.txt");
    const store = await make();
    try {
      const t = await seed(store, sha);
      const res = await store.completeTask(t.id, AGENT);
      check(`${label} positive: complete_task parks in_review pending validation`, res.status === "in_review" && res.validation_pending?.head_sha === sha, JSON.stringify(res).slice(0, 200));
      await runJob(store, dir);
      const status = (await store.getTask(t.id)).status;
      const ci = (await store.getEvidence(t.id)).filter((e) => e.agent_id === "rubric" && e.kind === "ci_check" && e.exit_code === 0);
      check(`${label} positive: matching re-run closes task with rubric ci_check`, status === "done" && ci.length === 1, `status=${status} ci=${ci.length}`);
    } finally { await store.close(); }
  }
  { // negative: mismatch
    const { dir, sha } = gitRepo(); policy("test -f nope.txt");
    const store = await make();
    try {
      const t = await seed(store, sha);
      await store.completeTask(t.id, AGENT);
      await runJob(store, dir);
      const task = await store.getTask(t.id);
      const ev = (await store.getEvidence(t.id)).find((e) => e.agent_id === AGENT);
      const art = (await store.listArtifacts(t.id)).find((a) => a.title === "Rubric validation findings");
      check(`${label} negative: failed re-run rejects reported pass and reopens task`, task.status === "open" && !!ev?.rejected_at && !!art, `status=${task.status} rejected=${!!ev?.rejected_at} findings=${!!art}`);
      await store.claimTask(t.id, AGENT);
      const retry = await store.completeTask(t.id, AGENT);
      check(`${label} negative: re-completing on rejected evidence is refused`, !!retry.error && (await store.getTask(t.id)).status !== "done", retry.error ?? "no error");
    } finally { await store.close(); }
  }
  { // negative: unverifiable
    policy("true");
    const store = await make();
    try {
      const t = await seed(store, null);
      const res = await store.completeTask(t.id, AGENT);
      check(`${label} negative: pass with no head_sha refused under block`, /head_sha/.test(res.error ?? "") && (await store.getTask(t.id)).status === "claimed", res.error ?? "no error");
    } finally { await store.close(); }
  }
}

try {
  await scenarios("sqlite", async () => new SqliteStore(join(tmp("uw-v3507-db-"), "t.db")));
  if (process.env.UNDERWRIGHT_TEST_DATABASE_URL) await scenarios("postgres", () => PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL));
  else console.log("SKIP: postgres (set UNDERWRIGHT_TEST_DATABASE_URL to a dedicated test DB)");
} catch (e) {
  check("validator ran without exceptions", false, e?.stack ?? String(e));
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(failures ? `FAIL: ${failures} check(s) failed` : "PASS: all checks");
process.exit(failures ? 1 : 0);
