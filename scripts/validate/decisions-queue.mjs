#!/usr/bin/env node
// gh-749 validator: drives the decisions queue over real HTTP against two
// in-process boards ("main" and "aura", each its own SQLite store and port).
// PASS/FAIL per case; non-zero exit on any failure.
//   positive: ask_decision → visible in queue → answer via HTTP form POST →
//             record resolves, GitHub mirror fires, gated task unblocks
//   negative: unauthenticated answer refused (401), audited, record unchanged
//   cross-board: aura's /decisions.json is reachable and merges into one list
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const dist = (f) => pathToFileURL(join(root, 'dist', f)).href;
const { SqliteStore } = await import(dist('store.js'));
const { serveHttp } = await import(dist('server.js'));
const { fetchPeerQueue } = await import(dist('decisions-queue.js'));

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-decisions-queue-'));
let failed = 0;
const servers = [];
const stores = [];

function pass(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

function mkTask(store, id) {
  return store.createTask({ id, title: id, description: 'validator', spec_ref: `https://github.com/underwright/underwright/issues/${id.replace(/\D/g, '') || '1'}`, ac_ids: ['ac1'], created_by: 'validator' });
}

async function board(name, token, deps = {}) {
  const store = new SqliteStore(join(dir, `${name}.db`));
  stores.push(store);
  const http = await serveHttp(join(dir, `${name}.db`), '127.0.0.1', 0, token, deps);
  servers.push(http);
  const port = http.address().port;
  return { store, base: `http://127.0.0.1:${port}`, token };
}

const mirrored = [];
const main = await board('main', 'main-token', {
  githubSync: {
    mirrorDecision: async (_s, d) => { mirrored.push(d.id); return { mirrored: true, url: `https://github.com/underwright/underwright/issues/1#decision-${d.id}`, target: 'gh-1' }; },
  },
});
const aura = await board('aura', 'aura-token');

try {
  mkTask(main.store, 'gh-901');
  mkTask(aura.store, 'aura-901');
  const asked = await main.store.askDecision({
    task_id: 'gh-901', question: 'Validator: ship the queue?',
    options: [{ id: 'yes', label: 'Yes, ship', recommended: true }, { id: 'no', label: 'No' }],
    gate: 'decision_gate', created_by: 'validator',
  });
  const askedAura = await aura.store.askDecision({
    task_id: 'aura-901', question: 'Validator: aura-side call?',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], created_by: 'validator',
  });
  const gated = await main.store.setTaskStatus('gh-901', 'blocked', 'validator');
  pass('pending decision_gate blocks the task before answer', /decision gate blocks/i.test(gated?.error ?? ''), gated?.error ?? 'no error');

  // Queue visible over HTTP for an authenticated session
  const queue = await fetch(`${main.base}/decisions`, { headers: { authorization: `Bearer ${main.token}` } });
  const queueHtml = await queue.text();
  pass('queue lists the asked decision (positive: visible)', queue.status === 200 && queueHtml.includes('Validator: ship the queue?'), `status=${queue.status}`);

  // Negative: unauthenticated answer refused, audited, record unchanged
  const anon = await fetch(`${main.base}/decisions/${asked.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'chosen_option=yes', redirect: 'manual',
  });
  const afterAnon = await main.store.getDecision(asked.id);
  pass('negative: unauthenticated answer refused with 401', anon.status === 401, `status=${anon.status}`);
  pass('negative: record unchanged after refused answer', afterAnon?.status === 'pending');
  const audit = await main.store.auditLog(100);
  pass('negative: refused attempt is audited', audit.some(e => e.entity_type === 'decision' && e.entity_id === asked.id && e.action === 'answer_refused'));

  // Positive: answer via HTTP form POST with the operator's session
  const answer = await fetch(`${main.base}/decisions/${asked.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${main.token}` },
    body: 'chosen_option=yes', redirect: 'manual',
  });
  const rec = await main.store.getDecision(asked.id);
  pass('positive: answer via HTTP redirects back to the queue', answer.status === 303, `status=${answer.status}`);
  pass('positive: record resolves through the core tool', rec?.status === 'decided' && rec?.chosen_option === 'yes' && rec?.recorded_by === 'human', `status=${rec?.status}`);
  pass('positive: GitHub mirror fires on answer', mirrored.includes(asked.id), `mirrored=${mirrored.length}`);
  const unblocked = await main.store.setTaskStatus('gh-901', 'blocked', 'validator');
  pass('positive: gated task unblocks after answer', !unblocked?.error, unblocked?.error ?? 'ok');

  // Cross-board: aura's JSON endpoint merges into one list with attribution
  const peer = await fetchPeerQueue({ board: 'aura', url: aura.base, token_env: 'VALIDATOR_AURA_TOKEN' }, { VALIDATOR_AURA_TOKEN: aura.token });
  pass('cross-board: aura decisions reachable over HTTP', !peer.error && peer.pending.some(d => d.id === askedAura.id), peer.error ?? `pending=${peer.pending.length}`);
  const denied = await fetchPeerQueue({ board: 'aura', url: aura.base }, {});
  pass('cross-board: peer without credentials is refused, not merged', !!denied.error || denied.pending.length === 0, denied.error ?? `pending=${denied.pending.length}`);
} catch (e) {
  failed++;
  console.log(`FAIL harness — ${e?.stack ?? e}`);
} finally {
  for (const h of servers) await new Promise(r => h.close(() => r()));
  for (const s of stores) s.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `RESULT: FAIL (${failed} failing)` : 'RESULT: PASS');
process.exit(failed ? 1 : 0);
