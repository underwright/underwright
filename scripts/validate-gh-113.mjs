#!/usr/bin/env node
// gh-113 post-deploy validation: agent registry + presence, validated
// send_message (near-match refusal, recipient_presence, delivery_warnings),
// message kinds (dispatcher next-task keyed on kind), read-presence.
//
// Requires: Node 18+, a checkout with `npm install && npm run build` done.
//
//   node scripts/validate-gh-113.mjs
//       offline: exercises the built store on a throwaway SQLite file
//       (created in a temp dir, deleted on exit — no shared state touched).
//
//   UNDERWRIGHT_MCP_URL=https://host/mcp UNDERWRIGHT_TOKEN=... node scripts/validate-gh-113.mjs
//       also runs deployed cases over MCP. Side effects on the deployed store
//       (by design, minimal): registers one agent `uw-validate-113@<hostname>`
//       and sends that agent one message to itself, which it then reads. No
//       other agent's mailbox is touched; nothing is sent to `human`.
//
// Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../dist/store.js";
import { nextTaskMessage } from "../dist/dispatcher.js";

let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};
const attempt = async (name, fn) => {
  try { await fn(); } catch (e) { report(false, name, `threw: ${e?.message ?? e}`); }
};

// --- offline cases against the built store ----------------------------------
const dir = mkdtempSync(join(tmpdir(), "uw-validate-113-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  dod: { default: { evidence: ["test_run"] } }, enforcement: "observe",
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
}));
const priorPolicy = process.env.UNDERWRIGHT_POLICY;
process.env.UNDERWRIGHT_POLICY = policyPath;
const store = new SqliteStore(join(dir, "v.db"));
try {
  await attempt("offline", async () => {
    const me = "claude@validate-box";
    const t = store.createTask({ title: "v" });
    store.claimTask(t.id, me);
    const row = store.listAgents().find(a => a.agent_id === me);
    report(row?.presence === "live" && row?.harness === "claude", "positive AC1: claim_task registers the agent as live with harness parsed");
    store.db.prepare("UPDATE agents SET last_seen=? WHERE agent_id=?").run(new Date(Date.now() - 45 * 60_000).toISOString(), me);
    report(store.listAgents().find(a => a.agent_id === me)?.presence === "stale", "negative AC1: 45m without activity reads stale, not live");

    const refused = store.deliverMessage({ to: "claude@validate-bx", from: "codex@v", body: "hi" });
    report(!!refused.error && refused.suggestions?.includes(me), "negative AC2: unknown recipient refused with near-match suggestion", JSON.stringify(refused.suggestions));
    report(store.inbox("claude@validate-bx", false).length === 0, "negative AC2: refused message was not queued");
    const sent = store.deliverMessage({ to: me, from: "codex@v", body: "hi" });
    report(sent.recipient_presence?.presence === "stale" && sent.delivery_warnings?.some(w => /stale/.test(w)),
      "positive AC2: delivery to a stale agent reports recipient_presence + delivery_warnings");

    store.sendMessage(me, "dispatcher", nextTaskMessage(t.id), t.id, "next-task");
    const assigned = store.inbox(me, true, "next-task");
    report(assigned.length === 1 && assigned[0].kind === "next-task", "positive AC3: inbox kind=next-task returns the structured assignment");
    report(store.inbox(me).every(m => m.kind !== "next-task"), "negative AC3: kind filter left other kinds unread and returned no next-task twice");
    const magic = store.createTask({ title: "magic", ac_ids: ["ac"], type: "feature", estimate: "S" });
    store.sendMessage(me, "dispatcher", nextTaskMessage(magic.id), magic.id);   // kind info
    const swept = store.sweepIdleDispatches();
    report(![...swept.reassigned, ...swept.logged].includes(magic.id), "negative AC3: body text 'your next task:' without kind is not treated as an assignment");

    const reader = store.listAgents().find(a => a.agent_id === me);
    report(!!reader?.last_inbox_at, "positive AC4: inbox read stamped last_inbox_at", reader?.last_inbox_at);
    store.registerAgent({ agent_id: "grok@never-read" });
    const cold = store.deliverMessage({ to: "grok@never-read", from: me, body: "x" });
    report(cold.delivery_warnings?.includes("recipient has never read its inbox"), "negative AC4: a never-read recipient is flagged to the sender");
  });
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  if (priorPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = priorPolicy;
}

// --- deployed cases over MCP --------------------------------------------------
const url = process.env.UNDERWRIGHT_MCP_URL;
if (!url) {
  report(null, "deployed cases", "UNDERWRIGHT_MCP_URL not set");
} else {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const headers = process.env.UNDERWRIGHT_TOKEN ? { Authorization: `Bearer ${process.env.UNDERWRIGHT_TOKEN}` } : {};
  const client = new Client({ name: "validate-gh-113", version: "1.0.0" });
  let connected = false;
  try { await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } })); connected = true; }
  catch (e) { report(false, "deployed: connect to UNDERWRIGHT_MCP_URL", e?.message ?? String(e)); }
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const txt = r.content?.[0]?.text ?? "";
    try { return { isError: !!r.isError, data: JSON.parse(txt) }; } catch { return { isError: !!r.isError, data: txt }; }
  };
  const me = `uw-validate-113@${hostname().toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
  if (connected) try {
    await attempt("deployed", async () => {
      const tools = (await client.listTools()).tools.map(t => t.name);
      const hasTools = tools.includes("register_agent") && tools.includes("list_agents");
      report(hasTools, "positive deployed: register_agent + list_agents tools exist");
      // A pre-gh-113 server would accept the typo send below; stop before
      // writing anything to a store that does not have this change.
      if (!hasTools) { report(false, "deployed: server predates gh-113 — remaining deployed cases not run"); return; }
      await call("register_agent", { agent_id: me, model: "validator" });
      const listed = (await call("list_agents", {})).data;
      const row = Array.isArray(listed) ? listed.find(a => a.agent_id === me) : null;
      report(row?.presence === "live", "positive deployed AC1: registered agent listed live", row?.presence);

      const typo = me.replace("validate", "validat");
      const refused = (await call("send_message", { to: typo, from: me, body: "gh-113 validator" })).data;
      report(!!refused?.error && refused.suggestions?.includes(me), "negative deployed AC2: typo recipient refused with suggestion");

      const sent = (await call("send_message", { to: me, from: me, body: "gh-113 validator self-test", kind: "status" })).data;
      report(sent?.kind === "status" && sent?.recipient_presence?.agent_id === me && Array.isArray(sent?.delivery_warnings),
        "positive deployed AC2/AC3: send returns kind, recipient_presence, delivery_warnings");
      const bogus = await call("send_message", { to: me, from: me, body: "x", kind: "shout" });
      report(bogus.isError || !!bogus.data?.error, "negative deployed AC3: unknown kind rejected");

      const none = (await call("inbox", { agent_id: me, kind: "next-task" })).data;
      report(Array.isArray(none) && none.length === 0, "negative deployed AC3: kind filter excludes the status message");
      const mine = (await call("inbox", { agent_id: me, kind: "status" })).data;
      report(Array.isArray(mine) && mine.some(m => m.kind === "status" && /validator self-test/.test(m.body)), "positive deployed AC3: kind=status returns it");
      const afterList = (await call("list_agents", {})).data;
      const after = Array.isArray(afterList) ? afterList.find(a => a.agent_id === me) : null;
      report(!!after?.last_inbox_at, "positive deployed AC4: last_inbox_at surfaced after inbox read", after?.last_inbox_at);
    });
  } finally {
    await client.close();
  }
}

console.log(failed ? `\n${failed} case(s) FAILED` : "\nall cases passed");
process.exit(failed ? 1 : 0);
