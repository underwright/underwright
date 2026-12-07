#!/usr/bin/env node
// gh-360 validation: Muse Code (muse) harness support — discovery, unattended
// argv, prompt separator, and the job-scoped MCP config in muse's own
// settings dialect. Run from a checkout after `npm run build`:
//
//   node scripts/validate-gh-360.mjs
//
// No deployed store or credentials needed for the code-level cases. If a real
// `muse` binary is on PATH an extra case reports live discovery (SKIP when
// absent). Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeHarnesses, unattendedIssue } from "../dist/node-config.js";
import { planTask, prepareLaunchDir } from "../dist/node-executors.js";

let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};
const tmp = () => mkdtempSync(join(tmpdir(), "uw-gh360-"));
const fakeBin = (names) => {
  const dir = tmp();
  for (const n of names) { writeFileSync(join(dir, n), "#!/bin/sh\nexit 0\n"); chmodSync(join(dir, n), 0o755); }
  return dir;
};

const MUSE_ARGS = ["exec", "--trust-workspace", "--disable-approval", "--user-input-auto-resolve", "--disable-reminders"];

// --- discovery / defaults ---------------------------------------------------
{
  const bin = fakeBin(["muse"]);
  const found = probeHarnesses(bin);
  report(found.muse?.executable === join(bin, "muse"), "positive: probe discovers muse binary on PATH");
  report(JSON.stringify(found.muse?.args) === JSON.stringify(MUSE_ARGS), "positive: probed args are the unattended exec argv", JSON.stringify(found.muse?.args));
  report(found.muse?.promptSep === "--", "positive: probed entry carries the -- prompt separator");
  report(unattendedIssue("muse", found.muse) === null, "positive: probed argv passes the unattended check");
  report(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec"] })?.includes("--disable-approval") ?? false,
    "negative: bare `exec` (no trust/approval bypass) still warns");
  report(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec", "--trust-workspace"] }) !== null,
    "negative: trust without approval bypass still warns");
  report(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec", "--disable-approval"] }) !== null,
    "negative: approval bypass without workspace trust still warns (job dir .mcp.json would be ignored)");
  report(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec", "--yolo"] }) === null,
    "positive: --yolo is accepted as an operator override (not the default)");
}

// --- launch plan argv ---------------------------------------------------------
{
  const ws = tmp();
  const plan = planTask(
    { id: "t1", type: "launch-agent", params: { workspace_id: "w1", harness: "muse", prompt: "PROMPT-XYZ" } },
    { allowed_task_types: ["launch-agent"], workspace_ids: ["w1"] },
    { workspaces: { w1: ws }, harnesses: { muse: { executable: "/bin/echo", args: MUSE_ARGS, promptSep: "--" } } },
  );
  report(JSON.stringify(plan.args) === JSON.stringify([...MUSE_ARGS, "--", "PROMPT-XYZ"]),
    "positive: launch plan is exec … -- then the prompt positional", JSON.stringify(plan.args));
  report(plan.launch?.promptIndex === plan.args.length - 1, "positive: prompt index marks the appended prompt");
}

// --- worker MCP config dialect --------------------------------------------------
const worker = { UNDERWRIGHT_TASK_ID: "gh-360", UNDERWRIGHT_MCP_URL: "http://x/worker/mcp", UNDERWRIGHT_TOKEN: "uw_worker_" + "b".repeat(64) };
{
  const ws = tmp();
  const r = prepareLaunchDir(ws, { id: "job-m1", type: "launch-agent", params: {}, worker }, ".", "muse");
  const mcp = JSON.parse(readFileSync(join(r.cwd, ".mcp.json"), "utf8"));
  const uw = mcp.mcpServers?.underwright ?? {};
  report(uw.type === "streamable-http" && uw.url === "http://x/worker/mcp",
    "positive: muse job dir gets streamable-http .mcp.json", JSON.stringify(uw));
  report(uw.headers?.Authorization === "Bearer ${UNDERWRIGHT_TOKEN}" && !JSON.stringify(mcp).includes(worker.UNDERWRIGHT_TOKEN),
    "positive: bearer is env-forwarded — no literal token on disk");
}
{
  const ws = tmp();
  const r = prepareLaunchDir(ws, { id: "job-m2", type: "launch-agent", params: {}, worker }, ".", "claude");
  const mcp = JSON.parse(readFileSync(join(r.cwd, ".mcp.json"), "utf8"));
  report(mcp.mcpServers?.underwright?.type === "http" && mcp.mcpServers.underwright.headers?.Authorization === `Bearer ${worker.UNDERWRIGHT_TOKEN}`,
    "negative: non-muse jobs keep the literal http bearer config (no regression)");
}

// --- live discovery (optional) -------------------------------------------------
{
  const found = probeHarnesses();
  if (!found.muse) report(null, "live: no muse binary on this PATH — install Muse Code, then re-run");
  else {
    report(found.muse.executable.endsWith("muse"), "live: muse discovered on this host", found.muse.executable);
  }
}

process.exit(failed ? 1 : 0);
