// Post-deploy check for gh-380: a run-script whose id the node never advertised
// must be rejected at submit (or left unroutable) — never leased and failed on
// the node. Runs against the built dist/, no network or admin token needed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../dist/store.js';

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-routing-'));
const store = new SqliteStore(join(dir, 'store.db'));
const hash = (s) => createHash('sha256').update(s).digest('hex');
const spec = (script) => ({ version: 1, kind: 'run-script', workspace_id: 'underwright', payload: { workspace_id: 'underwright', script } });

try {
  const secret = randomBytes(32).toString('hex');
  const enrollment = await store.createNodeEnrollment({
    version: 1, name: 'validate-routing', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64', insecure_transport: true,
  });
  const approved = await store.approveNodeEnrollment(enrollment.id, enrollment.code, {
    allowed_task_types: ['run-script'], workspace_ids: ['underwright'], repository_ids: [],
  }, 'validate');
  const issued = await store.exchangeNodeEnrollment(enrollment.id, secret);
  const session = await store.startNodeSession(issued.token);
  const attested = store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1,
    supported_operation_kinds: ['run-script'],
    approved_workspace_ids: ['underwright'],
    approved_script_ids: ['smoke'],
    max_concurrency: 1,
    current_slots: 0,
    harnesses: [],
  });
  assert.equal(attested.error, undefined, `capability attestation failed: ${attested.error}`);

  const denied = await store.submitNodeTask({ target_node_id: approved.node_id, node_spec: spec('deploy'), agent_id: 'validate' });
  assert.equal(denied.status_code, 403, `unadvertised script was not rejected at submit: ${JSON.stringify(denied)}`);
  console.log('PASS unadvertised script rejected at submit (403) on the target node');

  const unroutable = await store.submitNodeTask({ node_spec: spec('deploy'), agent_id: 'validate' });
  assert.match(unroutable.error ?? '', /no capable node/, `unadvertised script was routed: ${JSON.stringify(unroutable)}`);
  console.log('PASS unadvertised script is unroutable (no capable node)');

  const allowed = await store.submitNodeTask({ target_node_id: approved.node_id, node_spec: spec('smoke'), agent_id: 'validate' });
  assert.equal(allowed.status, 'queued', `advertised script was not accepted: ${JSON.stringify(allowed)}`);
  console.log('PASS advertised script still queues');

  const queued = store.nodeQuery("SELECT COUNT(*) AS n FROM jobs WHERE target_node_id=? AND status='queued'", [approved.node_id])[0].n;
  assert.equal(queued, 1, `expected only the accepted job in the queue, found ${queued}`);
  console.log('PASS only the accepted job is queued (0 refused jobs leased)');
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
