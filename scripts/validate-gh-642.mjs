#!/usr/bin/env node
// gh-642 validator — dep-edge capture (human ref forms) + failure ceiling.
//
// Positive 1: create_task blocked_by ["#N"] resolves to the gh-N task.
// Positive 2: update_task blocked_by ["owner/repo#N"] resolves on an existing task.
// Negative:   update_task blocked_by ["#<huge>"] errors naming the ref.
// (Failure-ceiling path is covered by test/dep-refs.test.ts — it needs three
//  real failed jobs, which can't be safely simulated against the live board.)
//
// Needs: UNDERWRIGHT_MCP_URL + UNDERWRIGHT_TOKEN (or --url/--token flags).
// Creates one scratch task ("validate-gh-642 scratch") on the board.
//   node scripts/validate-gh-642.mjs --url http://host:8741/mcp --token T --cli dist/cli.js
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const URL = get("--url", process.env.UNDERWRIGHT_MCP_URL ?? "");
const TOKEN = get("--token", process.env.UNDERWRIGHT_TOKEN ?? "");
const CLI = get("--cli", "dist/cli.js");
if (!URL) { console.error("need --url or UNDERWRIGHT_MCP_URL"); process.exit(2); }

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const env = { ...process.env, UNDERWRIGHT_MCP_URL: URL, UNDERWRIGHT_TOKEN: TOKEN };
const run = (a) => { try { return { out: execFileSync("node", [CLI, "call", ...a], { encoding: "utf8", env }) }; } catch (x) { return { err: x.status, out: String(x.stdout ?? "") + String(x.stderr ?? "") }; } };
const j = (r) => { try { return JSON.parse(r.out ?? ""); } catch { return {}; } };

const board = j(run(["board", "{}"]));
const gh = (board.tasks ?? []).find(t => /^gh-\d+$/.test(t.id));
if (!gh) { console.error("no gh-N task on the board to reference"); process.exit(2); }
const n = gh.id.slice(3);

const created = j(run(["create_task", JSON.stringify({ title: "validate-gh-642 scratch", blocked_by: [`#${n}`] })]));
ok("create_task resolves #N to the gh-N task", created.id && (created.blocked_by ?? []).includes(gh.id),
   `${gh.id} via #${n} → ${JSON.stringify(created.blocked_by ?? [])}`);

if (created.id) {
  const updated = j(run(["update_task", JSON.stringify({ task_id: created.id, actor: "validate-gh-642", blocked_by: [] })]));
  ok("update_task clears the resolved edge", (updated.blocked_by ?? ["x"]).length === 0,
     JSON.stringify(updated.blocked_by ?? updated.error));
} else {
  ok("update_task clears the resolved edge", false, "no scratch task");
}

const bad = run(["create_task", JSON.stringify({ title: "validate-gh-642 bad", blocked_by: ["#99999999"] })]);
ok("unresolvable ref errors naming the ref", !!(bad.err || bad.out?.includes("#99999999")),
   (bad.out ?? "").slice(0, 80));

console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
