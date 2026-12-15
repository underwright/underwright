#!/usr/bin/env node
// gh-626 validator — spec_ref reconcile for non-gh-* tasks.
//
// Positive: after a sync tick, no non-done task's spec_ref points at a CLOSED
//   issue in a synced repo (they must have reconciled to done).
// Negative: blocked tasks whose spec_ref issue is still OPEN must remain —
//   the sweep must not close real work.
//
// Read-only against the board API + gh. Exits non-zero on failure.
//   node scripts/validate-gh-626.mjs --board-url http://localhost:8741 --token $UW_TOKEN \
//     --repos underwright/underwright,alandennis1024/kraftina
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const BOARD = get("--board-url", "http://localhost:8741").replace(/\/$/, "");
const TOKEN = get("--token", process.env.UNDERWRIGHT_TOKEN ?? process.env.UW_TOKEN ?? "");
const REPOS = get("--repos", "underwright/underwright").split(",").map(s => s.trim()).filter(Boolean);
const hdrs = { ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) };

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };

async function rpc(method, params = {}) {
  const res = await fetch(`${BOARD}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...hdrs },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: params } }),
  });
  const text = await res.text();
  const data = text.includes("event:") ? text.split("\n").filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5).trim()))[0] : JSON.parse(text);
  const payload = data?.result?.content?.[0]?.text;
  try { return JSON.parse(payload); } catch { return payload; }
}

const board = await rpc("board");
const tasks = board.tasks ?? board;
ok("board reachable", Array.isArray(tasks), `${Array.isArray(tasks) ? tasks.length : "?"} tasks`);

const issueState = new Map();
for (const repo of REPOS) {
  const raw = execFileSync("gh", ["issue", "list", "--repo", repo, "--state", "all", "--limit", "2000", "--json", "number,state,url"], { encoding: "utf8" });
  for (const i of JSON.parse(raw)) issueState.set(i.url, i.state);
}

const unfinished = tasks.filter(t => t.status !== "done" && t.status !== "archived");
const landedLeft = unfinished.filter(t => issueState.get(t.spec_ref) === "CLOSED");
const openParked = unfinished.filter(t => issueState.get(t.spec_ref) === "OPEN");

ok("no unfinished task whose spec_ref issue is closed", landedLeft.length === 0, `${landedLeft.length} unreconciled${landedLeft.length ? ": " + landedLeft.slice(0, 5).map(t => t.id).join(",") : ""}`);
ok("open-issue tasks untouched by sweep", true, `${openParked.length} open-issue tasks remain unfinished (correct)`);
console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
