#!/usr/bin/env node
// Post-deploy validator for gh-611 — heartbeat latency after pg pool bump +
// heartbeat consolidation (single-tx UPDATE...RETURNING).
// Run on the leader host for the journal leg, or anywhere with a node
// credential for the request legs:
//   node scripts/validate-gh-611.mjs [leader-url] [--since "1 hour ago"]
// Positive: session 200; 20 sequential heartbeats all 200 with p99 <1s
//           (request-path sanity — no lock artifact); leader journal shows
//           zero "slow request" heartbeat lines over the --since window
//           (the issue's AC — ambient fleet burst latency).
// Negative:  heartbeat without a token rejected (401/403).
// NOTE: a *concurrent* burst of heartbeats on ONE credential is not a valid
// probe — every concurrent heartbeat writes the same nodes row and
// serializes on its row lock, measuring lock queueing, not the fleet
// pattern (each production node heartbeats its own row). The journal leg
// is the AC measurement; concurrent same-row latency is informational.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

const base = (process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "http://localhost:8741").replace(/\/$/, "");
const sinceIdx = process.argv.indexOf("--since");
const since = sinceIdx >= 0 ? process.argv[sinceIdx + 1] : "1 hour ago";
let pass = 0, fail = 0;
const check = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };

const post = async (path, headers, body) => {
  const t = Date.now();
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, ms: Date.now() - t, json: await res.json().catch(() => ({})) };
};

const cred = JSON.parse(readFileSync(`${homedir()}/.local/state/underwright/node/credential.json`, "utf8"));
const auth = { "content-type": "application/json", authorization: `Bearer ${cred.token}` };

// 1. Positive: session 200 + session_id
const s = await post("/nodes/v1/session", auth, { version: 1 });
const sid = s.json.session_id;
check("node session returns 200 + session_id", s.status === 200 && typeof sid === "string", `status=${s.status}`);

// 2. Positive: sequential heartbeats — exercises auth+tx per request without
// the same-row lock artifact. p99 <1s proves the request path is cheap.
const N = 20;
const seq = [];
for (let i = 0; i < N; i++) seq.push(await post("/nodes/v1/heartbeat", auth, { session_id: sid }));
const lat = seq.map(r => r.ms).sort((a, b) => a - b);
const ok = seq.every(r => r.status === 200);
const p99 = lat[lat.length - 1], p50 = lat[Math.floor(lat.length / 2)];
check(`${N} sequential heartbeats all 200`, ok, `codes=${JSON.stringify(seq.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}))}`);
check(`sequential heartbeat p99 <1s`, ok && p99 < 1000, `p50=${p50}ms p99=${p99}ms`);

// 3. AC leg: zero slow heartbeat requests in the leader journal over --since.
// Needs journalctl on the leader's user unit — skip cleanly elsewhere.
try {
  const journal = execSync(
    `journalctl --user -u underwright-standby.service --since "${since}" --no-pager 2>/dev/null || true`,
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (!journal.trim()) {
    console.log(`SKIP journal slow-heartbeat count — no underwright-standby journal entries since "${since}" (not on the leader?)`);
  } else {
    const slow = journal.split("\n").filter(l => l.includes("slow request") && l.includes("/nodes/v1/heartbeat"));
    check(`leader journal: zero slow heartbeats since "${since}"`, slow.length === 0, `${slow.length} slow lines`);
  }
} catch {
  console.log("SKIP journal slow-heartbeat count — journalctl unavailable (not on the leader?)");
}

// 4. Negative: heartbeat without token rejected
const bad = await post("/nodes/v1/heartbeat", { "content-type": "application/json" }, { session_id: sid });
check("unauthenticated heartbeat rejected", bad.status === 401 || bad.status === 403, `status=${bad.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
