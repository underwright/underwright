#!/usr/bin/env node
// gh-699 validator — slot-scoped agent identity for concurrent same-provider jobs.
//
// Two modes:
//
//   Hermetic (default):   node scripts/validate-gh-699.mjs
//     Needs: `npm run build` (imports dist/). Creates a throwaway SQLite store
//     + policy file under the OS tmpdir and removes them on exit. No network.
//     Positive: two same-provider jobs on a 2-slot node get codex@box:s1 / :s2,
//               and each worker claims under its own id.
//     Positive: an exhausted provider's slots drop out; the other provider runs.
//     Negative: a busy slot's mailbox assignment is NOT run by the free slot.
//     Negative: a third same-provider task is refused when both slots are busy.
//
//   Deployed (read-only): node scripts/validate-gh-699.mjs --url URL --token T [--cli dist/cli.js] [--limit 400]
//                         (or --deployed to take UNDERWRIGHT_MCP_URL/UNDERWRIGHT_TOKEN from env)
//     Needs: UNDERWRIGHT_MCP_URL/UNDERWRIGHT_TOKEN (or flags) with audit_log +
//     job_status access. Writes nothing. Inspects pull-through jobs submitted
//     in the recent audit window.
//     Positive: dispatch-formed node jobs carry `harness@node:sN` ids.
//     Negative: no two live (queued/running) jobs share one agent_id.
//     Run after the deploy has formed >=2 jobs (pair with two same-provider tasks).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const finish = () => { console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); };
const SLOT_ID = /^[^@:]+@[^:]+:s\d+$/;

const TARGET = get("--url", args.includes("--deployed") ? process.env.UNDERWRIGHT_MCP_URL ?? "" : "");
if (TARGET) await deployed(TARGET); else await hermetic();
finish();

async function deployed(url) {
  const TOKEN = get("--token", process.env.UNDERWRIGHT_TOKEN ?? "");
  const CLI = get("--cli", "dist/cli.js");
  const limit = Number(get("--limit", "400"));
  const env = { ...process.env, UNDERWRIGHT_MCP_URL: url, UNDERWRIGHT_TOKEN: TOKEN };
  const call = (tool, a) => { try { return JSON.parse(execFileSync("node", [CLI, "call", tool, JSON.stringify(a)], { encoding: "utf8", env })); } catch { return null; } };
  const log = call("audit_log", { limit });
  if (!Array.isArray(log)) { console.error("audit_log unavailable"); process.exit(2); }
  const ids = [...new Set(log.filter(e => e.entity_type === "job" && e.action === "submitted" && e.actor === "dispatch").map(e => e.entity_id))];
  const jobs = ids.map(id => call("job_status", { job_id: id })).filter(j => j && j.agent_id);
  if (jobs.length < 2) { console.error(`only ${jobs.length} dispatch-formed job(s) in the last ${limit} events — enqueue two same-provider tasks first`); process.exit(2); }
  const bare = jobs.filter(j => !SLOT_ID.test(j.agent_id));
  ok("dispatch-formed jobs carry harness@node:sN slot ids", bare.length === 0,
     bare.length ? `bare: ${bare.slice(0, 5).map(j => `${j.id}=${j.agent_id}`).join(", ")}` : `${jobs.length} jobs, e.g. ${jobs[0].agent_id}`);
  const live = jobs.filter(j => j.status === "queued" || j.status === "running");
  const seen = new Map();
  const dupes = [];
  for (const j of live) { if (seen.has(j.agent_id)) dupes.push(`${seen.get(j.agent_id)}+${j.id}=${j.agent_id}`); else seen.set(j.agent_id, j.id); }
  ok("no two live jobs share one agent_id", dupes.length === 0, dupes.length ? dupes.join(", ") : `${live.length} live`);
  const byProvider = new Map();
  for (const j of jobs) { const p = j.agent_id.replace(/:[^:@]*$/, ""); byProvider.set(p, new Set([...(byProvider.get(p) ?? []), j.agent_id])); }
  const multi = [...byProvider].filter(([, s]) => s.size > 1);
  console.log(`INFO providers with >1 slot observed: ${multi.map(([p, s]) => `${p} → ${[...s].join(",")}`).join("; ") || "none yet"}`);
}

