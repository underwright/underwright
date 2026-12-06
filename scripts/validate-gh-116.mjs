#!/usr/bin/env node
// gh-116 post-deploy validation: omnigent session capture on jobs, the
// task → job → session chain on get_task, and fork-aware re-dispatch.
// Run from a checkout with `npm run build` done, against the deployed store:
//
//   DATABASE_URL=postgres://...  node scripts/validate-gh-116.mjs [--since ISO] [--task ID]
//   UNDERWRIGHT_DB=/path/underwright.db node scripts/validate-gh-116.mjs [--since ISO] [--task ID]
//
// --since  only inspect jobs finished/created at/after this time (default: last
//          24h; set it to the deploy time — earlier jobs predate capture)
// --task   also print and check get_task(ID).sessions
//
// Requirements: node 18+, built dist/, read access to the store. No fixtures
// are written to the deployed store; offline cases use a temp dir that is
// removed on exit. Each case prints PASS/FAIL/SKIP; exit is non-zero on FAIL.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../dist/store.js";
import { createExecutorRegistry } from "../dist/node-executors.js";
import { buildLaunchSpec } from "../dist/node-dispatch.js";
import { extractOmnigentSessionMarker, latestForkSession, parseMetadata, withOmnigentSession } from "../dist/omnigent-session.js";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const since = arg("--since") ?? new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const taskId = arg("--task");
let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};

// --- offline (code-level) cases: catch a stale build being deployed --------
report(extractOmnigentSessionMarker("x\nomnigent session: abc-1\n") === "abc-1", "positive: session marker is extracted");
report(extractOmnigentSessionMarker("see https://omni.example/t/1") === null, "negative: a bare URL is not captured as a session");
report(withOmnigentSession({ exit_code: 1 }, "omnigent session: s9")?.omnigent_session === "s9", "positive: marker merges into result_metadata");
report(latestForkSession([{ result_metadata: '{"omnigent_session":"--evil"}' }]) === null, "negative: flag-like session id is never chosen for --fork");
const spec = buildLaunchSpec({ taskId: "t", agentId: "codex@n", host: "n", jobId: "j", workspace: "w", harness: "codex", forkSession: "s1" });
report(spec.payload.fork_session === "s1", "positive: launch-agent payload carries fork_session");
report(!("fork_session" in buildLaunchSpec({ taskId: "t", agentId: "a", host: "n", jobId: "j", workspace: "w", harness: "codex" }).payload),
  "negative: no fork_session key without a prior session (old daemons stay compatible)");

const dir = mkdtempSync(join(tmpdir(), "uw-validate-116-"));
try {
  const fake = (name) => {
    const exe = join(dir, name);
    writeFileSync(exe, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\nconsole.log("omnigent session: fresh-1");\n`);
    chmodSync(exe, 0o755);
    return exe;
  };
  const policy = { allowed_task_types: ["launch-agent"], workspace_ids: ["w1"], repository_ids: [] };
  const run = (exe, args, params) => createExecutorRegistry(policy, { workspaces: { w1: dir }, harnesses: { h: { executable: exe, args } } })
    .execute({ id: "v1", type: "launch-agent", params: { workspace_id: "w1", harness: "h", prompt: "go", ...params } });
  const omni = await run(fake("omni"), ["run", "--harness", "codex", "-p"], { fork_session: "prior-1" });
  const argv = JSON.parse(omni.result.trim().split("\n")[0]);
  report(JSON.stringify(argv) === JSON.stringify(["run", "--fork", "prior-1", "--harness", "codex", "-p", "go"]), "positive: omni harness argv gets --fork <id> after run", JSON.stringify(argv));
  report(omni.metadata?.omnigent_session === "fresh-1", "positive: executor stamps the child's session into metadata");
  const native = await run(fake("codex"), ["exec"], { fork_session: "prior-1" });
  report(!native.result.includes("--fork"), "negative: native harness argv never gets --fork");
  const bad = await run(fake("omni"), ["run", "-p"], { fork_session: "--rm" });
  report(bad.status === "failed" && bad.result === "invalid task parameters", "negative: flag-like fork_session rejected before spawn");
} finally { rmSync(dir, { recursive: true, force: true }); }

// --- deployed store cases --------------------------------------------------
const store = await openStore(process.env.UNDERWRIGHT_DB ?? "underwright.db");
try {
  const ts = process.env.DATABASE_URL ? since : since.replace("T", " ").replace(/\.\d+Z?$|Z$/, "");
  const finished = await store.nodeQuery(
    `SELECT id, task_id, result, result_metadata FROM jobs WHERE status IN ('done','failed') AND finished_at >= ? ORDER BY finished_at DESC LIMIT 500`,
    [since]);
  const withMarker = finished.filter(r => extractOmnigentSessionMarker(r.result));
  const missing = withMarker.filter(r => !parseMetadata(r.result_metadata)?.omnigent_session);
  report(withMarker.length ? missing.length === 0 : null, "positive: every finished job whose output has a session marker stored result_metadata.omnigent_session",
    withMarker.length ? (missing.length ? `missing: ${missing.slice(0, 5).map(r => r.id).join(", ")}` : `${withMarker.length} job(s)`) : `no marker-bearing jobs since ${since}`);

  const dispatched = await store.nodeQuery(
    `SELECT id, task_id, node_spec, created_at FROM jobs WHERE type='node' AND dedupe_key LIKE 'dispatch:%' AND created_at >= ? ORDER BY created_at DESC LIMIT 200`,
    [ts]);
  const forked = dispatched.filter(r => parseMetadata(r.node_spec)?.payload?.fork_session);
  const orphan = [];
  for (const r of forked) {
    const fork = parseMetadata(r.node_spec).payload.fork_session;
    const prior = await store.nodeQuery(`SELECT result_metadata FROM jobs WHERE task_id=? AND id<>? AND result_metadata IS NOT NULL`, [r.task_id, r.id]);
    if (!prior.some(p => parseMetadata(p.result_metadata)?.omnigent_session === fork)) orphan.push(`${r.id}:${fork}`);
  }
  report(forked.length ? true : null, "positive: re-dispatched jobs carry fork_session", forked.length ? `${forked.length} job(s), e.g. ${forked[0].id}` : "no forked re-dispatches since deploy (needs an omni node attesting launch-fork-session and a retried task)");
  report(orphan.length === 0, "negative: no fork_session points at a session that no prior job on the task recorded", orphan.slice(0, 5).join(", "));

  if (taskId) {
    const t = await store.getTask(taskId);
    report(t ? Array.isArray(t.sessions) : false, `positive: get_task(${taskId}) returns a sessions chain`, t ? JSON.stringify(t.sessions).slice(0, 600) : "task not found");
  }
} finally {
  await store.close?.();
}

console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
