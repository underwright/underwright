#!/usr/bin/env node
// gh-645 — audit (and optionally disposition) blocked tasks whose GitHub issue is OPEN.
//
// A blocked task is "dispositioned" when it has at least one blocked_by edge
// OR a `blocked` artifact created at/after --since (the sweep start). Anything
// else is flagged: it is parked with no recorded reason, and the dispatcher
// will keep re-dispatching it to rediscover the same blocker.
//
// Modes:
//   --self-test                 offline fixtures; positive = edged / freshly
//                               escalated tasks are skipped, negative = an
//                               unedged open-issue blocked task is flagged.
//   (default) live audit        reads the board (list_tasks/get_task) via
//                               `underwright call` and issue state via `gh`.
//                               Exit 1 if any task is flagged.
//   --plan FILE [--apply]       print (or, with --apply, execute) the
//                               dispositions in FILE. Applying writes to
//                               other tasks, so it needs an ADMIN token —
//                               a task-scoped worker token gets 403.
//
// Requirements (live/apply): `underwright` CLI on PATH with UNDERWRIGHT_MCP_URL
// + UNDERWRIGHT_TOKEN, and `gh` authenticated for every repo in --repos.
// No fixtures/teardown: audit is read-only; --apply only posts artifacts,
// sets blocked_by edges and sends one human message per escalation.
//
//   node scripts/audit-blocked-open.mjs --self-test
//   node scripts/audit-blocked-open.mjs --since 2026-12-13T18:30:00Z
//   node scripts/audit-blocked-open.mjs --plan scripts/data/gh-645-sweep-plan.json --apply --actor alan
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Pure core: which blocked open-issue tasks have neither an edge nor a fresh blocked artifact. */
export function auditBlocked(tasks, issueState, since) {
  const sinceMs = since ? Date.parse(since) : 0;
  const flagged = [], skipped = [];
  for (const t of tasks) {
    if (t.status !== "blocked") continue;
    if (issueState.get(t.spec_ref) !== "OPEN") continue;
    const edged = (t.blocked_by ?? []).length > 0;
    const fresh = (t.artifacts ?? []).some(a => a.kind === "blocked" && Date.parse(a.created_at) >= sinceMs);
    (edged || fresh ? skipped : flagged).push({ id: t.id, edged, fresh });
  }
  return { flagged, skipped };
}

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const finish = () => { console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };
// Read calls retry: one transient CLI/HTTP failure should not abort a 100+ call audit.
const call = (tool, a, tries = 3) => {
  for (let i = 1; ; i++) {
    try { return JSON.parse(execFileSync("underwright", ["call", tool, JSON.stringify(a)], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] })); }
    catch (e) { if (i >= tries) throw e; }
  }
};

function selfTest() {
  const U = (n) => `https://github.com/o/r/issues/${n}`;
  const st = new Map([[U(1), "OPEN"], [U(2), "OPEN"], [U(3), "OPEN"], [U(4), "CLOSED"], [U(5), "OPEN"]]);
  const since = "2026-12-13T18:30:00Z";
  const tasks = [
    { id: "edged", status: "blocked", spec_ref: U(1), blocked_by: ["gh-9"], artifacts: [] },
    { id: "fresh", status: "blocked", spec_ref: U(2), blocked_by: [], artifacts: [{ kind: "blocked", created_at: "2026-12-13T18:31:00Z" }] },
    { id: "stale", status: "blocked", spec_ref: U(3), blocked_by: [], artifacts: [{ kind: "blocked", created_at: "2026-12-12T10:00:00Z" }, { kind: "note", created_at: "2026-12-13T19:00:00Z" }] },
    { id: "closed-issue", status: "blocked", spec_ref: U(4), blocked_by: [], artifacts: [] },
    { id: "open-task", status: "open", spec_ref: U(5), blocked_by: [], artifacts: [] },
  ];
  const { flagged, skipped } = auditBlocked(tasks, st, since);
  const f = flagged.map(x => x.id), s = skipped.map(x => x.id);
  ok("positive: task with a blocked_by edge is skipped", s.includes("edged") && !f.includes("edged"));
  ok("positive: task with a blocked artifact after sweep start is skipped", s.includes("fresh") && !f.includes("fresh"));
  ok("negative: unedged open-issue task with only a stale blocked artifact is flagged", f.includes("stale"));
  ok("scope: closed-issue and non-blocked tasks are ignored", !f.includes("closed-issue") && !f.includes("open-task") && !s.includes("closed-issue"));
  finish();
}

