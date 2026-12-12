#!/usr/bin/env node
// gh-94 post-deploy validation: work-class capability matrix gates claim_task
// and dispatch. Requires `npm run build`. Runs against a throwaway SQLite
// store and temp policy (no shared state touched; teardown removes both), then
// optionally checks a deployed policy file parses:
//
//   node scripts/validate-gh-94.mjs [--policy /path/underwright.policy.json]
//
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../dist/store.js";
import { getCapabilities, capabilityFor, capabilityError, capabilitySqlFilter } from "../dist/capabilities.js";
import Database from "better-sqlite3";
import { loadPolicy } from "../dist/policy.js";
import { nextTaskMessage } from "../dist/dispatcher.js";
import { matchTaskToNode, capabilityWindow, windowAgents, DISPATCH_CANDIDATE_POOL } from "../dist/node-dispatch.js";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh94-"));
const policyPath = join(dir, "policy.json");
const base = {
  dod: { default: { evidence: ["test_run"] } }, enforcement: "observe",
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
};
const caps = {
  claude: { roles: ["review"] },
  kimi: { roles: ["develop"], types: ["feature", "bug"] },
  codex: { roles: ["review", "develop"] },
  devin: { roles: ["develop"], cost_tier: "free" },
};
const writePolicy = (capabilities) =>
  writeFileSync(policyPath, JSON.stringify({ ...base, ...(capabilities ? { capabilities } : {}) }));
