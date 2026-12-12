#!/usr/bin/env node
// gh-601 validator — `underwright status` (requires `npm run build`).
//   node scripts/validate-status-cli.mjs
// Seeds a throwaway sqlite store through Store methods, then drives the real
// CLI (dist/cli.js) and checks exit codes + the --json report.
// Positive: healthy seeded store → exit 0, six sections, nodes/jobs/seats/
//           dispatch counted correctly; text mode prints every section;
//           --remote against a live `serve --http` reads the same report with
//           no local DB (UNDERWRIGHT_DB points at a nonexistent path).
// Negative: stale last_seen_at → exit 1 naming the silent node (nodes:);
//           a fenced HA member (503 /ha/readiness) → exit 1 naming the ha
//           fence; open work with zero dispatchable → exit 1 (dispatch:).
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

const root = resolve(new URL("..", import.meta.url).pathname);
const cli = join(root, "dist", "cli.js");
const { openStore } = await import(join(root, "dist", "store.js"));

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };

const dir = mkdtempSync(join(tmpdir(), "uw-status-"));
const db = join(dir, "underwright.db");
// Minimal explicit policy: no schedule (schedule section n/a), serve accepts it.
writeFileSync(join(dir, "underwright.policy.json"), JSON.stringify({ dispatcher: { enabled: false } }));
const env = { ...process.env, UNDERWRIGHT_DB: db, UNDERWRIGHT_POLICY: join(dir, "underwright.policy.json"), UNDERWRIGHT_TOKEN: "", DATABASE_URL: "", UNDERWRIGHT_HA_DOMAIN: "", UNDERWRIGHT_HA_INSTANCE: "" };
// Async spawn: the fenced-member fake server lives in this process, so the
// event loop must keep running while the CLI talks to it.
const run = (args, extra = {}) => new Promise((done) => {
  const p = spawn(process.execPath, [cli, "status", ...args], { cwd: dir, env: { ...env, ...extra } });
  let out = "", err = "";
  p.stdout.on("data", d => { out += d; });
  p.stderr.on("data", d => { err += d; });
  const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
  p.on("close", (code) => {
    clearTimeout(timer);
    let json = null;
    try { json = JSON.parse(out); } catch { /* text mode */ }
    done({ code, out, err, json });
  });
});

