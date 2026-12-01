#!/usr/bin/env node
// gh-250 post-deploy validation: a node session's held (running) job must be
// re-delivered before new queued work is leased, unless the poll names it in
// held_job_ids. Runs against the BUILT store (dist/) on a scratch SQLite db, so
// it validates exactly what ships. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   node scripts/validate/250.mjs            # run positive + negative cases
//   node scripts/validate/250.mjs --selftest # same; alias for CI wiring
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'store.js');

function preflight() {
  if (!existsSync(dist)) return 'dist/store.js missing — run `npm run build` first';
  return null;
}

const hash = s => createHash('sha256').update(s).digest('hex');
const spec = argv => ({ version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv } });

async function main() {
  const why = preflight();
  if (why) { console.log(`INCONCLUSIVE: ${why}`); return 2; }
  let SqliteStore;
  try { ({ SqliteStore } = await import(pathToFileURL(dist).href)); }
  catch (e) { console.log(`INCONCLUSIVE: cannot load store: ${e.message}`); return 2; }
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-250-'));
  const store = new SqliteStore(join(dir, 'store.db'));
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };
  try {
    const secret = randomBytes(32).toString('hex');
    const e = await store.createNodeEnrollment({ version: 1, name: 'validate-250', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] }, 'validate');
    const node = await store.exchangeNodeEnrollment(e.id, secret);
    const { session_id: sid } = await store.startNodeSession(node.token);
    const caps = await store.putNodeCapabilities(node.token, sid, 1, { protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ['run-script'] });
    if (caps?.error) { console.log(`INCONCLUSIVE: capabilities rejected: ${caps.error}`); return 2; }

    const x = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec(['true']) });
    const leasedX = await store.pollNodeJob(node.token, sid, 0);
    if (leasedX.id !== x.id) { console.log(`INCONCLUSIVE: initial lease got ${leasedX.id ?? JSON.stringify(leasedX)}`); return 2; }
    const y = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec(['echo', 'y']) });

    // Positive: /finish failed, slot dropped X from held_job_ids → X re-delivered.
    const again = await store.pollNodeJob(node.token, sid, 0, undefined, []);
    check('positive: held job re-delivered ahead of queued work', again.id === x.id && store.getJob(y.id)?.status === 'queued',
      `got ${again.id}, queued job status ${store.getJob(y.id)?.status}`);
    const done = await store.finishNodeJob(node.token, sid, x.id, again.lease_token, 'done', 'validated');
    check('positive: re-delivered lease can report the outcome', !done.error && store.getJob(x.id)?.status === 'done', JSON.stringify(done));

    // Negative: a slot still holding a job excludes it → new work leased, no livelock.
    const leasedY = await store.pollNodeJob(node.token, sid, 0);
    const z = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec(['echo', 'z']) });
    const other = await store.pollNodeJob(node.token, sid, 0, undefined, [leasedY.id]);
    check('negative: excluded held job is not re-delivered; queued work leased', leasedY.id === y.id && other.id === z.id,
      `held ${leasedY.id} (want ${y.id}), next ${other.id} (want ${z.id})`);
  } catch (e) {
    console.log(`INCONCLUSIVE: ${e?.stack ?? e}`); return 2;
  } finally {
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
  return results.every(Boolean) ? 0 : 1;
}

process.exit(await main());
