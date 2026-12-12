#!/usr/bin/env node
// gh-637 validator — `underwright call` MCP-less fallback verb.
//
// Positive: `call board '{}'` reaches the live board and returns tasks.
// Negative: a bad token is refused (non-zero exit / error output).
//
// Needs: UNDERWRIGHT_MCP_URL + UNDERWRIGHT_TOKEN (or --url/--token flags).
//   node scripts/validate-worker-fallback.mjs --url http://host:8741/mcp --token T --cli dist/cli.js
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
const run = (a, e = env) => { try { return { out: execFileSync("node", [CLI, "call", ...a], { encoding: "utf8", env: e }) }; } catch (x) { return { err: x.status, out: String(x.stdout ?? "") + String(x.stderr ?? "") }; } };

const board = run(["board", "{}"]);
let nTasks = -1;
try { nTasks = JSON.parse(board.out ?? "").tasks?.length ?? -1; } catch {}
ok("call board returns the task list", nTasks >= 0, `${nTasks} tasks`);

const denied = run(["board", "{}"], { ...env, UNDERWRIGHT_TOKEN: "bogus" });
ok("bad token refused", !!(denied.err || /error|unauthorized/i.test(denied.out ?? "")), denied.err ? `exit ${denied.err}` : denied.out?.slice(0, 60));

console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
