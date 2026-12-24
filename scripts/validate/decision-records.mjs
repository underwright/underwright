#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const { SqliteStore } = await import(pathToFileURL(join(root, 'dist/store.js')).href);

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-decisions-'));
const db = join(dir, 'store.db');
const store = new SqliteStore(db);
let failed = 0;

function pass(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

try {
  store.createTask({ id: 'gh-v1', title: 'v1', description: '', spec_ref: 'https://github.com/underwright/underwright/issues/1', ac_ids: ['ac1'], created_by: 'validator' });
  store.createTask({ id: 'gh-v2', title: 'v2', description: '', spec_ref: 'https://github.com/underwright/underwright/issues/2', ac_ids: ['ac1'], created_by: 'validator' });

  // Positive: ask -> pending -> record -> mirror payload
  const asked = store.askDecision({
    task_id: 'gh-v1',
    question: 'Merge order?',
    options: [{ id: 'a', label: 'A first' }, { id: 'b', label: 'B first', recommended: true }],
    recommended: 'b',
    gate: 'decision_gate',
    created_by: 'validator',
  });
  pass('ask_decision creates pending record', asked?.status === 'pending' && asked?.id, `id=${asked?.id}`);

  const pending = store.listPendingDecisions();
  pass('list_pending_decisions returns record', Array.isArray(pending) && pending.some(d => d.id === asked.id), `count=${pending?.length}`);

  // Negative: gated transition refused pre-decision
  const gated = store.setTaskStatus('gh-v1', 'blocked', 'validator');
  pass('gated transition refused pre-decision', !!gated?.error && /decision gate blocks/i.test(gated.error), gated?.error ?? 'no error');

  const recorded = store.recordDecision({ decision_id: asked.id, chosen_option: 'b', decider: 'alan', recorded_by: 'human' });
  pass('record_decision resolves', recorded?.status === 'decided' && recorded?.chosen_option === 'b', `status=${recorded?.status}`);
  pass('record_decision returns mirror payload with decision id', recorded?.mirror?.decision_id === asked.id && recorded?.mirror?.chosen_option === 'b', `mirror=${JSON.stringify(recorded?.mirror)}`);
  pass('audit written (asked+decided)', (() => {
    const audit = store.auditLog(100);
    const acts = audit.filter(e => e.entity_type === 'decision' && e.entity_id === asked.id).map(e => e.action);
    return acts.includes('asked') && acts.includes('decided');
  })());

  // Negative: unknown option refused
  const asked2 = store.askDecision({ task_id: 'gh-v2', question: 'Pick?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], created_by: 'validator' });
  const bad = store.recordDecision({ decision_id: asked2.id, chosen_option: 'nope', decider: 'alan' });
  const unchanged = store.getDecision(asked2.id);
  pass('unknown option refused', !!bad?.error && /unknown option/i.test(bad.error), bad?.error ?? 'no error');
  pass('record unchanged after unknown option', unchanged?.status === 'pending' && unchanged?.chosen_option == null);

  // Negative: expired non-default refused
  const expired = store.askDecision({ task_id: 'gh-v2', question: 'Expired?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], default_option: 'x', expires_at: '2000-01-01T00:00:00.000Z', created_by: 'validator' });
  const badExp = store.recordDecision({ decision_id: expired.id, chosen_option: 'y', decider: 'alan' });
  const unchangedExp = store.getDecision(expired.id);
  pass('expired non-default refused', !!badExp?.error && /expired/i.test(badExp.error) && /default/i.test(badExp.error), badExp?.error ?? 'no error');
  pass('record unchanged after expired non-default', unchangedExp?.status === 'pending' && unchangedExp?.chosen_option == null);

  // Transition succeeds after decision recorded (gate case above) and also after explicit record
  const gatedAfter = store.setTaskStatus('gh-v1', 'blocked', 'validator');
  pass('transition succeeds after decision recorded', !gatedAfter?.error && gatedAfter?.status === 'blocked', gatedAfter?.error ?? gatedAfter?.status);

} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll cases passed');
