#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const { SqliteStore } = await import(pathToFileURL(join(root, 'dist/store.js')).href);
const { mirrorDecisionToGithub } = await import(pathToFileURL(join(root, 'dist/github.js')).href);

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-decisions-'));
const db = join(dir, 'store.db');
let store = new SqliteStore(db);
let failed = 0;

function pass(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

function mkTask(id, n) {
  return store.createTask({
    id,
    title: id,
    description: '',
    spec_ref: `https://github.com/underwright/underwright/issues/${n}`,
    ac_ids: ['ac1'],
    created_by: 'validator',
  });
}

try {
  mkTask('gh-v1', 1);
  mkTask('gh-v2', 2);
  mkTask('gh-v3', 3);
  mkTask('gh-v4', 4);
  mkTask('gh-v5', 5);
  mkTask('gh-v6', 6);
  mkTask('gh-279', 279);
  mkTask('gh-208', 208);
  store.createTask({ id: 'gh-open-lakehouse-azure-2', title: 'olh bootstrap', description: '', spec_ref: 'https://github.com/alandennis1024/open-lakehouse-azure/issues/2', ac_ids: ['ac1'], created_by: 'validator' });

  // Positive: ask -> pending -> record -> mirror payload.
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

  // Negative: gated transition refused pre-decision.
  const gated = store.setTaskStatus('gh-v1', 'blocked', 'validator');
  pass('gated transition refused pre-decision', !!gated?.error && /decision gate blocks/i.test(gated.error), gated?.error ?? 'no error');

  const recorded = store.recordDecision({ decision_id: asked.id, chosen_option: 'b', decider: 'alan', recorded_by: 'human', actor: 'decision-validator' });
  pass('record_decision resolves', recorded?.status === 'decided' && recorded?.chosen_option === 'b', `status=${recorded?.status}`);
  pass('record_decision returns mirror payload with decision id', recorded?.mirror?.decision_id === asked.id && recorded?.mirror?.chosen_option === 'b');
  pass('audit written (asked+decided)', (() => {
    const audit = store.auditLog(100);
    const acts = audit.filter(e => e.entity_type === 'decision' && e.entity_id === asked.id).map(e => e.action);
    return acts.includes('asked') && acts.includes('decided');
  })());

  // Positive mirror-stub flow: the GitHub adapter posts a signed comment and
  // persists the mirror link on the authoritative decision row.
  const mirrorCalls = [];
  const mirrorResult = await mirrorDecisionToGithub(store, recorded, (cmd, input) => {
    mirrorCalls.push({ cmd, input });
    return 'https://github.com/underwright/underwright/issues/1#issuecomment-validator\n';
  });
  const mirroredRow = store.getDecision(asked.id);
  pass('mirrorDecisionToGithub posts signed mirror comment', mirrorResult?.mirrored === true && mirrorCalls.length === 1 && mirrorCalls[0].input.includes(asked.id) && mirrorCalls[0].input.includes('— decision-validator (job'), `target=${mirrorResult?.target}`);
  pass('mirror signature identifies writer not decider', !mirrorCalls[0].input.includes('— alan (job'), 'signature does not impersonate alan');
  pass('mirror link persisted on decision row', mirroredRow?.github_comment_url === 'https://github.com/underwright/underwright/issues/1#issuecomment-validator' && mirroredRow?.github_target === 'underwright/underwright#1', `url=${mirroredRow?.github_comment_url}`);

  const duplicate = store.recordDecision({ decision_id: asked.id, chosen_option: 'b', decider: 'alan', recorded_by: 'human' });
  pass('duplicate decision refused', !!duplicate?.error && /already decided/i.test(duplicate.error), duplicate?.error ?? 'no error');

  // Negative: explicit provenance is mandatory; agent provenance requires source.
  const provenance = store.askDecision({
    task_id: 'gh-v2',
    question: 'Who decides?',
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    decider: 'alan',
    created_by: 'validator',
  });
  pass('ask_decision stores expected decider', provenance?.expected_decider === 'alan', `expected=${provenance?.expected_decider}`);
  const missingProvenance = store.recordDecision({ decision_id: provenance.id, chosen_option: 'yes', decider: 'alan' });
  pass('missing recorded_by refused', !!missingProvenance?.error && /recorded_by is required/i.test(missingProvenance.error), missingProvenance?.error ?? 'no error');
  const wrongDecider = store.recordDecision({ decision_id: provenance.id, chosen_option: 'yes', decider: 'someone-else', recorded_by: 'human' });
  pass('wrong decider refused', !!wrongDecider?.error && /assigned to decider alan/i.test(wrongDecider.error), wrongDecider?.error ?? 'no error');
  const agentNoSource = store.recordDecision({ decision_id: provenance.id, chosen_option: 'yes', decider: 'alan', recorded_by: 'agent' });
  pass('agent decision without source refused', !!agentNoSource?.error && /source is required/i.test(agentNoSource.error), agentNoSource?.error ?? 'no error');

  // Negative: unknown option refused and record unchanged.
  const asked2 = store.askDecision({ task_id: 'gh-v2', question: 'Pick?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], created_by: 'validator' });
  const bad = store.recordDecision({ decision_id: asked2.id, chosen_option: 'nope', decider: 'alan', recorded_by: 'human' });
  const unchanged = store.getDecision(asked2.id);
  pass('unknown option refused', !!bad?.error && /unknown option/i.test(bad.error), bad?.error ?? 'no error');
  pass('record unchanged after unknown option', unchanged?.status === 'pending' && unchanged?.chosen_option == null);

  // Negative: expired non-default refused.
  const expired = store.askDecision({ task_id: 'gh-v2', question: 'Expired?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], default_option: 'x', expires_at: '2000-01-01T00:00:00.000Z', created_by: 'validator' });
  const badExp = store.recordDecision({ decision_id: expired.id, chosen_option: 'y', decider: 'alan', recorded_by: 'human' });
  const unchangedExp = store.getDecision(expired.id);
  pass('expired non-default refused', !!badExp?.error && /expired/i.test(badExp.error) && /default/i.test(badExp.error), badExp?.error ?? 'no error');
  pass('record unchanged after expired non-default', unchangedExp?.status === 'pending' && unchangedExp?.chosen_option == null);

  // Positive: transition succeeds after decision recorded.
  const gatedAfter = store.setTaskStatus('gh-v1', 'blocked', 'validator');
  pass('transition succeeds after decision recorded', !gatedAfter?.error && gatedAfter?.status === 'blocked', gatedAfter?.error ?? gatedAfter?.status);

  // Positive: expired default is applied by the gate; negative: no-default expiry stays blocked.
  const withDefault = store.askDecision({ task_id: 'gh-v3', question: 'Expired default?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], default_option: 'x', expires_at: '2000-01-01T00:00:00.000Z', gate: 'decision_gate', created_by: 'validator' });
  const defaultTransition = store.setTaskStatus('gh-v3', 'blocked', 'validator');
  const defaultDecision = store.getDecision(withDefault.id);
  pass('expired default auto-applies and unblocks', !defaultTransition?.error && defaultDecision?.status === 'decided' && defaultDecision?.chosen_option === 'x', defaultTransition?.error ?? `chosen=${defaultDecision?.chosen_option}`);
  pass('expired default provenance is agent/system', defaultDecision?.recorded_by === 'agent' && defaultDecision?.decider === 'system:expiry', `decider=${defaultDecision?.decider}`);

  const noDefault = store.askDecision({ task_id: 'gh-v4', question: 'Expired no default?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], expires_at: '2000-01-01T00:00:00.000Z', gate: 'decision_gate', created_by: 'validator' });
  const noDefaultBlocked = store.setTaskStatus('gh-v4', 'blocked', 'validator');
  pass('expired no-default decision blocks gate', !!noDefaultBlocked?.error && /expired without default/i.test(noDefaultBlocked.error), noDefaultBlocked?.error ?? 'no error');
  pass('expired no-default decision is durably expired', store.getDecision(noDefault.id)?.status === 'expired', `status=${store.getDecision(noDefault.id)?.status}`);
  const noDefaultBlockedAgain = store.setTaskStatus('gh-v4', 'blocked', 'validator');
  pass('expired no-default gate remains blocked', !!noDefaultBlockedAgain?.error && /expired without default/i.test(noDefaultBlockedAgain.error), noDefaultBlockedAgain?.error ?? 'no error');

  // Positive: supersession is the revision path out of expired-no-default.
  const revised = store.askDecision({ task_id: 'gh-v4', question: 'Expired no default revised?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], supersedes: noDefault.id, gate: 'decision_gate', created_by: 'validator' });
  const revisedRecorded = store.recordDecision({ decision_id: revised.id, chosen_option: 'x', decider: 'alan', recorded_by: 'human' });
  const revisedTransition = store.setTaskStatus('gh-v4', 'blocked', 'validator');
  pass('superseding decision unblocks expired gate', !revisedRecorded?.error && !revisedTransition?.error && revisedTransition?.status === 'blocked', revisedTransition?.error ?? revisedRecorded?.error ?? 'ok');

  // Supersession cannot escape the gated task or silently drop the gate.
  const scopedOriginal = store.askDecision({ task_id: 'gh-v5', question: 'Scoped gate?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], gate: 'decision_gate', created_by: 'validator' });
  const crossTask = store.askDecision({ task_id: 'gh-v6', question: 'Cross task?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], supersedes: scopedOriginal.id, created_by: 'validator' });
  pass('cross-task supersession refused', !!crossTask?.error && /belongs to task gh-v5/i.test(crossTask.error), crossTask?.error ?? 'no error');
  const wrongGate = store.askDecision({ task_id: 'gh-v5', question: 'Wrong gate?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], supersedes: scopedOriginal.id, gate: 'other_gate', created_by: 'validator' });
  pass('gate-weakening supersession refused', !!wrongGate?.error && /must retain gate decision_gate/i.test(wrongGate.error), wrongGate?.error ?? 'no error');
  const inherited = store.askDecision({ task_id: 'gh-v5', question: 'Inherited gate?', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], supersedes: scopedOriginal.id, created_by: 'validator' });
  pass('superseding decision inherits prior gate', inherited?.gate === 'decision_gate', `gate=${inherited?.gate}`);

  // B5 negatives: supersession cannot strip the named decider or turn a live
  // human gate into an automatic answer.
  const protectedOriginal = store.askDecision({
    task_id: 'gh-v6',
    question: 'Protected live gate?',
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    gate: 'decision_gate',
    decider: 'alan',
    created_by: 'validator',
  });
  const wrongExpected = store.askDecision({ task_id: 'gh-v6', question: 'Wrong expected?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, decider: 'someone-else', created_by: 'validator' });
  pass('supersession refuses changed expected decider', !!wrongExpected?.error && /must retain expected decider alan/i.test(wrongExpected.error), wrongExpected?.error ?? 'no error');
  const defaultSuccessor = store.askDecision({ task_id: 'gh-v6', question: 'Default successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, default_option: 'yes', created_by: 'validator' });
  pass('gated supersession refuses default option', !!defaultSuccessor?.error && /cannot carry a default option/i.test(defaultSuccessor.error), defaultSuccessor?.error ?? 'no error');
  const pastSuccessor = store.askDecision({ task_id: 'gh-v6', question: 'Past successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, expires_at: '2000-01-01T00:00:00.000Z', created_by: 'validator' });
  pass('gated supersession refuses already-expired successor', !!pastSuccessor?.error && /must expire in the future/i.test(pastSuccessor.error), pastSuccessor?.error ?? 'no error');
  const compliantSuccessor = store.askDecision({ task_id: 'gh-v6', question: 'Compliant successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, expires_at: new Date(Date.now() + 60000).toISOString(), created_by: 'validator' });
  pass('superseding decision inherits expected decider', compliantSuccessor?.expected_decider === 'alan', `expected=${compliantSuccessor?.expected_decider}`);
  const successorAgentRecord = store.recordDecision({ decision_id: compliantSuccessor.id, chosen_option: 'yes', decider: 'agent', recorded_by: 'agent', source: 'validator' });
  pass('inherited expected decider remains enforced', !!successorAgentRecord?.error && /assigned to decider alan/i.test(successorAgentRecord.error), successorAgentRecord?.error ?? 'no error');

  // Backfill primitive: positive, idempotent positive, and invalid-input negative.
  const seed = {
    id: 'dec-validator-backfill',
    task_id: 'gh-v1',
    question: 'Historical?',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    chosen_option: 'a',
    decider: 'Alan Dennis',
    decided_at: '2026-12-23T18:18:28.000Z',
    recorded_source: 'chat, 2026-12-23; validation fixture',
    github_target: 'underwright/underwright#1',
    created_by: 'validator',
  };
  const backfilled = store.backfillDecision(seed);
  pass('backfillDecision seeds agent provenance', backfilled?.seeded === seed.id && backfilled?.decision?.recorded_by === 'agent' && backfilled?.decision?.recorded_by_agent === true);
  pass('backfillDecision preserves deterministic timestamp', backfilled?.decision?.decided_at === seed.decided_at, `decided_at=${backfilled?.decision?.decided_at}`);
  const backfillAgain = store.backfillDecision(seed);
  pass('backfillDecision is idempotent by fixed id', backfillAgain?.skipped === true && store.listDecisions('gh-v1').filter(d => d.id === seed.id).length === 1);
  const badBackfill = store.backfillDecision({ ...seed, id: 'dec-validator-backfill-bad', chosen_option: 'missing' });
  pass('backfillDecision rejects unknown chosen option', !!badBackfill?.error && /unknown option/i.test(badBackfill.error), badBackfill?.error ?? 'no error');

  // Migration script end-to-end: fixed ids seed once, then skip; timestamps and
  // GitHub links survive. This catches the original direct-SQL/non-deterministic
  // backfill shape rather than only the store primitive.
  store.close();
  const env = { ...process.env, DATABASE_URL: '', UNDERWRIGHT_STORE: 'sqlite' };
  const firstRun = spawnSync(process.execPath, ['scripts/backfill-decisions-2026-12-23.mjs', db], { cwd: root, env, encoding: 'utf8' });
  pass('backfill migration script exits successfully', firstRun.status === 0, (firstRun.stdout + firstRun.stderr).trim().split('\n').slice(-2).join(' | '));
  const secondRun = spawnSync(process.execPath, ['scripts/backfill-decisions-2026-12-23.mjs', db], { cwd: root, env, encoding: 'utf8' });
  pass('backfill migration script is idempotent', secondRun.status === 0 && (secondRun.stdout.match(/^SKIP /gm) ?? []).length === 4, secondRun.stdout.trim().split('\n').slice(0, 4).join(' | '));

  store = new SqliteStore(db);
  const pro = store.getDecision('dec-backfill-20261223-gh279-pro');
  const merge = store.getDecision('dec-backfill-20261223-merge-order');
  pass('backfilled rows carry fixed historical timestamps', pro?.decided_at === '2026-12-23T18:18:28.000Z' && merge?.decided_at === '2026-12-23T16:30:20.000Z', `pro=${pro?.decided_at} merge=${merge?.decided_at}`);
  pass('backfilled rows carry agent provenance and GitHub targets', pro?.recorded_by === 'agent' && /issuecomment-8003725208/.test(pro?.recorded_source ?? '') && merge?.github_target === 'underwright/underwright#740', `target=${merge?.github_target}`);
} finally {
  try { store.close(); } catch { /* already closed before script check */ }
  rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll cases passed');
