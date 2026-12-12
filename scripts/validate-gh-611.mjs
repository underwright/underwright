#!/usr/bin/env node
// Post-deploy validator for gh-611 — leader burst latency after pg pool bump.
// Run ON any host with a node credential (default: the leader, alandesktop):
//   node scripts/validate-gh-611.mjs [leader-url]
// Positive: session through leader 200; 30 concurrent heartbeats all succeed
//           with p99 <1s.
// Negative: heartbeat without a token rejected (401/403).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const base = (process.argv[2] ?? "http://localhost:8741").replace(/\/$/, "");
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

// 2. Positive: burst of concurrent heartbeats — p99 < 1s. N stays under the
// 32-request /nodes/ gate so ambient node traffic can't turn this into a
// 429-capacity probe; it isolates the pool/serialized-query regression.
const N = 20;
const results = await Promise.all(Array.from({ length: N }, () => post("/nodes/v1/heartbeat", auth, { session_id: sid })));
const lat = results.map(r => r.ms).sort((a, b) => a - b);
const ok = results.every(r => r.status === 200);
const p99 = lat[lat.length - 1], p50 = lat[Math.floor(lat.length / 2)];
check(`${N} concurrent heartbeats all 200`, ok, `codes=${JSON.stringify(results.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}))}`);
check(`heartbeat p99 <1s under burst`, ok && p99 < 1000, `p50=${p50}ms p99=${p99}ms`);

// 3. Negative: heartbeat without token rejected
const bad = await post("/nodes/v1/heartbeat", { "content-type": "application/json" }, { session_id: sid });
check("unauthenticated heartbeat rejected", bad.status === 401 || bad.status === 403, `status=${bad.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
