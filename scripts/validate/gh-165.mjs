#!/usr/bin/env node
// gh-165 post-deploy validation: Partyline bridge claim deconfliction.
//
//   npm run build && node scripts/validate/gh-165.mjs            # live: touches the line
//   node scripts/validate/gh-165.mjs --offline                    # store + prompt only, no line I/O
//   node scripts/validate/gh-165.mjs --issue 155 --profile dev-eastus2
//
// Live mode claims issue:covasant/Aura#<issue> (default #155, closed since
// 2026-07) on the Partyline line as uw_<host> with a 5-minute TTL plus a
// throwaway src: area, then ALWAYS releases it. Pick a closed issue nobody
// works. Exit 0 = PASS, 1 = FAIL, 2 = INCONCLUSIVE (preflight unmet).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const OFFLINE = argv.includes("--offline") || argv.includes("--selftest");
const REPO = "covasant/Aura";
const ISSUE = Number(opt("issue", "155"));
const PROFILE = opt("profile", "dev-eastus2");
const SRC = `src:${REPO}/zz-underwright-gh165-e2e`;

const dist = new URL("../../dist/", import.meta.url);
let pl, SqliteStore;
try {
  pl = await import(new URL("partyline.js", dist));
  ({ SqliteStore } = await import(new URL("store.js", dist)));
} catch (e) { console.log(`INCONCLUSIVE preflight: dist/ not built (${e.message}) — run npm run build`); process.exit(2); }

let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };

// Isolated store + policy: Aura is the only partyline-shared workspace.
const tmp = mkdtempSync(join(tmpdir(), "uw-gh165-"));
const { writeFileSync } = await import("node:fs");
writeFileSync(join(tmp, "policy.json"), JSON.stringify({
  dod: {}, enforcement: "observe", model_routing: { enabled: false },
  dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["claude"],
    workspaces: { "underwright/underwright": "underwright", [REPO]: "aura" },
    partyline_shared: ["aura"], partyline: { profile: PROFILE, max_age_seconds: 300 } },
}));
process.env.UNDERWRIGHT_POLICY = join(tmp, "policy.json");
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
const store = new SqliteStore(join(tmp, "store.db"));
const hash = s => createHash("sha256").update(s).digest("hex");
async function node(name, features) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright", "aura"], repository_ids: [] }, "validator");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, { protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"], features,
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] });
  return { ...issued, session };
}
const poll = n => store.pollNodeJob(n.token, n.session.session_id, 0);
const specRef = `https://github.com/${REPO}/issues/${ISSUE}`;