async function hermetic() {
  const root = resolve(new URL(".", import.meta.url).pathname, "..");
  const dir = mkdtempSync(join(tmpdir(), "uw-validate-699-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude", "codex"] },
    dispatcher: { enabled: true, idle_minutes: 60 },
  }));
  const { SqliteStore } = await import(pathToFileURL(join(root, "dist/store.js")).href);
  const hash = (s) => createHash("sha256").update(s).digest("hex");
  let n = 0;
  const freshNode = async (harnesses) => {
    const store = new SqliteStore(join(dir, `store-${n++}.db`));
    const secret = randomBytes(32).toString("hex");
    const e = await store.createNodeEnrollment({ version: 1, name: "box", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
    const issued = await store.exchangeNodeEnrollment(e.id, secret);
    const session = await store.startNodeSession(issued.token);
    await store.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ["launch-agent"], features: ["launch-model-flag"],
      harnesses: harnesses.map(h => ({ id: h.id, installed: true, auth_status: "ready", quota: h.quota ?? { state: "available" } })),
    });
    const poll = (exclude = []) => store.pollNodeJob(issued.token, session.session_id, 0, undefined, exclude);
    const fin = (j) => store.finishNodeJob(issued.token, session.session_id, j.id, j.lease_token, "done", "UW-RESULT ok");
    return { store, poll, fin };
  };
  const task = (title) => ({ title, estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/699" });

  // AC1 — distinct slot ids, attributable claims
  {
    const { store, poll } = await freshNode([{ id: "codex" }]);
    await store.createTask(task("a")); await store.createTask(task("b"));
    const j1 = await poll(); const j2 = await poll([j1.id]);
    ok("AC1 two concurrent codex jobs get distinct slot ids", j1.agent_id === "codex@box:s1" && j2.agent_id === "codex@box:s2", `${j1.agent_id}, ${j2.agent_id}`);
    const c1 = await store.claimTask(j1.task_id, j1.agent_id); const c2 = await store.claimTask(j2.task_id, j2.agent_id);
    const claims = store.db.prepare("SELECT agent_id FROM claims ORDER BY agent_id").all().map(r => r.agent_id);
    ok("AC1 each slot claims under its own id", !c1.error && !c2.error && claims.join() === "codex@box:s1,codex@box:s2", claims.join());
    await store.createTask(task("c"));
    const j3 = await poll([j1.id, j2.id]);
    ok("NEG third same-provider task refused while both slots busy", j3.empty === true, JSON.stringify(j3.match?.skipped ?? j3.agent_id));
    store.close();
  }
  // AC2 — mailbox assignment stays with its slot
  {
    const { store, poll, fin } = await freshNode([{ id: "codex" }]);
    const t1 = await store.createTask(task("a"));
    const j1 = await poll();
    await store.claimTask(t1.id, j1.agent_id);
    const next = await store.createTask(task("next"));
    const rel = await store.releaseTask(t1.id, j1.agent_id);
    const s1Inbox = (await store.inbox("codex@box:s1")).map(m => m.body);
    const s2Inbox = await store.inbox("codex@box:s2");
    ok("AC2 next-task mail reaches only the owning slot", rel.dispatched?.agent_id === "codex@box:s1" && s1Inbox.some(b => b.includes(next.id)) && s2Inbox.length === 0,
       `dispatched=${JSON.stringify(rel.dispatched)} s2=${s2Inbox.length}`);
    const busy = await poll([j1.id]);
    ok("NEG free slot does not consume busy slot's assignment", busy.empty === true && busy.match?.skipped?.slot_busy === 1, JSON.stringify(busy.match?.skipped ?? busy.agent_id));
    await fin(j1);
    const resumed = await poll();
    ok("AC2 idle slot's assignment forms under that same slot", resumed.task_id === next.id && resumed.agent_id === "codex@box:s1", `${resumed.task_id} as ${resumed.agent_id}`);
    store.close();
  }
  // AC4 — exhausted provider drops its slots
  {
    const resets = new Date(Date.now() + 3600_000).toISOString();
    const { store, poll } = await freshNode([{ id: "claude", quota: { state: "exhausted", resets_at: resets } }, { id: "codex" }]);
    await store.createTask(task("a")); await store.createTask(task("b"));
    const j1 = await poll(); const j2 = await poll([j1.id]);
    ok("AC4 exhausted claude seat drops out; codex slots keep dispatching", j1.agent_id === "codex@box:s1" && j2.agent_id === "codex@box:s2", `${j1.agent_id}, ${j2.agent_id}`);
    store.close();
  }
}
