#!/usr/bin/env node
// Post-deploy validator for gh-606 — leader on Lakebase pooler host.
// Run ON the leader host (alandesktop) after the env switch:
//   node scripts/validate-gh-606.mjs
// Positive: real node session through the leader returns 200 + session_id.
// Negative: unsigned webhook POST still 401; DATABASE_URL uses -pooler host;
//           no CONNECTION_CLOSED / self-fencing in the last journal window;
//           session round-trip stays under 1s (AC: <1s sustained).
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const sh = (cmd) => execSync(cmd, { encoding: "utf8", timeout: 30000 }).trim();
const post = async (path, headers, body) => {
  const res = await fetch(`http://localhost:8741${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

// 1. DATABASE_URL targets the pooler host
const env = readFileSync(`${homedir()}/.config/underwright/standby-ha.env`, "utf8");
check("DATABASE_URL uses -pooler host", /-pooler\.database\./.test(env));
check("DATABASE_URL no longer direct host", !/ep-[a-z0-9]+\.database\./.test(env.replace(/-pooler/g, "")));

// 2. Positive: real session returns 200
let sessionOk = false;
try {
  const cred = JSON.parse(readFileSync(`${homedir()}/.local/state/underwright/node/credential.json`, "utf8"));
  const t0 = Date.now();
  const r = await post("/nodes/v1/session", { "content-type": "application/json", authorization: `Bearer ${cred.token}` }, { version: 1 });
  const ms = Date.now() - t0;
  sessionOk = r.status === 200 && typeof r.json.session_id === "string";
  check("node session through leader returns 200 + session_id", sessionOk, `status=${r.status}`);
  check("node session round-trip < 1000ms", ms < 1000, `${ms}ms`);
} catch (e) {
  check("node session through leader returns 200 + session_id", false, e.message);
}

// 3. Negative: unsigned webhook still rejected
const w = await post("/github/webhook", { "x-github-event": "ping" }, {});
check("unsigned webhook POST rejected", w.status === 401 || w.status === 503, `status=${w.status}`);

// 4. Negative: no pg connection drops in the last 10 min of leader journal
const closed = sh(`journalctl --user -u underwright-standby.service --since '10 min ago' --no-pager | grep -c 'CONNECTION_CLOSED' || true`);
check("no CONNECTION_CLOSED in last 10 min", closed === "0", `count=${closed}`);
const fenced = sh(`journalctl --user -u underwright-standby.service --since '10 min ago' --no-pager | grep -c 'fenced: leader lease expired' || true`);
check("no self-fencing (leader lease expired) in last 10 min", fenced === "0", `count=${fenced}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