// ── seed: one approved node (heartbeating), a dispatchable task, jobs, a seat
const hash = (s) => createHash("sha256").update(s).digest("hex");
const store = await openStore(db);
const secret = randomBytes(32).toString("hex");
const enr = await store.createNodeEnrollment({ version: 1, name: "val-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
await store.approveNodeEnrollment(enr.id, enr.code, { allowed_task_types: ["run-script"], workspace_ids: [] }, "validator");
const cred = await store.exchangeNodeEnrollment(enr.id, secret);
const sess = await store.startNodeSession(cred.token);
await store.nodeHeartbeat(cred.token, sess.session_id, {});
await store.createTask({ id: "val-ready", title: "dispatchable", estimate: "S", ac_ids: ["ac-1"], created_by: "validator" });
await store.createTask({ id: "val-raw", title: "untriaged", created_by: "validator" });
for (const status of ["done", "failed"]) {
  await store.submitJob({ agent_id: "validator", type: "test", command: "true" });
  const job = await store.nextJob("validator");
  await store.finishJob(job.id, status, "", "validator", job.lease_token);
}
await store.submitJob({ agent_id: "validator", type: "test", command: "true" }); // stays queued
await store.recordSeatState({ provider: "anthropic", account: "acct", seat: "seat-1", node: "val-node", state: "available", actor: "validator" });
await store.close();

// ── positive: healthy store
const ok = await run(["--json"]);
const s = ok.json?.sections ?? {};
check("healthy store exits 0", ok.code === 0, `code=${ok.code} faults=${JSON.stringify(ok.json?.faults)} ${ok.err.trim().slice(0, 200)}`);
check("--json has all six sections", ["nodes", "jobs", "dispatch", "seats", "schedule", "ha"].every(k => s[k]?.status), Object.keys(s).join(","));
check("nodes: 1 approved, 1 healthy, fresh", s.nodes?.approved === 1 && s.nodes?.healthy === 1 && s.nodes?.nodes?.[0]?.freshness === "fresh", JSON.stringify(s.nodes?.nodes?.[0] ?? {}).slice(0, 200));
check("jobs: done=1 failed=1 queued=1, outcome rollup", s.jobs?.done === 1 && s.jobs?.failed === 1 && s.jobs?.queued === 1 && s.jobs?.outcome_reasons?.unspecified === 1, JSON.stringify({ d: s.jobs?.done, f: s.jobs?.failed, q: s.jobs?.queued, r: s.jobs?.outcome_reasons }));
check("dispatch: dispatchable=1 untriaged=1", s.dispatch?.dispatchable === 1 && s.dispatch?.untriaged === 1 && s.dispatch?.status === "warn", JSON.stringify({ open: s.dispatch?.open, dispatchable: s.dispatch?.dispatchable, untriaged: s.dispatch?.untriaged }));
check("seats: 1 fresh seat", s.seats?.total === 1 && s.seats?.fresh === 1 && s.seats?.seats?.[0]?.freshness === "fresh", JSON.stringify(s.seats?.by_state));
check("ha: single-node n/a, not fenced", s.ha?.status === "n/a" && s.ha?.writes_fenced === false);
const txt = await run([]);
check("text mode prints all six sections with markers", txt.code === 0 && ["nodes", "jobs", "dispatch", "seats", "schedule", "ha"].every(k => new RegExp(`\\[(OK   |WARN |FAULT|n/a  )\\] ${k}`).test(txt.out)) && /status: ok/.test(txt.out), txt.out.split("\n")[0]);

// ── positive: --remote against a real HTTP board, no local DB
const port = 18000 + Math.floor(Math.random() * 2000);
const srv = spawn(process.execPath, [cli, "serve", "--http", `127.0.0.1:${port}`], { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
let srvErr = ""; srv.stderr.on("data", d => { srvErr += d; });
try {
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${port}/health`); break; } catch { await new Promise(r => setTimeout(r, 200)); }
  }
  const rem = await run(["--remote", `http://127.0.0.1:${port}`, "--json"], { UNDERWRIGHT_DB: join(dir, "nope", "missing.db") });
  check("--remote reads report over HTTP without local DB (exit 0)", rem.code === 0 && rem.json?.sections?.nodes?.approved === 1 && rem.json?.sections?.seats?.total === 1, `code=${rem.code} ${rem.err.trim().slice(0, 200)} ${srvErr.slice(-200)}`);
} finally {
  srv.kill("SIGTERM");
}

// ── negative: fenced HA member (non-leader answers /ha/readiness 503)
const fenced = createServer((req, res) => {
  if (req.url === "/ha/readiness") {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ready: false, state: "standby", domain_id: "dom", instance_id: "member-b", holder_id: "member-a", generation: 7, epoch: 6, lease_expires_at: new Date(Date.now() + 30_000).toISOString(), reason: "not leader", leader_url: "http://member-a" }));
  } else { res.writeHead(404); res.end(); }
});
await new Promise(r => fenced.listen(0, "127.0.0.1", r));
const fport = fenced.address().port;
const fr = await run(["--remote", `http://127.0.0.1:${fport}`, "--json"]);
check("fenced member exits non-zero", fr.code === 1, `code=${fr.code}`);
check("fenced member names the ha fence section", fr.json?.sections?.ha?.writes_fenced === true && fr.json?.faults?.some(f => f.startsWith("ha: writes fenced on member-b")), JSON.stringify(fr.json?.faults));
const ft = await run(["--remote", `http://127.0.0.1:${fport}`]);
check("fenced member text output flags [FAULT] ha", ft.code === 1 && /\[FAULT\] ha /.test(ft.out) && /FENCED/.test(ft.out));
fenced.close();

// ── negative: silent node (stale last_seen_at) — fixture backdate
const raw = new Database(db);
const stale = new Date(Date.now() - 60 * 60_000).toISOString();
raw.prepare("UPDATE nodes SET last_seen_at=?, last_poll_at=? WHERE id=?").run(stale, stale, cred.node_id);
raw.close();
const sil = await run(["--json"]);
check("stale last_seen_at exits non-zero", sil.code === 1, `code=${sil.code}`);
check("silent-node fault names the node", sil.json?.sections?.nodes?.status === "fault" && sil.json?.faults?.some(f => /^nodes: node val-node silent \d+(\.\d+)?m > 10m$/.test(f)), JSON.stringify(sil.json?.faults));

// ── negative: open work but zero dispatchable (DoR gate)
const s2 = await openStore(db);
await s2.claimTask("val-ready", "validator");
await s2.close();
const nd = await run(["--json", "--silent-minutes", "120"]);
check("open work with 0 dispatchable exits non-zero (dispatch:)", nd.code === 1 && nd.json?.faults?.some(f => f.startsWith("dispatch: 0 dispatchable of 1 open")), JSON.stringify(nd.json?.faults));

// ── bad flag → exit 2
check("invalid threshold exits 2", (await run(["--silent-minutes", "-1"])).code === 2);

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