process.env.UNDERWRIGHT_POLICY = policyPath;
writePolicy();
const store = new SqliteStore(join(dir, "store.db"));
const ready = (title, extra = {}) =>
  store.createTask({ title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal", ...extra });
const finish = (id, agent) => {
  store.reportEvidence({ task_id: id, agent_id: agent, kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
  return store.completeTask(id, agent);
};
const register = (agent, n = 1) => { for (let i = 0; i < n; i++) { const t = ready(`reg-${agent}-${i}`, { priority: 4 }); store.claimTask(t.id, agent); finish(t.id, agent); } };

try {
  // Regression: no capabilities block → no gate.
  const free = ready("free-docs", { type: "docs" });
  report(!store.claimTask(free.id, "claude@x").error, "positive: without a capabilities block any agent may claim");

  register("claude@minipc"); register("codex@laptop"); register("devin@swe", 3);
  writePolicy(caps);

  const feat = ready("feat");
  report(!store.claimTask(feat.id, "kimi@laptop").error, "positive: kimi (develop/feature) claims a feature");
  const docs = ready("docs", { type: "docs" });
  const denied = store.claimTask(docs.id, "kimi@laptop").error ?? "";
  report(/not allowed task type "docs"/.test(denied), "negative: kimi refused a docs task", denied);
  const f2 = ready("feat2");
  const denied2 = store.claimTask(f2.id, "claude@other").error ?? "";
  report(/not allowed role "develop"/.test(denied2), "negative: review-only claude refused a feature", denied2);

  // Review routing: claude is review-capable and stronger; implementer is codex.
  const subject = ready("subject", { priority: 1 });
  store.claimTask(subject.id, "codex@laptop");
  const review = store.createTask({ title: "review", review_of: subject.id, ac_ids: ["ac"], estimate: "S", priority: 0 });
  finish(subject.id, "codex@laptop");
  const reviewer = store.getTask(review.id).claim?.agent_id;
  report(reviewer === "claude@minipc", "positive: review routed to a different harness holding the review role", `got ${reviewer}`);
  report(store.claimTask(review.id, "devin@swe").error !== undefined, "negative: devin (no review role) cannot claim the review");

  // Idle-sweep reassignment: free-tier devin wins over busier/cheaper-workload agents.
  const orphan = ready("orphan", { priority: 0 });
  store.sendMessage("ghost@nowhere", "dispatcher", nextTaskMessage(orphan.id), orphan.id);
  store.sweepIdleDispatches();
  const owner = store.getTask(orphan.id).claim?.agent_id;
  report(owner === "devin@swe", "positive: reassignment prefers the free cost_tier within the allowed set", `got ${owner}`);

  // Fleet pull-through dispatch: the node matcher must not pick a harness the
  // matrix bars (it would be refused at claim_task). claude is first in
  // harness_order but review-only, so a feature goes to codex.
  const fleetNode = {
    name: "node", policy: { allowed_task_types: ["launch-agent"], workspace_ids: ["ws"], repository_ids: [] },
    capabilitiesJson: JSON.stringify({
      protocol_version: 1, max_concurrency: 1, supported_operation_kinds: ["launch-agent"],
      harnesses: ["claude", "codex"].map(id => ({ id, installed: true, auth_status: "ready", quota: { state: "available" } })),
    }),
    capabilitiesObservedAt: new Date().toISOString(),
  };
  const fleetDispatch = { enabled: true, default_workspace: "ws", workspaces: {}, harness_order: ["claude", "codex"], free_fallback: [] };
  const routing = { enabled: false, default_tier: "standard", rules: [], models: {}, flags: {} };
  const fleetTask = (type) => ({ id: `t-${type}`, title: type, type, estimate: "S", ac_ids: '["ac"]', spec_ref: null, priority: 2, updated_at: "" });
  const capsNow = getCapabilities(loadPolicy());
  const fm = matchTaskToNode(fleetTask("feature"), fleetNode, fleetDispatch, routing, Date.now(), new Set(), capsNow);
  report(fm.match?.agent_id === "codex@node", "positive: fleet dispatch skips review-only claude and launches codex for a feature", `got ${JSON.stringify(fm.match?.agent_id ?? fm.skip)}`);
  const fd = matchTaskToNode(fleetTask("docs"), fleetNode, fleetDispatch, routing, Date.now(), new Set(),
    getCapabilities({ capabilities: { claude: { roles: ["review"] }, codex: { roles: ["design"] } } }));
  report(fd.skip === "no_capability", "negative: fleet dispatch forms no launch when every ready harness is barred", `got ${JSON.stringify(fd.match?.agent_id ?? fd.skip)}`);
  // The candidate window is taken after the capability gate: 30 barred docs
  // tasks ranked first must not hide an eligible feature ranked below them.
  const featOnly = getCapabilities({ capabilities: { claude: { roles: ["develop"], types: ["feature"] }, codex: { roles: ["develop"], types: ["feature"] } } });
  const ranked = [...Array.from({ length: 30 }, (_, i) => ({ ...fleetTask("docs"), id: `docs-${i}` })), fleetTask("feature")];
  const win = capabilityWindow(ranked, ["claude@node", "codex@node"], featOnly);
  report(win.some(t => t.id === "t-feature"), "positive: eligible work below a window of barred tasks still reaches the matcher", `window ids ${win.map(t => t.id).slice(0, 3).join(",")}…`);
  report(!win.some(t => t.type === "docs"), "negative: barred tasks are dropped before the window", `docs in window: ${win.filter(t => t.type === "docs").length}`);
  // Work only an exhausted specialist (no return ETA) may take must not hold the window either.
  const exhaustedCaps = JSON.stringify({ harnesses: [
    { id: "claude", installed: true, auth_status: "ready", quota: { state: "exhausted" } },
    { id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } },
  ] });
  const docsOnlyClaude = getCapabilities({ capabilities: { claude: { types: ["docs"] }, codex: { types: ["feature"] } } });
  const agentsNow = windowAgents(exhaustedCaps, fleetDispatch, "node", Date.now(), new Set());
  const win2 = capabilityWindow(ranked, agentsNow, docsOnlyClaude);
  report(win2.some(t => t.id === "t-feature") && !win2.some(t => t.type === "docs"),
    "positive: an exhausted specialist's work does not starve launchable work", `agents ${agentsNow.join(",")}; docs in window: ${win2.filter(t => t.type === "docs").length}`);
  // The node's raw attestation (claude available) is what a reopened seat gate reverts to.
  const rawCaps = JSON.stringify({ harnesses: ["claude", "codex"].map(id => ({ id, installed: true, auth_status: "ready", quota: { state: "available" } })) });
  const agentsReturning = windowAgents(exhaustedCaps, fleetDispatch, "node", Date.now(), new Set(), ["claude"], rawCaps);
  report(agentsReturning.includes("claude@node"), "negative: a down seat with a return ETA stays in the window so its work can be parked", `agents ${agentsReturning.join(",")}`);
  // A returning seat this node does not run (codex-only node) must not fill the window.
  const codexOnly = JSON.stringify({ harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } }] });
  const agentsForeign = windowAgents(codexOnly, fleetDispatch, "node", Date.now(), new Set(), ["claude"], codexOnly);
  const win3 = capabilityWindow(ranked, agentsForeign, docsOnlyClaude);
  report(!agentsForeign.includes("claude@node") && win3.some(t => t.id === "t-feature"),
    "positive: a returning seat the node cannot launch does not starve the node's own work", `agents ${agentsForeign.join(",")}; docs in window: ${win3.filter(t => t.type === "docs").length}`);
  // The SQL candidate pool is gated in its WHERE clause (capabilitySqlFilter),
  // so one LIMIT-200 query admits eligible work below 200+ barred rows and
  // never reads the whole backlog.
  const P = DISPATCH_CANDIDATE_POOL;
  const mem = new Database(":memory:");
  try {
    mem.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, type TEXT, review_kind TEXT, estimate TEXT, status TEXT, priority INTEGER)");
    const ins = mem.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?)");
    for (let i = 0; i < P + 250; i++) ins.run(`docs-${i}`, "docs", null, "M", "open", 0);
    ins.run("t-feature", "feature", null, "M", "open", 4);
    const gate = capabilitySqlFilter(["claude@node", "codex@node"], featOnly);
    const admitted = mem.prepare(`SELECT id FROM tasks WHERE status='open' AND ${gate.sql} ORDER BY priority LIMIT ${P}`).all(...gate.params);
    report(admitted.length === 1 && admitted[0].id === "t-feature",
      `positive: eligible work below ${P + 250} barred rows is admitted by one LIMIT ${P} pool query`, `admitted ${admitted.map(r => r.id).join(",")}`);
    const barred = mem.prepare(`SELECT COUNT(*) AS c FROM (SELECT 1 FROM tasks WHERE status='open' AND NOT ${gate.sql} LIMIT ${P}) b`).get(...gate.params);
    report(barred.c === P && !admitted.some(r => r.id.startsWith("docs-")),
      "negative: barred rows stay out of the pool; the no_capability count is bounded by the pool size", `barred counted ${barred.c}`);
    // A claimed row is exempt from the pool gate only while its lease is live:
    // an expired claim on barred work must not fill the window ahead of eligible work.
    mem.exec("CREATE TABLE claims (task_id TEXT PRIMARY KEY, agent_id TEXT, lease_expires TEXT NOT NULL)");
    const nowIso = new Date().toISOString();
    ins.run("docs-held-live", "docs", null, "M", "claimed", 0);
    ins.run("docs-held-expired", "docs", null, "M", "claimed", 0);
    mem.prepare("INSERT INTO claims VALUES (?,?,?)").run("docs-held-live", "claude@node", new Date(Date.now() + 60_000).toISOString());
    mem.prepare("INSERT INTO claims VALUES (?,?,?)").run("docs-held-expired", "claude@node", new Date(Date.now() - 60_000).toISOString());
    const liveGate = capabilitySqlFilter(["claude@node", "codex@node"], featOnly, nowIso);
    const held = mem.prepare(`SELECT id FROM tasks WHERE status IN ('open','claimed') AND ${liveGate.sql}`).all(...liveGate.params).map(r => r.id);
    report(held.includes("docs-held-live") && held.includes("t-feature"),
      "positive: a live claim holder's barred row stays in the pool (holder exemption)", `pool ${held.join(",")}`);
    report(!held.includes("docs-held-expired"),
      "negative: an expired claim on barred work is gated out of the pool", `pool ${held.join(",")}`);
  } finally { mem.close(); }
  // A review_kind allow-list also refuses a standalone review with no kind.
  const kindCaps = getCapabilities({ capabilities: { claude: { roles: ["review"], review_kind: ["code"] } } });
  report(capabilityError("claude@x", { type: "review", review_kind: "code" }, kindCaps) === null,
    "positive: a code review passes a review_kind [code] allow-list");
  const noKind = capabilityError("claude@x", { type: "review", review_kind: null }, kindCaps);
  report(typeof noKind === "string" && /no review_kind/.test(noKind),
    "negative: a review with no review_kind is refused by a review_kind allow-list", String(noKind));

  // Expired-lease holder is re-gated like any claimant; a live holder is not.
  writePolicy();
  const stale = ready("stale-feat");
  store.claimTask(stale.id, "claude@stale", -60);
  writePolicy(caps);
  const staleErr = store.claimTask(stale.id, "claude@stale").error ?? "";
  report(/not allowed role "develop"/.test(staleErr), "negative: an expired-lease holder is re-gated by the capability matrix", staleErr);
  writePolicy();
  const live = ready("live-feat");
  store.claimTask(live.id, "claude@live");
  writePolicy(caps);
  report(!store.claimTask(live.id, "claude@live").error, "positive: a live holder renews after the policy tightens");
  const renewErr = store.renewLease(stale.id, "claude@stale").error ?? "";
  report(/cannot renew expired lease .*not allowed role "develop"/.test(renewErr), "negative: renew_lease cannot revive a barred expired lease", renewErr);
  report(!store.renewLease(live.id, "claude@live").error, "positive: renew_lease extends a live lease after the policy tightens");
  // Malformed allow-lists fail closed; a bare string is a one-item list.
  const strCaps = getCapabilities({ capabilities: { claude: { roles: "review" } } });
  report(capabilityError("claude@x", { type: "review", review_kind: "code" }, strCaps) === null,
    "positive: roles \"review\" (bare string) admits a review");
  const badCaps = getCapabilities({ capabilities: { claude: { roles: 42 } } });
  const badErr = capabilityError("claude@x", { type: "feature" }, badCaps);
  report(typeof badErr === "string" && /allowed: none/.test(badErr),
    "negative: a malformed (non-list) roles value fails closed", String(badErr));
} catch (error) {
  report(false, "scratch-store scenario threw", String(error?.stack ?? error));
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

const deployed = arg("--policy");
if (deployed) {
  try {
    const parsed = getCapabilities(loadPolicy(deployed));
    report(true, `deployed policy parses (${parsed.active ? Object.keys(parsed.entries).length + " capability entries" : "no capabilities block — gate inactive"})`);
    if (parsed.active) console.log(`INFO "*" → ${JSON.stringify(capabilityFor("unknown@host", parsed))}`);
  } catch (error) {
    report(false, "deployed policy parses", String(error));
  }
}

console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
