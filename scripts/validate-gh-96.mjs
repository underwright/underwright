#!/usr/bin/env node
// gh-96 post-deploy validation: seat coverage monitor — every required work
// class keeps a usable seat; gaps remediate first, then warn with dedup.
//
// Requires `npm run build`. The core cases run against a throwaway SQLite
// store, temp policy and real enrolled nodes (no shared state touched;
// teardown removes the temp dir). Optional deployed checks are read-only:
//
//   node scripts/validate-gh-96.mjs [--policy /path/underwright.policy.json] [--live-board]
//
//   --policy      parse a deployed policy's seat_coverage + capabilities blocks
//   --live-board  run `node dist/cli.js board` against the configured store
//                 (UNDERWRIGHT_DB / DATABASE_URL) and check the coverage section
//
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteStore } from "../dist/store.js";
import { loadPolicy } from "../dist/policy.js";
import { getCapabilities } from "../dist/capabilities.js";
import { checkCoverage, coverageSurface, getSeatCoveragePolicy, requiredRoles, withCoverage } from "../dist/seat-coverage.js";

const HOUR = 3_600_000;
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh96-"));
const policyPath = join(dir, "policy.json");
const policy = {
  dod: {}, enforcement: "observe",
  capabilities: { claude: { roles: ["develop"] }, codex: { roles: ["review"] } },
  dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["codex", "claude"] },
  seat_coverage: { webhook_url: "https://alerts.invalid/hook" },
};
writeFileSync(policyPath, JSON.stringify(policy));
const livePolicy = process.env.UNDERWRIGHT_POLICY; // restored for --live-board
process.env.UNDERWRIGHT_POLICY = policyPath;
const store = new SqliteStore(join(dir, "store.db"));

const hash = s => createHash("sha256").update(s).digest("hex");
const NODE_POLICY = { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] };
async function enrolled(name) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, NODE_POLICY, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  return { ...issued, session: await store.startNodeSession(issued.token), name };
}
const h = (id, over = {}) => ({ id, installed: true, auth_status: "ready", quota: { state: "available" }, ...over });
const attest = (n, harnesses) => store.putNodeCapabilities(n.token, n.session.session_id, 1, {
  protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ["launch-agent"], features: [], harnesses,
});
const poll = n => store.pollNodeJob(n.token, n.session.session_id, 0);
const posts = [];
const fetchImpl = async (url, init = {}) => { posts.push({ url: String(url), body: JSON.parse(init.body ?? "{}") }); return new Response("ok"); };
const mail = () => store.inbox("human", false).filter(m => /seat coverage/.test(m.body));
const roleOf = (res, role) => res.roles.find(r => r.role === role);

