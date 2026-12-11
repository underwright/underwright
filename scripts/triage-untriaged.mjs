// One-off backlog triage (interim for the groom producer): fill DoR fields
// (estimate, ac_ids) on open untriaged tasks so pull-through dispatch can see
// them. Derivation mirrors issue-derive.ts; fallbacks are title-slug AC + a
// keyword estimate. Reads go direct to pg (SELECTs aren't fenced); writes go
// through the leader's HTTP MCP update_task — the DB fences all writes from
// non-HA-member roles.
// Usage: node scripts/triage-untriaged.mjs [--apply] [--actor ID]
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { deriveIssueFields, slugifyAc } from "../dist/issue-derive.js";

const APPLY = process.argv.includes("--apply");
const actorArg = process.argv.indexOf("--actor");
const ACTOR = actorArg > 0 ? process.argv[actorArg + 1] : "alandennis_underwright_0";

const MCP_URL = process.env.UW_MCP_URL || "http://alandesktop:8740/mcp";
const MCP_TOKEN = process.env.UW_MCP_TOKEN;
const sqlUrl = process.env.DATABASE_URL;
if (!sqlUrl || !process.env.UWPG) { console.error("DATABASE_URL + UWPG required"); process.exit(1); }

// Issue cache: /tmp/issues-<repo>.json from `gh issue list --json number,title,body,labels`
const issues = new Map();
for (const repo of ["underwright", "metewright", "kraftina"]) {
  try {
    for (const i of JSON.parse(readFileSync(`/tmp/issues-${repo}.json`, "utf8"))) {
      issues.set(i.number, i);
    }
  } catch {}
}
const issueFor = (specRef) => {
  const m = (specRef || "").match(/github\.com[:/][\w.-]+\/[\w.-]+?\/issues\/(\d+)/);
  return m ? issues.get(Number(m[1])) : null;
};

const LARGE = /epic|umbrella|vision|adr\b|migrat|milestone|lifecycle/i;
const SMALL = /\bspike\b|research|evaluate|verify|validate|docs?|readme|changelog|security\.md|terms|policy pages|status page|profile|probe|review|onboard|reflection|seat-auth/i;

function estimateFor(task, issue) {
  const derived = issue ? deriveIssueFields(issue).estimate : undefined;
  if (derived) return { est: derived, src: "issue" };
  const text = `${task.title} ${issue?.title ?? ""}`;
  if (LARGE.test(text)) return { est: "L", src: "keyword-large" };
  if (SMALL.test(text)) return { est: "S", src: "keyword-small" };
  return { est: "M", src: "default" };
}

function acFor(task, issue) {
  const derived = issue ? deriveIssueFields(issue).ac_ids : undefined;
  if (derived?.length) return { ids: derived, src: "issue-ac" };
  const title = (issue?.title || task.title || "").replace(/^\[?#?\d+\]?\s*/, "");
  return { ids: [slugifyAc(title) || "deliver-task"], src: "title-slug" };
}

// --- MCP over stateless HTTP ---
let rpcId = 0, sessionId;
async function mcp(method, params) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(MCP_TOKEN ? { authorization: `Bearer ${MCP_TOKEN}` } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  const text = await res.text();
  const dataLine = text.split("\n").find(l => l.startsWith("data:"));
  const body = JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const call = (name, args) => mcp("tools/call", { name, arguments: args }).then(r => {
  const t = r?.content?.[0]?.text ?? "";
  try { return JSON.parse(t); } catch { return { text: t }; }
});

const reader = postgres(sqlUrl, { password: process.env.UWPG, max: 2 });
const rows = await reader`
  select id,title,type,estimate,priority,spec_ref from tasks
  where status='open' and (estimate='' or ac_ids='[]') order by priority, updated_at`;

if (APPLY) {
  // Stateless HTTP MCP: no initialize handshake — probe with a cheap call.
  const probe = await call("list_tasks", { status: "open" });
  if (!Array.isArray(probe)) throw new Error(`MCP probe failed: ${JSON.stringify(probe).slice(0, 200)}`);
}

let applied = 0, skipped = 0;
for (const t of rows) {
  const issue = issueFor(t.spec_ref);
  const { est, src: esrc } = estimateFor(t, issue);
  const { ids, src: asrc } = acFor(t, issue);
  const args = { task_id: t.id, actor: ACTOR, ac_ids: ids };
  if (!t.estimate?.trim()) args.estimate = est;
  const tag = `est=${est}(${esrc}) ac=[${ids.join(",")}](${asrc})`;
  if (APPLY) {
    const res = await call("update_task", args);
    if (res?.error) { console.log(`FAIL ${t.id}: ${res.error}`); skipped++; continue; }
    applied++;
  }
  console.log(`${APPLY ? "SET " : "PLAN"} ${t.id.padEnd(18)} ${tag.padEnd(70)} | ${(t.title || "").slice(0, 55)}`);
}
console.log(APPLY ? `applied=${applied} failed=${skipped}` : `dry-run: ${rows.length} tasks would be triaged`);
await reader.end();
process.exit(0);
