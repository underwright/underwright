#!/usr/bin/env node
// gh-679 validator — job worktrees are cut from origin/<base>, never the
// parent checkout's parked HEAD.
//
// Positive: with the workspace parked on a foreign uw/* branch carrying a
//   poison commit, and origin/develop advanced after the clone,
//   prepareLaunchDir fetches and cuts the job worktree from the fresh
//   origin/develop tip — the worktree HEAD equals origin/develop, the
//   fresh commit is present, and the base is recorded as
//   UNDERWRIGHT_BASE=origin/develop@<sha>.
// Negative: the foreign branch's poison commit does NOT appear in the job
//   worktree (no parent-HEAD contamination); and when an uw/<task> branch
//   already exists the job RESUMES it instead of recutting (retry semantics
//   preserved — the fix must not regress resume).
//
// Self-contained: builds fixture repos under tmpdir, exercises the built
//   dist via a tiny harness import. No board, no DB, no network beyond
//   local-path git fetch. Run from repo root after `npm run build`:
//   node scripts/validate-worktree-base.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uw-679-")); dirs.push(d); return d; };
const g = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const commit = (cwd, msg) => g(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg]);
const task = (id, tid) => ({ id, type: "launch-agent", params: {},
  worker: { UNDERWRIGHT_TASK_ID: tid, UNDERWRIGHT_MCP_URL: "http://x/worker/mcp", UNDERWRIGHT_TOKEN: "uw_worker_" + "z".repeat(64) } });

const { prepareLaunchDir } = await import(new URL("../dist/node-executors.js", import.meta.url));

try {
  // Fixture: origin with a develop trunk, workspace clone parked on uw/foreign.
  const remote = tmp();
  execFileSync("git", ["init", "-q", "-b", "develop", remote]);
  writeFileSync(join(remote, "trunk.txt"), "base\n");
  g(remote, ["add", "trunk.txt"]); commit(remote, "base");
  const ws = join(tmp(), "ws");
  execFileSync("git", ["clone", "-q", remote, ws]);
  g(ws, ["checkout", "-q", "-b", "uw/foreign"]);
  writeFileSync(join(ws, "poison.txt"), "stale\n");
  g(ws, ["add", "poison.txt"]); commit(ws, "foreign");

  // Positive: origin advances after the clone; the job must see the fresh tip.
  writeFileSync(join(remote, "fresh.txt"), "fresh\n");
  g(remote, ["add", "fresh.txt"]); commit(remote, "advance");

  const r = prepareLaunchDir(ws, task("job-pos", "gh-679"), ".", "develop");
  ok("worktree cut on uw/<task> branch", r.branch === "uw/gh-679", r.branch);
  ok("job worktree sees fresh origin tip", existsSync(join(r.cwd, "fresh.txt")));
  ok("worktree HEAD == origin/develop", g(r.cwd, ["rev-parse", "HEAD"]) === g(ws, ["rev-parse", "origin/develop"]));
  ok("base recorded as origin/develop@sha", /^origin\/develop@[0-9a-f]+$/.test(r.base ?? ""), r.base);
  ok("UNDERWRIGHT_BASE exported to the job", r.env?.UNDERWRIGHT_BASE === r.base);

  // Negative 1: the parked parent HEAD's foreign commit must not leak in.
  ok("no parent-HEAD contamination (poison absent)", !existsSync(join(r.cwd, "poison.txt")));

  // Negative 2: an existing uw/<task> branch is resumed, not recut.
  g(ws, ["branch", "uw/gh-680"]);
  g(ws, ["checkout", "-q", "uw/gh-680"]);
  writeFileSync(join(ws, "attempt1.txt"), "wip\n");
  g(ws, ["add", "attempt1.txt"]); commit(ws, "wip");
  g(ws, ["checkout", "-q", "uw/foreign"]);
  const r2 = prepareLaunchDir(ws, task("job-neg", "gh-680"), ".", "develop");
  ok("resume preserves prior-attempt commit", readFileSync(join(r2.cwd, "attempt1.txt"), "utf8") === "wip\n");
  ok("resume did not recut from remote tip", !existsSync(join(r2.cwd, "fresh.txt")));
} finally {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
