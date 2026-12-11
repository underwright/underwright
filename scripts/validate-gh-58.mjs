#!/usr/bin/env node
// gh-58 post-deploy validator: enforced issue lifecycle against a LIVE server.
//
//   UNDERWRIGHT_MCP_URL=http://host:8741/mcp UNDERWRIGHT_TOKEN=... node scripts/validate-gh-58.mjs
//
// Requires: Node 18+, `npm ci` (MCP SDK), an admin bearer token when the server
// has one. Side effects: creates three scratch tasks titled "gh-58 validator *"
// (cluster gh-58-validator) and completes the live one; the related/peer tasks
// stay open as a record of the run. No teardown is possible — tasks are
// append-only by design. Exits non-zero on any FAIL.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.env.UNDERWRIGHT_MCP_URL ?? 'http://127.0.0.1:8741/mcp';
const token = process.env.UNDERWRIGHT_TOKEN;
const health = process.env.UNDERWRIGHT_HEALTH_URL ?? new URL('/health', url).toString();
const agent = `gh58-validator-${process.pid}`;
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const client = new Client({ name: 'gh-58-validator', version: '1' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url),
    token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}));
} catch (e) {
  check(`connect ${url}`, false, e?.message ?? String(e));
  process.exit(1);
}
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '{}';
  try { return JSON.parse(text); } catch { return { error: text }; }
};

try {
  const tools = (await client.listTools()).tools.map(t => t.name);
  check('tools: file_related_issue + relate_tasks advertised', tools.includes('file_related_issue') && tools.includes('relate_tasks'));

  // frozen-acs (negative): create_task without ac_ids is refused.
  const noAc = await call('create_task', { title: 'gh-58 validator no-ac', cluster: 'gh-58-validator' });
  check('frozen-acs: create_task without ac_ids refused', /at least one ac_id/.test(noAc.error ?? ''), noAc.error ?? `created ${noAc.id}`);

  const live = await call('create_task', { title: 'gh-58 validator live', cluster: 'gh-58-validator', created_by: agent,
    ac_ids: ['health', 'down'],
    acceptance: {
      health: { live: true, validators: [{ type: 'http', url: health, body_contains: '"ok":true' }] },
      down: { validators: [{ type: 'http', url: new URL('/gh-58-does-not-exist', url).toString(), expect_status: 200 }] },
    } });
  check('frozen-acs: create_task with ac_ids + acceptance accepted', !!live.id && live.acceptance?.health?.live === true, live.error);
  if (!live.id) throw new Error('cannot continue without a task');

  // related-flow (positive)
  const rel = await call('file_related_issue', { task_id: live.id, agent_id: agent, title: 'gh-58 validator related', ac_ids: ['r'], note: 'validator run' });
  check('related-flow: file_related_issue links the new item', rel.task?.related?.includes(live.id), rel.error);
  const board = await call('board', {});
  check('related-flow: board lists related items', board.tasks?.find(t => t.id === live.id)?.related?.includes(rel.task?.id));

  // frozen-acs (negative): ac change on a claimed task refused + audited.
  await call('claim_task', { task_id: live.id, agent_id: agent });
  const frozen = await call('update_task', { task_id: live.id, actor: agent, ac_ids: ['health'] });
  check('frozen-acs: ac_ids change on claimed task refused', /frozen/.test(frozen.error ?? ''), frozen.error ?? 'update succeeded');
  const audit = await call('audit_log', { limit: 200 });
  check('frozen-acs: refusal audited', audit.some?.(e => e.entity_id === live.id && e.action === 'ac_change_refused'));

  // acceptance-runner (negative): forged acceptance evidence is not accepted as live-fire proof.
  await call('report_evidence', { task_id: live.id, agent_id: agent, kind: 'test_run', exit_code: 0, output: 'validator', ac_ids: ['health', 'down'] });
  const early = await call('complete_task', { task_id: live.id, agent_id: agent });
  check('gate: complete_task refused before live-fire run', /live acceptance gate/.test(early.error ?? ''), early.error ?? 'completed');

  // acceptance-runner: pass for a live endpoint, fail for a dead one.
  const fired = await call('report_evidence', { task_id: live.id, agent_id: agent, kind: 'acceptance' });
  check('acceptance-runner: live /health passes', fired.passed?.includes('health'), fired.summary ?? fired.error);
  check('acceptance-runner: missing endpoint fails', fired.failed?.includes('down'), fired.summary ?? fired.error);

  // gate (positive): health is live+passing; "down" is not live so it does not gate.
  const done = await call('complete_task', { task_id: live.id, agent_id: agent });
  check('gate: complete_task succeeds after passing live-fire run', done.completed === live.id, done.error);
} catch (e) {
  check('validator ran to completion', false, e?.message ?? String(e));
} finally {
  await client.close();
}
console.log(failures ? `gh-58 validator: ${failures} FAIL` : 'gh-58 validator: all PASS');
process.exit(failures ? 1 : 0);