const line = (...a) => execFileSync("partyline", ["--profile", PROFILE, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
const lineTry = (...a) => { try { return { ok: true, out: line(...a) }; } catch (e) { return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` }; } };

const me = pl.partylineAgentId(hostname());
const resource = pl.issueResource(REPO, ISSUE).toLowerCase();
let claimed = false;
try {
  // ── offline: flag, fail-closed, prompt ─────────────────────────────────
  const other = await node("gh165-other", ["launch-model-flag", pl.PARTYLINE_FEATURE]);
  const bare = await node("gh165-bare", ["launch-model-flag"]);
  const task = await store.createTask({ title: `gh-165 e2e ${ISSUE}`, estimate: "M", ac_ids: ["ac-1"], spec_ref: specRef });
  check("negative: node without partyline client is never sent shared work (pl-missing)", (await poll(bare)).match?.skipped?.["pl-missing"] === 1);
  check("negative: no snapshot fails closed (pl-stale)", (await poll(other)).match?.skipped?.["pl-stale"] === 1);

  if (OFFLINE) {
    await store.setPartylineSnapshot([{ agent_id: "someone_else", resource_path: resource, expires_at: new Date(Date.now() + 60_000).toISOString() }], "offline");
    check("positive: held issue skipped as pl-claimed", (await poll(other)).match?.skipped?.["pl-claimed"] === 1);
    await store.setPartylineSnapshot([], "offline");
  } else {
    // ── live: preflight ─────────────────────────────────────────────────
    const pre = pl.probePartyline({ profile: PROFILE });
    if (pre.status !== "ready") { console.log(`INCONCLUSIVE preflight: partyline ${pre.status} (${pre.detail})`); process.exit(2); }
    check("preflight: partyline ready", true, pre.detail);

    // ── live: claim on the line as uw_<host> ────────────────────────────
    lineTry("register", me, "--owner", "underwright", "--repo", REPO, "--branch", "uw/gh-165", "--harness", "underwright");
    const c = lineTry("claim-issue", me, REPO, pl.issueResource(REPO, ISSUE), "--path", SRC, "--ttl", "300", "--reason", "underwright gh-165 bridge validation (auto-released)");
    claimed = c.ok;
    check("positive: uw agent claims the issue + src: area on the line", c.ok, `cli exit ${c.ok ? 0 : "nonzero"}`);
    const claims = JSON.parse(line("claims"));
    const mine = claims.filter(x => x.agent_id === me);
    check("positive: claim visible via `partyline claims`", mine.some(x => x.resource_path.toLowerCase() === resource), mine.map(x => x.resource_path).join(", "));
    check("positive: src: territory claim visible", mine.some(x => x.resource_path.toLowerCase() === SRC.toLowerCase()));

    // ── live: a rival agent is refused ──────────────────────────────────
    const rival = lineTry("claim-issue", "uw_gh165_rival", REPO, pl.issueResource(REPO, ISSUE), "--ttl", "60");
    const rivalHolds = JSON.parse(line("claims")).some(x => x.agent_id === "uw_gh165_rival");
    if (rivalHolds) lineTry("release", "uw_gh165_rival", REPO, pl.issueResource(REPO, ISSUE));
    check("negative: a second agent's claim on the held issue is refused", !rivalHolds, `cli exit ${rival.ok ? 0 : "nonzero"}, rival holds=${rivalHolds}`);

    // ── live: dispatch skip from the real line snapshot ─────────────────
    const s1 = await pl.syncPartylineClaims(store, { profile: PROFILE });
    const res = await poll(other);
    check("positive: dispatch skips the line-held issue (pl-claimed)", res.empty === true && res.match?.skipped?.["pl-claimed"] === 1, `snapshot claims=${s1.claims}`);
    const audit = (await store.auditLog(50)).find(e => e.action === "pl-claimed" && e.entity_id === task.id);
    check("positive: skip logged as pl-claimed with holder", !!audit && JSON.parse(audit.data).holder === me);

    // ── live: release ───────────────────────────────────────────────────
    const r1 = lineTry("release", me, REPO, pl.issueResource(REPO, ISSUE));
    const r2 = lineTry("release", me, REPO, SRC);
    claimed = !(r1.ok && r2.ok);
    const after = JSON.parse(line("claims")).filter(x => x.agent_id === me);
    check("positive: uw agent releases its claims", after.length === 0, after.map(x => x.resource_path).join(", ") || "none held");
    await pl.syncPartylineClaims(store, { profile: PROFILE });
  }

  // ── released → dispatch proceeds with the claim protocol in the prompt ─
  const leased = await poll(other);
  const prompt = leased.node_spec?.payload?.prompt ?? "";
  check("positive: released issue dispatches to a partyline-ready node", leased.task_id === task.id);
  check("positive: launch prompt carries register → claim-issue src: → broadcast → release",
    prompt.includes("register uw_gh165_other") && prompt.includes(`claim-issue uw_gh165_other ${REPO} issue:${REPO}#${ISSUE} --path src:${REPO}/`) && prompt.includes("--type done") && prompt.includes("release uw_gh165_other"));
} catch (e) {
  check("unexpected error", false, e?.stack ?? String(e));
} finally {
  if (claimed) { lineTry("release", me, REPO, pl.issueResource(REPO, ISSUE)); lineTry("release", me, REPO, SRC); }
  store.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `FAIL (${failed} check(s))` : "PASS");
process.exit(failed ? 1 : 0);