function liveAudit() {
  const since = get("--since", "");
  if (!since) { console.error("need --since <ISO sweep start>"); process.exit(2); }
  const repos = get("--repos", "underwright/underwright,covasant/Aura,omnigent-ai/omnigent,alandennis1024/kraftina,underwright/metewright").split(",").filter(Boolean);
  const st = new Map();
  for (const repo of repos) {
    for (const kind of ["issue", "pr"]) {
      const raw = execFileSync("gh", [kind, "list", "--repo", repo, "--state", "all", "--limit", "5000", "--json", "url,state"], { encoding: "utf8", maxBuffer: 1 << 28 });
      for (const i of JSON.parse(raw)) st.set(i.url, i.state);
    }
  }
  const blocked = call("list_tasks", { status: "blocked" });
  ok("board reachable", Array.isArray(blocked), `${blocked.length} blocked tasks`);
  // Only tasks without edges need artifact detail.
  const detailed = blocked.map(t => (st.get(t.spec_ref) === "OPEN" && !(t.blocked_by ?? []).length) ? call("get_task", { task_id: t.id }) : t);
  const { flagged, skipped } = auditBlocked(detailed, st, since);
  ok("every blocked open-issue task is dep-edged or freshly escalated", flagged.length === 0,
     `${skipped.length} dispositioned, ${flagged.length} flagged${flagged.length ? ": " + flagged.map(x => x.id).join(",") : ""}`);
  finish();
}

function runPlan() {
  const plan = JSON.parse(readFileSync(get("--plan"), "utf8"));
  const apply = has("--apply");
  const actor = get("--actor", process.env.UW_ACTOR ?? "gh-645-sweep");
  for (const d of plan.dispositions) {
    const label = `${d.action} ${d.task_id} [${d.class}]${d.recommend ? " recommend=" + d.recommend : ""}`;
    if (!apply) { console.log(`PLAN ${label}`); continue; }
    try {
      if (d.action === "edge") {
        const r = call("update_task", { task_id: d.task_id, actor, blocked_by: d.blocked_by });
        ok(label, (r.blocked_by ?? []).length > 0, JSON.stringify(r.blocked_by ?? r.error));
      } else if (d.action === "escalate") {
        const content = `${d.reason}\n\nUnblocker: ${d.unblocker}${d.recommend ? `\nRecommended disposition: ${d.recommend}` : ""}\n\n— gh-645 sweep (${plan.sweep_id})`;
        const a = call("post_artifact", { task_id: d.task_id, agent_id: actor, kind: "blocked", title: `gh-645 sweep: ${d.class} — ${d.unblocker.slice(0, 80)}`, content }, 1);
        call("send_message", { to: "human", from: actor, task_id: d.task_id, body: `[gh-645 sweep] ${d.task_id} escalated (${d.class}). Unblocker: ${d.unblocker}${d.recommend ? ` Recommend: ${d.recommend}.` : ""}` }, 1);
        ok(label, !!a.id, a.id ?? JSON.stringify(a));
      } else ok(label, false, "unknown action");
    } catch (e) { ok(label, false, String(e.message ?? e).slice(0, 160)); }
  }
  if (!apply) { console.log(`\n${plan.dispositions.length} dispositions (dry run; pass --apply with an admin token to execute)`); process.exit(0); }
  finish();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (has("--self-test")) selfTest();
  else if (has("--plan")) runPlan();
  else liveAudit();
}
