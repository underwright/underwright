#!/usr/bin/env node
/**
 * PostgreSQL validator for ADR-0017 decision records.
 *
 * Requirements: run `npm run build` first. Either set
 * UNDERWRIGHT_TEST_DATABASE_URL to a scratch Postgres database, or have the
 * optional `embedded-postgres` package available in node_modules (the script
 * then starts a disposable local cluster). It never uses DATABASE_URL, so a
 * production board cannot be selected accidentally.
 *
 * Positive coverage: records decisions, applies expiry defaults, supersedes an
 * expired no-default gate, and backfills through PgStore. Negative coverage:
 * provenance/decider rejection, duplicate/concurrent decision rejection, and
 * persistent expired-no-default blocking. Prints PASS/FAIL and exits non-zero
 * on any failure.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const { PgStore } = await import(pathToFileURL(join(root, 'dist/pstore.js')).href);

let failed = 0;
function pass(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

async function freePort() {
  const srv = createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  return port;
}

let pg = null;
let pgDir = null;
let url = process.env.UNDERWRIGHT_TEST_DATABASE_URL?.trim() || '';
if (!url) {
  try {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    pgDir = mkdtempSync(join(tmpdir(), 'uw-decisions-pg-'));
    const port = await freePort();
    pg = new EmbeddedPostgres({
      databaseDir: pgDir,
      user: 'postgres',
      password: 'password',
      port,
      persistent: false,
      autoRehydrateSymlinks: true,
      onLog: () => {},
      onError: () => {},
    });
    await pg.initialise();
    await pg.start();
    url = `postgres://postgres:password@127.0.0.1:${port}/postgres`;
    console.log(`embedded postgres started on 127.0.0.1:${port}`);
  } catch (error) {
    console.error(`FAIL postgres fixture unavailable — install embedded-postgres or set UNDERWRIGHT_TEST_DATABASE_URL (${error instanceof Error ? error.message : String(error)})`);
    process.exit(1);
  }
}

let a;
let b;
try {
  a = await PgStore.connect(url);
  b = await PgStore.connect(url);
  const suffix = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const taskId = `pg-dec-${suffix}`;
  const created = await a.createTask({ id: taskId, title: taskId, description: 'scratch pg decision validation', ac_ids: [], created_by: 'pg-validator' });
  pass('PgStore scratch task created', created?.id === taskId && !created?.error, created?.error ?? taskId);

  // Positive + negative provenance / named-decider behavior in Postgres.
  const named = await a.askDecision({
    task_id: taskId,
    question: 'PG named decider?',
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    decider: 'alan',
    created_by: 'pg-validator',
  });
  pass('PgStore stores expected decider', named?.expected_decider === 'alan', `expected=${named?.expected_decider}`);
  const missing = await a.recordDecision({ decision_id: named.id, chosen_option: 'yes', decider: 'alan' });
  pass('PgStore refuses missing recorded_by', !!missing?.error && /recorded_by is required/i.test(missing.error), missing?.error ?? 'no error');
  const wrong = await a.recordDecision({ decision_id: named.id, chosen_option: 'yes', decider: 'wrong actor', recorded_by: 'human' });
  pass('PgStore refuses wrong named decider', !!wrong?.error && /assigned to decider alan/i.test(wrong.error), wrong?.error ?? 'no error');
  const right = await a.recordDecision({ decision_id: named.id, chosen_option: 'yes', decider: 'alan', recorded_by: 'human' });
  pass('PgStore records correct decider', right?.status === 'decided' && right?.chosen_option === 'yes', right?.error ?? `status=${right?.status}`);

  // Race regression: two independent connections choose different options.
  // Exactly one may win; the loser must receive already-decided and no second
  // decision audit row may be written.
  for (let trial = 0; trial < 10; trial++) {
    const race = await a.askDecision({
      task_id: taskId,
      question: `PG race ${trial}?`,
      options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
      created_by: 'pg-validator',
    });
    const [rx, ry] = await Promise.all([
      a.recordDecision({ decision_id: race.id, chosen_option: 'x', decider: 'alan', recorded_by: 'human' }),
      b.recordDecision({ decision_id: race.id, chosen_option: 'y', decider: 'alan', recorded_by: 'human' }),
    ]);
    const rows = [rx, ry];
    const winners = rows.filter(r => !r?.error);
    const losers = rows.filter(r => /already decided/i.test(r?.error ?? ''));
    const final = await a.getDecision(race.id);
    const audit = await a.auditLog(500);
    const decidedEvents = audit.filter(e => e.entity_type === 'decision' && e.entity_id === race.id && e.action === 'decided');
    pass(`PgStore concurrent record race ${trial} has exactly one winner`, winners.length === 1 && losers.length === 1 && decidedEvents.length === 1 && final?.chosen_option === winners[0]?.chosen_option, `winners=${winners.length} losers=${losers.length} events=${decidedEvents.length} final=${final?.chosen_option}`);
    if (winners.length !== 1 || losers.length !== 1 || decidedEvents.length !== 1) break;
  }

  // Expiry gates in Postgres: default resolves, no-default remains blocked, and
  // supersession is the explicit revision path.
  const gateTask = `pg-dec-gate-${suffix}`;
  await a.createTask({ id: gateTask, title: gateTask, description: 'scratch pg gate validation', ac_ids: [], created_by: 'pg-validator' });
  const withDefault = await a.askDecision({
    task_id: gateTask,
    question: 'PG expired default?',
    options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    default_option: 'x',
    expires_at: '2000-01-01T00:00:00.000Z',
    gate: 'decision_gate',
    created_by: 'pg-validator',
  });
  const transitioned = await a.setTaskStatus(gateTask, 'blocked', 'pg-validator');
  const defaultRow = await a.getDecision(withDefault.id);
  pass('PgStore expired default auto-applies and unblocks', !transitioned?.error && defaultRow?.status === 'decided' && defaultRow?.chosen_option === 'x', transitioned?.error ?? `chosen=${defaultRow?.chosen_option}`);

  const noDefaultTask = `pg-dec-no-default-${suffix}`;
  await a.createTask({ id: noDefaultTask, title: noDefaultTask, description: 'scratch pg gate validation', ac_ids: [], created_by: 'pg-validator' });
  const noDefault = await a.askDecision({
    task_id: noDefaultTask,
    question: 'PG expired no default?',
    options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    expires_at: '2000-01-01T00:00:00.000Z',
    gate: 'decision_gate',
    created_by: 'pg-validator',
  });
  const first = await a.setTaskStatus(noDefaultTask, 'blocked', 'pg-validator');
  const second = await a.setTaskStatus(noDefaultTask, 'blocked', 'pg-validator');
  pass('PgStore expired no-default blocks first and second attempts', /expired without default/i.test(first?.error ?? '') && /expired without default/i.test(second?.error ?? ''), `first=${first?.error ?? first?.status} second=${second?.error ?? second?.status}`);
  const crossTask = await a.askDecision({
    task_id: taskId,
    question: 'PG cross-task replacement?',
    options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    supersedes: noDefault.id,
    created_by: 'pg-validator',
  });
  pass('PgStore refuses cross-task supersession', !!crossTask?.error && new RegExp(`belongs to task ${noDefaultTask}`, 'i').test(crossTask.error), crossTask?.error ?? 'no error');
  const wrongGate = await a.askDecision({
    task_id: noDefaultTask,
    question: 'PG gate-weakening replacement?',
    options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    supersedes: noDefault.id,
    gate: 'other_gate',
    created_by: 'pg-validator',
  });
  pass('PgStore refuses gate-weakening supersession', !!wrongGate?.error && /must retain gate decision_gate/i.test(wrongGate.error), wrongGate?.error ?? 'no error');
  const inherited = await a.askDecision({
    task_id: noDefaultTask,
    question: 'PG inherited gate replacement?',
    options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    supersedes: noDefault.id,
    created_by: 'pg-validator',
  });
  pass('PgStore superseding decision inherits prior gate', inherited?.gate === 'decision_gate', `gate=${inherited?.gate}`);

  const protectedTask = `pg-dec-protected-${suffix}`;
  await a.createTask({ id: protectedTask, title: protectedTask, description: 'scratch pg protected supersession validation', ac_ids: [], created_by: 'pg-validator' });
  const protectedOriginal = await a.askDecision({
    task_id: protectedTask,
    question: 'PG protected live gate?',
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    gate: 'decision_gate',
    decider: 'alan',
    created_by: 'pg-validator',
  });
  const wrongExpected = await a.askDecision({ task_id: protectedTask, question: 'PG wrong expected?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, decider: 'someone-else', created_by: 'pg-validator' });
  pass('PgStore supersession refuses changed expected decider', !!wrongExpected?.error && /must retain expected decider alan/i.test(wrongExpected.error), wrongExpected?.error ?? 'no error');
  const defaultSuccessor = await a.askDecision({ task_id: protectedTask, question: 'PG default successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, default_option: 'yes', created_by: 'pg-validator' });
  pass('PgStore gated supersession refuses default option', !!defaultSuccessor?.error && /cannot carry a default option/i.test(defaultSuccessor.error), defaultSuccessor?.error ?? 'no error');
  const pastSuccessor = await a.askDecision({ task_id: protectedTask, question: 'PG past successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, expires_at: '2000-01-01T00:00:00.000Z', created_by: 'pg-validator' });
  pass('PgStore gated supersession refuses already-expired successor', !!pastSuccessor?.error && /must expire in the future/i.test(pastSuccessor.error), pastSuccessor?.error ?? 'no error');
  const compliantSuccessor = await a.askDecision({ task_id: protectedTask, question: 'PG compliant successor?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], supersedes: protectedOriginal.id, expires_at: new Date(Date.now() + 60000).toISOString(), created_by: 'pg-validator' });
  pass('PgStore superseding decision inherits expected decider', compliantSuccessor?.expected_decider === 'alan', `expected=${compliantSuccessor?.expected_decider}`);
  const successorAgentRecord = await a.recordDecision({ decision_id: compliantSuccessor.id, chosen_option: 'yes', decider: 'agent', recorded_by: 'agent', source: 'pg-validator' });
  pass('PgStore inherited expected decider remains enforced', !!successorAgentRecord?.error && /assigned to decider alan/i.test(successorAgentRecord.error), successorAgentRecord?.error ?? 'no error');

  for (let trial = 0; trial < 5; trial++) {
    const expiryRaceTask = `pg-dec-expiry-race-${suffix}-${trial}`;
    await a.createTask({ id: expiryRaceTask, title: expiryRaceTask, description: 'scratch pg expiry race validation', ac_ids: [], created_by: 'pg-validator' });
    const expiryRace = await a.askDecision({
      task_id: expiryRaceTask,
      question: `PG expiry race ${trial}?`,
      options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
      default_option: 'x',
      expires_at: '2000-01-01T00:00:00.000Z',
      gate: 'decision_gate',
      created_by: 'pg-validator',
    });
    await Promise.all([
      a.setTaskStatus(expiryRaceTask, 'blocked', 'pg-validator'),
      b.recordDecision({ decision_id: expiryRace.id, chosen_option: 'x', decider: 'alan', recorded_by: 'human' }),
    ]);
    const finalExpiry = await a.getDecision(expiryRace.id);
    const expiryAudit = await a.auditLog(1000);
    const autoAppliedEvents = expiryAudit.filter(e => e.entity_type === 'decision' && e.entity_id === expiryRace.id && e.action === 'expired_default_applied');
    pass(`PgStore expiry/record race ${trial} has at most one auto-apply audit`, finalExpiry?.status === 'decided' && autoAppliedEvents.length <= 1, `events=${autoAppliedEvents.length} chosen=${finalExpiry?.chosen_option}`);
  }

  const revised = inherited;
  const revisedRecord = await a.recordDecision({ decision_id: revised.id, chosen_option: 'x', decider: 'alan', recorded_by: 'human' });
  const revisedTransition = await a.setTaskStatus(noDefaultTask, 'blocked', 'pg-validator');
  pass('PgStore supersession releases expired gate', !revisedRecord?.error && !revisedTransition?.error && revisedTransition?.status === 'blocked', revisedTransition?.error ?? revisedRecord?.error ?? 'ok');

  const backfill = await a.backfillDecision({
    id: `dec-pg-validator-${suffix}`,
    task_id: taskId,
    question: 'PG historical?',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    chosen_option: 'a',
    decider: 'Alan Dennis',
    decided_at: '2026-12-23T18:18:28.000Z',
    recorded_source: 'chat, 2026-12-23; pg validator',
    github_target: 'underwright/underwright#748',
    created_by: 'pg-validator',
  });
  const backfillAgain = await a.backfillDecision({
    id: `dec-pg-validator-${suffix}`,
    task_id: taskId,
    question: 'PG historical?',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    chosen_option: 'a',
    decider: 'Alan Dennis',
    decided_at: '2026-12-23T18:18:28.000Z',
    recorded_source: 'chat, 2026-12-23; pg validator',
    github_target: 'underwright/underwright#748',
    created_by: 'pg-validator',
  });
  pass('PgStore backfill is deterministic and idempotent', backfill?.decision?.decided_at && backfillAgain?.skipped === true, `decided_at=${backfill?.decision?.decided_at}`);

  // Migration script end-to-end through the normal openStore Postgres path.
  // The fixed historical task ids are seeded first; reruns may already have
  // them on a reusable scratch database, so the first run is judged by exit
  // success and the second by all four fixed ids skipping idempotently.
  for (const fixture of [
    ['gh-279', 'https://github.com/underwright/underwright/issues/279'],
    ['gh-208', 'https://github.com/underwright/underwright/issues/208'],
    ['gh-open-lakehouse-azure-2', 'https://github.com/alandennis1024/open-lakehouse-azure/issues/2'],
  ]) {
    if (!await a.getTask(fixture[0])) {
      await a.createTask({ id: fixture[0], title: fixture[0], description: 'pg backfill fixture', spec_ref: fixture[1], ac_ids: [], created_by: 'pg-validator' });
    }
  }
  const scriptEnv = { ...process.env, DATABASE_URL: url, UNDERWRIGHT_STORE: 'postgres' };
  const firstScript = spawnSync(process.execPath, ['scripts/backfill-decisions-2026-12-23.mjs'], { cwd: root, env: scriptEnv, encoding: 'utf8' });
  pass('backfill migration script exits successfully through Postgres openStore', firstScript.status === 0, (firstScript.stdout + firstScript.stderr).trim().split('\n').slice(-2).join(' | '));
  const secondScript = spawnSync(process.execPath, ['scripts/backfill-decisions-2026-12-23.mjs'], { cwd: root, env: scriptEnv, encoding: 'utf8' });
  pass('backfill migration script is idempotent through Postgres openStore', secondScript.status === 0 && (secondScript.stdout.match(/^SKIP /gm) ?? []).length === 4, secondScript.stdout.trim().split('\n').slice(0, 4).join(' | '));
  const pgPro = await a.getDecision('dec-backfill-20261223-gh279-pro');
  const pgMerge = await a.getDecision('dec-backfill-20261223-merge-order');
  const pgOlh = await a.getDecision('dec-backfill-20261223-olh-fleet-grant');
  pass('Postgres backfilled rows preserve timestamps, provenance, and OLH linkage', pgPro?.decided_at === '2026-12-23T18:18:28.000Z' && pgPro?.recorded_by === 'agent' && pgMerge?.github_target === 'underwright/underwright#740' && pgOlh?.task_id === 'gh-open-lakehouse-azure-2', `olh=${pgOlh?.task_id}`);
} catch (error) {
  pass('postgres validator completed without exception', false, error instanceof Error ? error.message : String(error));
} finally {
  try { if (a) await a.close(); } catch {}
  try { if (b) await b.close(); } catch {}
  try { if (pg) await pg.stop(); } catch {}
  if (pgDir) rmSync(pgDir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll PostgreSQL decision cases passed');
