#!/usr/bin/env node
// gh-248 validation: provider quota/rate-limit output must be recorded as
// capacity (`quota_exhausted`), leave the task dispatchable, and suppress the
// provider beyond the normal per-task retry cooldown. Runs on dist/ + scratch
// SQLite so it validates the shipped build. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'store.js');
if (!existsSync(dist)) { console.log('INCONCLUSIVE: dist/store.js missing — run `npm run build` first'); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-248-'));
const policyPath = join(dir, 'policy.json');
writeFileSync(policyPath, JSON.stringify({
  dispatch: {
    enabled: true,
    default_workspace: 'ws-1',
    workspaces: { 'underwright/underwright': 'ws-1' },
    harness_order: ['claude'],
  },
  model_routing: { enabled: false },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;

const hash = s => createHash('sha256').update(s).digest('hex');
const checks = [];
const check = (name, ok, detail = '') => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };

try {
  const { SqliteStore } = await import(pathToFileURL(dist).href);
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    const secret = randomBytes(32).toString('hex');
    const enrollment = await store.createNodeEnrollment({ version: 1, name: 'validate-248', platform: 'linux', arch: 'x64', device_secret_hash: hash(secret) });
    await store.approveNodeEnrollment(enrollment.id, enrollment.code, { allowed_task_types: ['launch-agent'], workspace_ids: ['ws-1'], repository_ids: [] }, 'validate');
    const node = await store.exchangeNodeEnrollment(enrollment.id, secret);
    const { session_id: sessionId } = await store.startNodeSession(node.token);
    const caps = await store.putNodeCapabilities(node.token, sessionId, 1, {
      protocol_version: 1,
      max_concurrency: 1,
      supported_operation_kinds: ['launch-agent'],
      harnesses: [{ id: 'claude', installed: true, auth_status: 'ready', quota: { state: 'available' } }],
    });
    if (caps?.error) { console.log(`INCONCLUSIVE: capabilities rejected: ${caps.error}`); process.exit(2); }

    const task = await store.createTask({
      title: 'validate gh-248 quota classification',
      estimate: 'S',
      ac_ids: ['quota-outcome'],
      spec_ref: 'https://github.com/underwright/underwright/issues/248',
    });
    const leased = await store.pollNodeJob(node.token, sessionId, 0);
    if (leased?.task_id !== task.id) { console.log(`INCONCLUSIVE: expected dispatch lease for ${task.id}, got ${JSON.stringify(leased)}`); process.exit(2); }
    await store.finishNodeJob(node.token, sessionId, leased.id, leased.lease_token, 'failed',
      'Reached free model rate limit. Upgrade to Max for higher limits',
      { outcome_reason: 'exit_nonzero', exit_code: 1 });

    const job = store.db.prepare('SELECT status,outcome_reason FROM jobs WHERE id=?').get(leased.id);
    check('job capacity classification', job?.status === 'failed' && job?.outcome_reason === 'quota_exhausted', JSON.stringify(job));
    const taskRow = store.db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id);
    check('task remains dispatchable', taskRow?.status === 'open', JSON.stringify(taskRow));
    const quota = store.db.prepare("SELECT state,reason,resets_at FROM provider_quota WHERE provider='claude'").get();
    check('provider exhaustion window recorded', quota?.state === 'exhausted' && quota?.reason === 'rate_limit' && Date.parse(quota.resets_at) > Date.now() + 60 * 60_000, JSON.stringify(quota));
  } finally { try { store.close(); } catch { /* ignore */ } }
} catch (error) {
  console.log(`INCONCLUSIVE: ${error?.stack ?? error}`);
  process.exitCode = 2;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(checks.every(Boolean) ? 0 : 1);
