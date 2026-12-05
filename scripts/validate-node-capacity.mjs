// Post-deploy validation for gh-251: a node's concurrent polls must never
// lease more than its attested max_concurrency.
//
// Positive: MAX+1 concurrent polls against MAX queued jobs lease exactly MAX
// distinct jobs. Negative: once at capacity, a poll that already holds every
// leased job (held_job_ids) gets 204 and no further lease.
//
// Usage:
//   UW_BASE_URL=http://host:8741 UNDERWRIGHT_TOKEN=... node scripts/validate-node-capacity.mjs [--max 2]
//
// UW_BASE_URL is the server's HTTP base (node protocol + /mcp share it).
// UNDERWRIGHT_TOKEN is the admin bearer for /mcp. The script enrolls a
// throwaway node, validates, then finishes its jobs and revokes the node.
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const args = process.argv.slice(2);
const maxIdx = args.indexOf("--max");
const MAX = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 2;
const BASE = (process.env.UW_BASE_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.UNDERWRIGHT_TOKEN ?? "";
if (!BASE || !TOKEN || !Number.isInteger(MAX) || MAX < 1 || MAX > 8) {
  console.error("usage: UW_BASE_URL=http://host:8741 UNDERWRIGHT_TOKEN=... node scripts/validate-node-capacity.mjs [--max 1..8]");
  process.exit(2);
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
};

async function nodeHttp(method, path, body, bearer) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  if (res.status === 204) return { empty: true, status_code: 204 };
  const json = await res.json().catch(() => ({}));
  return { ...json, status_code: res.status };
}

const mcp = new Client({ name: "validate-node-capacity", version: "0.0.1" }, { capabilities: {} });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
}));
const admin = async (tool, toolArgs) => {
  const r = await mcp.callTool({ name: tool, arguments: toolArgs });
  const text = (r.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
  return text ? JSON.parse(text) : {};
};

let nodeId;
try {
  // Enroll + approve a throwaway node attesting max_concurrency=MAX.
  const secret = randomBytes(32).toString("hex");
  const enrollment = await nodeHttp("POST", "/nodes/v1/enrollments", {
    version: 1, name: `validate-capacity-${Date.now()}`, platform: process.platform, arch: process.arch,
    device_secret_hash: sha256(secret),
  });
  if (!enrollment.id) throw new Error(`enrollment failed: ${JSON.stringify(enrollment)}`);
  const approved = await admin("approve_node_enrollment", {
    enrollment_id: enrollment.id, code: enrollment.code,
    policy: { allowed_task_types: ["run-script"], workspace_ids: [] },
  });
  nodeId = approved.node_id;
  if (!nodeId) throw new Error(`approval failed: ${JSON.stringify(approved)}`);
  const exchanged = await nodeHttp("POST", `/nodes/v1/enrollments/${enrollment.id}/exchange`, { device_secret: secret });
  const nodeToken = exchanged.token;
  if (!nodeToken) throw new Error(`exchange failed: ${JSON.stringify(exchanged)}`);
  const session = await nodeHttp("POST", "/nodes/v1/session", { version: 1 }, nodeToken);
  const caps = await nodeHttp("PUT", "/nodes/v1/capabilities", {
    session_id: session.session_id, version: 1,
    inventory: { supported_operation_kinds: ["run-script"], max_concurrency: MAX },
  }, nodeToken);
  if (caps.error) throw new Error(`capabilities failed: ${JSON.stringify(caps)}`);

  // Queue MAX+1 jobs so capacity, not supply, is the limit.
  for (let i = 0; i < MAX + 1; i++) {
    const job = await admin("submit_node_task", {
      target_node_id: nodeId, node_spec: { version: 1, kind: "run-script", payload: { argv: ["true"] } },
    });
    if (job.error) throw new Error(`submit failed: ${JSON.stringify(job)}`);
  }

  // Positive: MAX+1 concurrent polls lease exactly MAX distinct jobs.
  const polls = await Promise.all(Array.from({ length: MAX + 1 }, () =>
    nodeHttp("POST", "/nodes/v1/poll", { session_id: session.session_id, wait_seconds: 0 }, nodeToken)));
  const leased = new Map();
  for (const p of polls) if (p.id) leased.set(p.id, p.lease_token);
  check(leased.size === MAX, `positive: ${MAX + 1} concurrent polls leased ${leased.size} distinct jobs (max_concurrency=${MAX})`);

  // Negative: at capacity, a poll holding every leased job gets 204.
  const over = await nodeHttp("POST", "/nodes/v1/poll", {
    session_id: session.session_id, wait_seconds: 0, held_job_ids: [...leased.keys()],
  }, nodeToken);
  check(over.status_code === 204 && over.empty === true, `negative: max+1th poll at capacity returned ${over.status_code} (want 204)`);

  for (const [id, lease_token] of leased) {
    await nodeHttp("POST", `/nodes/v1/jobs/${id}/finish`, { session_id: session.session_id, lease_token, status: "done", result: "validate-node-capacity" }, nodeToken);
  }
} finally {
  if (nodeId) await admin("revoke_node", { node_id: nodeId }).catch(() => {});
  await mcp.close();
}

console.log(failures ? `FAIL: ${failures} check(s) failed` : "PASS: node capacity is enforced under concurrent polls");
process.exit(failures ? 1 : 0);
