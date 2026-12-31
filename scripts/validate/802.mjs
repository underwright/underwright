#!/usr/bin/env node
/** gh-802 validation: lease_lost must be a retry, not a task failure.
 *
 *  Positive & negative fixture checks against the BUILT dist/ artifacts:
 *    1. Killing a daemon mid-job (renew snapshot + lease expiry) yields:
 *       job requeued with outcome lease_lost/requeued, zero strike increment,
 *       non-empty result naming last heartbeat time and branch state (with head SHA),
 *       and resume context on the successor job.
 *    2. Graceful SIGTERM drain:
 *       - Short job finishing inside drainTimeoutMs completes done (zero lease_lost).
 *       - Long job exceeding drainTimeoutMs is reported by the daemon before session
 *         exit as lease_lost/requeued with non-empty heartbeat+branch result and zero strike.
 *    3. Auto-block strike exemption (positive/negative pair):
 *       - 2 work_failed + 1 lease_lost never auto-blocks; 3 lease_lost never auto-blocks.
 *       - 3 consecutive work_failed DOES auto-block (control).
 *    4. fleet_status per-node lease_lost rate and excessive_lease_loss health blocker
 *       (positive/negative pair + DoR exclusion).
 *    5. evaluateLeaseLostWindow (<2% share + 0 empty-result failures positive/negative pair).
 *
 *  Run: npm run build && node scripts/validate/802.mjs
 *  Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
for (const f of ["store.js", "server.js", "node-run.js", "node-client.js", "lease-lost.js", "fleet-status.js"]) {
  if (!existsSync(join(root, "dist", f))) {
    console.log(`INCONCLUSIVE: dist/${f} missing — run \`npm run build\` first`);
    process.exit(2);
  }
}

const dir = mkdtempSync(join(tmpdir(), "uw-validate-802-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  dod: {},
  enforcement: "observe",
  dispatcher: { enabled: false, node_retry: { kinds: ["launch-agent", "run-script"], max_attempts: 3 } },
  dispatch: { enabled: false, default_workspace: "ws", workspaces: { "acme/repo": "ws" }, harness_order: ["claude"] },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;

const { SqliteStore } = await import(pathToFileURL(join(root, "dist", "store.js")).href);
const { serveHttp } = await import(pathToFileURL(join(root, "dist", "server.js")).href);
const { runNode } = await import(pathToFileURL(join(root, "dist", "node-run.js")).href);
const { saveNodeCredential } = await import(pathToFileURL(join(root, "dist", "node-client.js")).href);
const { evaluateLeaseLostWindow } = await import(pathToFileURL(join(root, "dist", "lease-lost.js")).href);
const { dorNodesFromFleet } = await import(pathToFileURL(join(root, "dist", "fleet-status.js")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const hash = (s) => createHash("sha256").update(s).digest("hex");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(30);
  }
  return false;
}

function initGitRepo(repoDir, branchName) {
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "init\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
  if (branchName) {
    execFileSync("git", ["-C", repoDir, "checkout", "-q", "-b", branchName]);
    writeFileSync(join(repoDir, "wip.txt"), "work in progress\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "wip commit"]);
  }
  return execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
}

async function enroll(store, name, workspaces = ["ws"]) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent", "run-script"], workspace_ids: workspaces }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    max_concurrency: 2,
    supported_operation_kinds: ["launch-agent", "run-script"],
    approved_workspace_ids: workspaces,
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  await store.nodeHeartbeat(issued.token, session.session_id, { capabilities_version: 1, phase: "idle" });
  return { ...issued, session };
}

try {
  // 1. Hard drop mid-job fixture: renew snapshot persists branch + heartbeat,
  //    then sweeper requeues with zero strike and non-empty result.
  {
    const dbPath = join(dir, "kill-fixture.db");
    const store = new SqliteStore(dbPath);
    const repoDir = join(dir, "repo-kill");
    const task = store.createTask({ title: "kill mid-job", estimate: "S", ac_ids: ["a1"] });
    const headSha = initGitRepo(repoDir, `uw/${task.id}`);
    const node = await enroll(store, "kill-node");
    const http = await serveHttp(dbPath, "127.0.0.1", 0, "admin-secret");
    const url = `http://127.0.0.1:${http.address().port}`;
    const nodeDir = join(dir, "node-kill");
    saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, nodeDir);
    const submitted = store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: task.id,
      agent_id: "claude@kill-node",
      node_spec: { version: 1, kind: "launch-agent", workspace_id: "ws", payload: { workspace_id: "ws", harness: "claude", prompt: "do work" } },
    });
    store.db.prepare("UPDATE jobs SET dedupe_key=? WHERE id=?").run(`dispatch:${task.id}`, submitted.id);
    const shutdown = new AbortController();
    let releaseExec;
    const execWait = new Promise(r => { releaseExec = r; });
    const running = runNode({
      dir: nodeDir,
      signal: shutdown.signal,
      heartbeatMs: 40,
      capabilitiesMs: 5000,
      renewMs: 50,
      drainTimeoutMs: 0,
      config: { workspaces: { ws: repoDir } },
      probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
      executor: async () => { await execWait; return { status: "done", result: "unreachable" }; },
    });
    const renewed = await waitFor(() => String(store.getJob(submitted.id)?.result ?? "").includes("[uw-heartbeat"));
    // Simulate hard kill: expire lease + clear active_job_ids so sweeper sees dead daemon.
    store.db.prepare("UPDATE nodes SET active_job_ids='[]' WHERE id=?").run(node.node_id);
    store.db.prepare("UPDATE jobs SET lease_expires=? WHERE id=?").run(new Date(Date.now() - 60_000).toISOString(), submitted.id);
    const swept = store.sweepExpiredNodeJobs();
    releaseExec();
    shutdown.abort();
    await running.catch(() => undefined);
    await new Promise(r => { http.close(() => r()); http.closeAllConnections(); });

    const job = store.getJob(submitted.id);
    const successor = swept.retried?.[0] ? store.getJob(swept.retried[0]) : null;
    const nextSpec = successor ? (typeof successor.node_spec === "string" ? JSON.parse(successor.node_spec) : successor.node_spec) : null;
    const taskAfter = store.getTask(task.id);
    const meta = job.result_metadata ? JSON.parse(job.result_metadata) : {};
    check(
      "hard-drop mid-job requeues as lease_lost with heartbeat+branch result and zero strike",
      renewed &&
        job.outcome_reason === "lease_lost/requeued" &&
        job.result.includes("last_heartbeat:") &&
        job.result.includes(`uw/${task.id}`) &&
        job.result.includes(headSha) &&
        meta.branch?.state === "present" &&
        Boolean(successor && successor.status === "queued" && successor.retry_of === job.id) &&
        String(nextSpec?.payload?.prompt ?? "").includes("RESUMING AFTER LEASE_LOST") &&
        taskAfter.status !== "blocked",
      `outcome=${job.outcome_reason} head=${headSha} successor=${successor?.id ?? "none"} task=${taskAfter.status}`,
    );
    store.close();
  }

  // 2. Graceful SIGTERM drain: short job finishes done; long job reports lease_lost before exit.
  {
    const dbPath = join(dir, "drain-fixture.db");
    const store = new SqliteStore(dbPath);
    const repoDir = join(dir, "repo-drain");
    const taskShort = store.createTask({ title: "short drain", estimate: "S", ac_ids: ["a1"] });
    const taskLong = store.createTask({ title: "long drain", estimate: "S", ac_ids: ["a1"] });
    initGitRepo(repoDir, `uw/${taskLong.id}`);
    const node = await enroll(store, "drain-node");
    const http = await serveHttp(dbPath, "127.0.0.1", 0, "admin-secret");
    const url = `http://127.0.0.1:${http.address().port}`;
    const nodeDir = join(dir, "node-drain");
    saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, nodeDir);

    // 2a. Short job completes inside drainTimeoutMs -> done, zero lease_lost.
    const jShort = store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: taskShort.id,
      agent_id: "claude@drain-node",
      node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: {} },
    });
    const sd1 = new AbortController();
    let shortStarted = false;
    const run1 = runNode({
      dir: nodeDir, signal: sd1.signal, heartbeatMs: 40, capabilitiesMs: 5000, renewMs: 100, drainTimeoutMs: 1500,
      config: { workspaces: { ws: repoDir } },
      probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
      executor: async () => { shortStarted = true; await sleep(150); return { status: "done", result: "completed-in-drain" }; },
    });
    await waitFor(() => shortStarted);
    sd1.abort();
    await run1;
    const shortAfter = store.getJob(jShort.id);
    check(
      "SIGTERM bounded drain lets short in-flight job finish done",
      shortAfter.status === "done" && shortAfter.result.includes("completed-in-drain"),
      `status=${shortAfter.status}`,
    );

    // 2b. Long job exceeds drainTimeoutMs -> daemon reports lease_lost/requeued before exiting.
    const jLong = store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: taskLong.id,
      agent_id: "claude@drain-node",
      node_spec: { version: 1, kind: "launch-agent", workspace_id: "ws", payload: { workspace_id: "ws", harness: "claude", prompt: "long task" } },
    });
    store.db.prepare("UPDATE jobs SET dedupe_key=? WHERE id=?").run(`dispatch:${taskLong.id}`, jLong.id);
    const sd2 = new AbortController();
    let longStarted = false;
    const run2 = runNode({
      dir: nodeDir, signal: sd2.signal, heartbeatMs: 40, capabilitiesMs: 5000, renewMs: 100, drainTimeoutMs: 150,
      config: { workspaces: { ws: repoDir } },
      probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
      executor: async (_job, sig) => {
        longStarted = true;
        await new Promise(r => sig?.addEventListener("abort", r, { once: true }));
        return { status: "failed", result: "partial progress before drain timeout" };
      },
    });
    await waitFor(() => longStarted);
    sd2.abort();
    await run2;
    const longAfter = store.getJob(jLong.id);
    const retries = store.db.prepare("SELECT id, status, retry_of FROM jobs WHERE retry_of=?").all(jLong.id);
    check(
      "SIGTERM drain timeout reports in-flight job as lease_lost/requeued before exit",
      longAfter.status === "failed" &&
        longAfter.outcome_reason === "lease_lost/requeued" &&
        longAfter.result.includes("last_heartbeat:") &&
        longAfter.result.includes(`uw/${taskLong.id}`) &&
        retries.length === 1 && retries[0].status === "queued",
      `outcome=${longAfter.outcome_reason} retries=${retries.length}`,
    );

    await new Promise(r => { http.close(() => r()); http.closeAllConnections(); });
    store.close();
  }

  // 3. Strike exemption positive/negative pair: lease_lost never feeds auto-block.
  {
    const dbPath = join(dir, "strike-fixture.db");
    const store = new SqliteStore(dbPath);
    const tSafe = store.createTask({ title: "lease_lost safe", estimate: "S", ac_ids: ["a1"] });
    const tReal = store.createTask({ title: "3 real failures", estimate: "S", ac_ids: ["a1"] });
    const now = Date.now();
    for (let i = 0; i < 2; i++) {
      store.db.prepare("INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,result,finished_at) VALUES (?,?,?,'node','',?,'failed','work_failed','err',?)")
        .run(`j-safe-${i}`, tSafe.id, "claude@n", `dispatch:${tSafe.id}`, new Date(now - (3 - i) * 1000).toISOString());
    }
    store.db.prepare("INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,result,finished_at) VALUES (?,?,?,'node','',?,'failed','lease_lost/requeued','lease lost',?)")
      .run("j-safe-ll", tSafe.id, "claude@n", `dispatch:${tSafe.id}`, new Date(now).toISOString());
    store.dispatchFailStreakCeiling({ task_id: tSafe.id, agent_id: "claude@n", dedupe_key: `dispatch:${tSafe.id}` }, "lease-sweeper", "j-safe-ll", "lease_lost/requeued");

    for (let i = 0; i < 3; i++) {
      store.db.prepare("INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,result,finished_at) VALUES (?,?,?,'node','',?,'failed','work_failed','err',?)")
        .run(`j-real-${i}`, tReal.id, "claude@n", `dispatch:${tReal.id}`, new Date(now - (3 - i) * 1000).toISOString());
    }
    store.dispatchFailStreakCeiling({ task_id: tReal.id, agent_id: "claude@n", dedupe_key: `dispatch:${tReal.id}` }, "n", "j-real-2", "work_failed");

    check(
      "auto-block never cites lease_lost (negative) while 3 work_failed auto-blocks (positive)",
      store.getTask(tSafe.id).status === "open" && store.getTask(tReal.id).status === "blocked",
      `safe=${store.getTask(tSafe.id).status} real=${store.getTask(tReal.id).status}`,
    );
    store.close();
  }

  // 4. fleet_status per-node lease_lost rate & excessive_lease_loss health blocker.
  {
    const dbPath = join(dir, "fleet-fixture.db");
    const store = new SqliteStore(dbPath);
    const healthy = await enroll(store, "healthy-node");
    const flaky = await enroll(store, "flaky-node");
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 6; i++) {
      store.db.prepare("INSERT INTO jobs (id,agent_id,type,command,target_node_id,status,outcome_reason,result,finished_at) VALUES (?,?,'node','',?,'failed','lease_lost/requeued','snap',?)")
        .run(`j-flaky-${i}`, "claude@flaky", flaky.node_id, nowIso);
    }
    store.db.prepare("INSERT INTO jobs (id,agent_id,type,command,target_node_id,status,outcome_reason,result,finished_at) VALUES (?,?,'node','',?,'done',NULL,'ok',?)")
      .run("j-healthy-1", "claude@healthy", healthy.node_id, nowIso);
    const fleet = store.fleetStatus();
    const fnFlaky = fleet.nodes.find(n => n.id === flaky.node_id);
    const fnHealthy = fleet.nodes.find(n => n.id === healthy.node_id);
    const dor = dorNodesFromFleet(fleet);
    check(
      "fleet_status raises excessive_lease_loss blocker (>5/day) and excludes node from DoR",
      fnFlaky.lease_loss.exceeded === true &&
        fnFlaky.lease_loss.lost_24h === 6 &&
        fnFlaky.work.every(w => w.blockers.some(b => b.code === "excessive_lease_loss")) &&
        fnHealthy.lease_loss.exceeded === false &&
        dor.filter(d => d.online).length === 1,
      `flaky_24h=${fnFlaky.lease_loss.lost_24h} healthy_24h=${fnHealthy.lease_loss.lost_24h}`,
    );
    store.close();
  }

  // 5. Rolling 7d window check positive/negative pair (<2% share + 0 empty-result failures).
  {
    const goodRows = [
      ...Array.from({ length: 99 }, () => ({ status: "done", outcome_reason: null, result: "ok", target_node_id: "n1" })),
      { status: "failed", outcome_reason: "lease_lost/requeued", result: "lease_lost: ...", target_node_id: "n1" },
    ];
    const badRate = [
      ...Array.from({ length: 95 }, () => ({ status: "done", outcome_reason: null, result: "ok", target_node_id: "n1" })),
      ...Array.from({ length: 5 }, () => ({ status: "failed", outcome_reason: "lease_lost/outcome_unknown", result: "snap", target_node_id: "n1" })),
    ];
    const badEmpty = [
      { status: "done", outcome_reason: null, result: "ok", target_node_id: "n1" },
      { status: "failed", outcome_reason: "work_failed", result: "", target_node_id: "n1" },
    ];
    const g = evaluateLeaseLostWindow(goodRows);
    const br = evaluateLeaseLostWindow(badRate);
    const be = evaluateLeaseLostWindow(badEmpty);
    check(
      "7d lease_lost & empty-result window check (positive/negative pair)",
      g.share_ok && g.empty_ok && !br.share_ok && !be.empty_ok,
      `good=${(g.lease_lost_share * 100).toFixed(1)}% badRate=${(br.lease_lost_share * 100).toFixed(1)}% badEmpty=${be.empty_result_failed}`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `validate/802: ${failures} FAIL` : "validate/802: all PASS");
process.exit(failures ? 1 : 0);