try {
  // ---- negative: a covered role never warns.
  const mini = await enrolled("minipc");
  await attest(mini, [h("claude"), h("codex")]);
  policy.dispatch.enabled = false; writeFileSync(policyPath, JSON.stringify(policy)); // keep the poll from launching
  await poll(mini);
  store.createTask({ title: "review me", type: "review", spec_ref: "https://github.com/underwright/underwright/issues/96" });
  const covered = await checkCoverage(store, loadPolicy(), { fetchImpl });
  report(roleOf(covered, "review")?.action === "ok" && mail().length === 0,
    "negative: review covered by codex@minipc → no warning", JSON.stringify(roleOf(covered, "review")));
  report(JSON.stringify(requiredRoles(getCapabilities(loadPolicy()), getSeatCoveragePolicy(loadPolicy()), [])) === '["develop","review"]',
    "positive: required roles derive from the capability matrix");

  // ---- positive: weekly-limit repro — codex quota-exhausted, no remediation possible → warn.
  await attest(mini, [h("claude"), h("codex", { quota: { state: "exhausted", resets_at: new Date(Date.now() + 48 * HOUR).toISOString() } })]);
  await poll(mini);
  const gap = await checkCoverage(store, loadPolicy(), { fetchImpl });
  const g = roleOf(gap, "review");
  report(g?.action === "warned" && g?.severity === "high", "positive: quota-exhausted review seat → gap warned (severity high)", JSON.stringify({ action: g?.action, severity: g?.severity }));
  report(mail().length === 1 && /role "review" has 0 usable seats/.test(mail()[0]?.body ?? "") && /Reply with a letter/.test(mail()[0]?.body ?? ""),
    "positive: human mailbox gets one lettered-options warning");
  report(posts.length === 1 && posts[0].body.event === "seat_coverage_gap", "positive: notify webhook received seat_coverage_gap", JSON.stringify(posts[0]?.body?.event));

  // ---- negative: repeat within cooldown → no second warning.
  const again = await checkCoverage(store, loadPolicy(), { fetchImpl, now: Date.now() + HOUR });
  report(roleOf(again, "review")?.action === "suppressed" && mail().length === 1 && posts.length === 1,
    "negative: repeat inside cooldown suppressed (no 2nd mail/webhook)", roleOf(again, "review")?.action);

  // ---- board surface.
  const board = await withCoverage(store, await store.board(), loadPolicy());
  const br = board.coverage?.roles?.find(r => r.role === "review");
  report(Array.isArray(board.coverage?.gaps) && board.coverage.gaps.includes("review") && br?.warned_at && br?.down?.[0]?.reason === "quota_exhausted",
    "positive: board coverage section shows the open review gap", JSON.stringify(br));

  // ---- positive: restoration notice when quota resets.
  await attest(mini, [h("claude"), h("codex")]);
  await poll(mini);
  const back = await checkCoverage(store, loadPolicy(), { fetchImpl });
  report(roleOf(back, "review")?.action === "restored" && /coverage restored: role "review"/.test(mail().at(-1)?.body ?? ""),
    "positive: coverage restored → one resolution notice");
  const quiet = await checkCoverage(store, loadPolicy(), { fetchImpl });
  report(roleOf(quiet, "review")?.action === "ok" && mail().length === 2, "negative: no further notices once restored");

  // ---- positive: remediation first — an eligible seat on a reachable (not
  // polling) node gets a launch-agent job instead of a warning.
  policy.dispatch.enabled = true; writeFileSync(policyPath, JSON.stringify(policy));
  await attest(mini, [h("claude"), h("codex", { auth_status: "missing" })]);
  const spare = await enrolled("spare");
  await attest(spare, [h("codex")]); // fresh caps, never polled
  const mailsBefore = mail().length;
  const rem = await checkCoverage(store, loadPolicy(), { fetchImpl });
  const r = roleOf(rem, "review");
  const launched = r?.attempts?.find(a => a.ok);
  report(r?.action === "remediating" && launched?.agent_id === "codex@spare" && mail().length === mailsBefore,
    "positive: gap with demand remediates via launch-agent on codex@spare before warning", JSON.stringify(r?.attempts));
  const job = launched?.job_id ? store.getJob(launched.job_id) : null;
  report(job?.status === "queued" && JSON.parse(job.node_spec ?? "{}").kind === "launch-agent", "positive: launch-agent job queued for the spare node", job?.status);
  const pending = await checkCoverage(store, loadPolicy(), { fetchImpl });
  report(roleOf(pending, "review")?.action === "remediation_pending", "negative: inside the grace window no second launch and no warning");

  const surface = await coverageSurface(store, loadPolicy());
  report(Boolean(surface.roles.find(x => x.role === "review")?.remediating_since), "positive: board surfaces remediating_since for the in-flight fix");
} catch (e) {
  report(false, "validator crashed", e?.stack ?? String(e));
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

const deployed = arg("--policy");
if (deployed) {
  try {
    const p = loadPolicy(deployed);
    const cfg = getSeatCoveragePolicy(p);
    const roles = requiredRoles(getCapabilities(p), cfg, []);
    report(true, `deployed policy parses (seat_coverage enabled=${cfg.enabled}, required roles: ${roles.join(", ") || "none — monitor inert"})`);
  } catch (e) {
    report(false, "deployed policy parses", String(e?.message ?? e));
  }
}

function liveEnv() {
  const env = { ...process.env };
  if (livePolicy === undefined) delete env.UNDERWRIGHT_POLICY; else env.UNDERWRIGHT_POLICY = livePolicy;
  return env;
}

if (process.argv.includes("--live-board")) {
  try {
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const out = JSON.parse(execFileSync(process.execPath, [cli, "board"], { encoding: "utf8", env: liveEnv() }));
    const cov = out.coverage;
    report(cov && !cov.error && Array.isArray(cov.roles), "live board exposes a coverage section",
      cov?.error ?? `active=${cov?.active} gaps=${JSON.stringify(cov?.gaps)}`);
  } catch (e) {
    report(false, "live board exposes a coverage section", String(e?.message ?? e));
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks PASSED");
process.exit(failed ? 1 : 0);
