import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const agent = 'contract-A';
const other = 'contract-B';

async function matrix(token) {
  const dir = await mkdtemp(join(tmpdir(), 'uw-http-contract-'));
  const clients = [];
  let child;
  let exited;
  let logs = '';
  try {
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nif echo " $* " | grep -q -- " --json "; then echo "[]"; fi\n');
    chmodSync(join(dir, 'gh'), 0o755);
    writeFileSync(join(dir, 'no-policy.json'), '{"dod":{}}\n');
    // Reserve a scratch port, then release it immediately before booting the
    // CLI. The gap between close() and the child binding races other work on
    // the runner — retry a few times when the child dies on EADDRINUSE.
    let base;
    for (let attempt = 1; ; attempt++) {
      const reservation = createServer();
      reservation.listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const port = reservation.address().port;
      await new Promise((resolve, reject) => reservation.close(e => e ? reject(e) : resolve()));
      base = `http://127.0.0.1:${port}`;
      logs = '';
      child = spawn(process.execPath, ['dist/cli.js', 'serve', '--http', `127.0.0.1:${port}`], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: '', UNDERWRIGHT_DB: join(dir, 'scratch.db'),
          UNDERWRIGHT_POLICY: join(dir, 'no-policy.json'), UNDERWRIGHT_TOKEN: token ?? '',
          PATH: `${dir}:${process.env.PATH}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      exited = new Promise(resolve => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
        child.once('error', error => resolve({ error }));
      });
      child.stdout.on('data', chunk => { logs += chunk; });
      child.stderr.on('data', chunk => { logs += chunk; });
      const deadline = Date.now() + 120_000;
      while (!logs.includes('MCP over HTTP at')) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        assert(Date.now() < deadline, `server startup timed out: ${logs}`);
        await delay(50);
      }
      // 'exit' fires before stdio flushes — wait for 'close' so a startup
      // failure's stderr (e.g. EADDRINUSE) is actually in `logs` before judging.
      await Promise.race([once(child, 'close').catch(() => {}), delay(1500)]);
      if (logs.includes('MCP over HTTP at')) break;
      if (/EADDRINUSE/.test(logs) && attempt < 5) continue;
      assert.equal(child.exitCode, null, `server exited: ${logs}`);
      assert.equal(child.signalCode, null, `server killed: ${logs}`);
    }
    const request = (path, options = {}) => fetch(`${base}${path}`, {
      ...options, signal: AbortSignal.timeout(10_000),
    });
    const health = await request('/health');
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.version, 'string');
    assert(Number.isFinite(Date.parse(healthJson.build_time)));
    assert.equal((await request('/missing')).status, 404);

    // Dashboard: interactive, server-rendered, auto-refreshing, token-consistent.
    const dashPath = token ? `/board?token=${encodeURIComponent(token)}` : '/board';
    const dash = await request(dashPath);
    assert.equal(dash.status, 200);
    assert.match(dash.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(dash.headers.get('x-underwright-dashboard'), 'interactive');
    const dashHtml = await dash.text();
    assert.match(dashHtml, /<meta http-equiv="refresh"/);
    assert.match(dashHtml, /Underwright board/);
    if (token) {
      assert.equal((await request('/board')).status, 401);
      assert.equal((await request('/')).status, 401);
      const headerDash = await request('/board', { headers: { authorization: `Bearer ${token}` } });
      assert.equal(headerDash.status, 200);
      await headerDash.text();
    } else {
      assert.equal((await request('/')).status, 200);
    }
    const authedPost = { method: 'POST', ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) };
    // Dashboard pages accept POSTs for form actions; an unrecognized action is a 404, not a method error.
    assert.equal((await request('/board', authedPost)).status, 404);
    assert.equal((await request('/', authedPost)).status, 404);
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}) };
    if (token) {
      for (const authorization of [undefined, 'Bearer wrong-token']) {
        const denied = await request('/mcp', { method: 'POST',
          headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: '{}' });
        assert.equal(denied.status, 401);
        assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
        assert.deepEqual(await denied.json(), { error: 'unauthorized' });
      }
    }
    assert.equal((await request('/mcp', { method: 'POST', headers, body: '{invalid' })).status, 400);
    assert.equal((await request('/mcp', { method: 'PUT', headers })).status, 405);

    async function connect(name) {
      const client = new Client({ name, version: '1.0.0' });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers },
      });
      await client.connect(transport);
      assert.equal(transport.sessionId, undefined, 'HTTP must remain stateless');
      assert.equal(client.getServerVersion().name, 'underwright');
      return client;
    }
    const first = await connect(agent);
    const second = await connect(other);
    const listed = await first.listTools();
    assert(listed.tools.length > 0);
    const exercised = new Set();
    async function call(name, args = {}, client = first) {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, `${name}: ${JSON.stringify(result)}`);
      assert.equal(result.content[0].type, 'text');
      exercised.add(name);
      return JSON.parse(result.content[0].text);
    }
    const ghSync = await call('github_sync', { repo: 'acme/widgets' });
    const ghPrSync = await call('github_sync_prs', { repo: 'acme/widgets' });
    if (token) {
      assert.equal(ghSync.imported, 0);
      assert.equal(ghPrSync.imported, 0);
    } else {
      assert.match(ghSync.error, /UNDERWRIGHT_TOKEN/);
      assert.match(ghPrSync.error, /UNDERWRIGHT_TOKEN/);
    }
    // Node admin tools fail closed without configured administrator authentication.
    const nodePost = (path, body, bearer) => request(path, { method: 'POST', headers: {
      'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
    if (!token) {
      assert.equal((await nodePost('/nodes/v1/enrollments', {})).status, 503);
      for (const [name, args] of [
        ['list_nodes', {}], ['list_node_enrollments', {}],
        ['mint_node_enroll_token', { label: 'x' }], ['list_node_enroll_tokens', {}],
        ['revoke_node_enroll_token', { token_id: 'fake' }],
        ['approve_node_enrollment', { enrollment_id: 'fake', code: 'fake', policy: { allowed_task_types: [], workspace_ids: [] } }],
        ['reject_node_enrollment', { enrollment_id: 'fake' }], ['revoke_node', { node_id: 'fake' }],
        ['set_node_policy', { node_id: 'fake', policy: { allowed_task_types: [], workspace_ids: [] } }],
        ['set_pinned_build', { version: '9.9.9-contract' }], ['get_pinned_build', {}],
        ['fleet_status', {}], ['pause_node', { node: 'fake', reason: 'x' }], ['drain_node', { node: 'fake', reason: 'x' }], ['resume_node', { node: 'fake' }],
        ['submit_node_task', { target_node_id: 'fake', node_spec: { version: 1, kind: 'run-script', payload: {} } }],
      ]) assert.match((await call(name, args)).error, /Configure UNDERWRIGHT_TOKEN/);
    } else {
      const proof = randomBytes(32).toString('hex');
      const enrollment = async () => (await nodePost('/nodes/v1/enrollments', { version: 1, name: 'contract-device', platform: 'test', arch: 'test',
        device_secret_hash: createHash('sha256').update(proof).digest('hex') })).json();
      const e = await enrollment();
      assert((await call('list_node_enrollments')).some(row => row.id === e.id));
      const approved = await call('approve_node_enrollment', { enrollment_id: e.id, code: e.code, policy: { allowed_task_types: [], workspace_ids: [] } });
      const issued = await (await nodePost(`/nodes/v1/enrollments/${e.id}/exchange`, { device_secret: proof })).json();
      assert.equal(issued.node_id, approved.node_id);
      assert((await call('list_nodes')).some(row => row.id === issued.node_id));
      assert.equal((await nodePost('/nodes/v1/session', { version: 1 }, issued.token)).status, 200);
      assert.equal((await nodePost(`/nodes/v1/enrollments/${e.id}/exchange`, { device_secret: proof })).status, 409);
      for (const path of ['/mcp', '/board', `/board?token=${issued.token}`]) {
        assert.equal((await request(path, { headers: { authorization: `Bearer ${issued.token}` } })).status, 401);
      }
      const queueProof = randomBytes(32).toString('hex');
      const queueEnroll = await (await nodePost('/nodes/v1/enrollments', { version: 1, name: 'queue-device', platform: 'test', arch: 'test',
        device_secret_hash: createHash('sha256').update(queueProof).digest('hex') })).json();
      const queueApproved = await call('approve_node_enrollment', { enrollment_id: queueEnroll.id, code: queueEnroll.code,
        policy: { allowed_task_types: ['run-script'], workspace_ids: ['ws'] } });
      const queueIssued = await (await nodePost(`/nodes/v1/enrollments/${queueEnroll.id}/exchange`, { device_secret: queueProof })).json();
      const updatedPolicy = await call('set_node_policy', { node_id: queueApproved.node_id,
        policy: { allowed_task_types: ['run-script'], workspace_ids: ['ws'], allow_remote_config: true } });
      assert.equal(updatedPolicy.policy.allow_remote_config, true);
      const pin = await call('set_pinned_build', { version: '9.9.9-contract', artifact_sha256: createHash('sha256').update('x').digest('hex') });
      assert.equal(pin.version, '9.9.9-contract');
      const pinned = await call('get_pinned_build');
      assert.equal(pinned.pin.version, '9.9.9-contract');
      assert(pinned.nodes.some(row => row.node_id === queueApproved.node_id));
      assert.equal((await call('pause_node', { node: 'queue-device', reason: 'contract' })).operational_state, 'paused');
      assert.equal((await call('drain_node', { node: queueApproved.node_id, reason: 'contract' })).from, 'paused');
      assert.equal((await call('fleet_status')).nodes.find(n => n.id === queueApproved.node_id).operational_state, 'draining');
      assert.equal((await call('resume_node', { node: queueApproved.node_id })).operational_state, 'running');
      const queueSession = await (await nodePost('/nodes/v1/session', { version: 1 }, queueIssued.token)).json();
      const nodeTask = await call('submit_node_task', { target_node_id: queueApproved.node_id,
        node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws', payload: { argv: ['true'] } } });
      const legacyJob = await call('submit_job', { agent_id: agent, type: 'test', command: 'echo legacy' });
      const next = await call('next_job', { agent_id: 'runner-A', host: 'host-A' });
      assert.equal(next.id, legacyJob.id);
      assert.notEqual(next.id, nodeTask.id);
      assert.equal((await call('finish_job', { job_id: next.id, agent_id: 'runner-A', lease_token: next.lease_token, status: 'done', result: 'legacy-ok' })).status, 'done');
      const polled = await (await nodePost('/nodes/v1/poll', { session_id: queueSession.session_id, wait_seconds: 0 }, queueIssued.token)).json();
      assert.equal(polled.id, nodeTask.id);
      const finished = await nodePost(`/nodes/v1/jobs/${nodeTask.id}/finish`, {
        session_id: queueSession.session_id, lease_token: polled.lease_token, status: 'done', result: 'ok',
      }, queueIssued.token);
      assert.equal(finished.status, 200);
      assert.equal((await nodePost('/nodes/v1/poll', { session_id: queueSession.session_id, wait_seconds: 0 }, queueIssued.token)).status, 204);
      assert.equal((await nodePost('/nodes/v1/heartbeat', { session_id: queueSession.session_id, phase: 'idle' }, queueIssued.token)).status, 200);
      const caps = await fetch(`${base}/nodes/v1/capabilities`, { method: 'PUT', headers: {
        'content-type': 'application/json', authorization: `Bearer ${queueIssued.token}` },
        body: JSON.stringify({ session_id: queueSession.session_id, version: 1, inventory: { protocol_version: 1, harnesses: [{ id: 'grok', auth_status: 'unknown', quota: { state: 'unknown' } }] } }),
        signal: AbortSignal.timeout(10_000) });
      assert.equal(caps.status, 200);
      assert.equal((await call('list_nodes')).find(n => n.id === queueApproved.node_id).liveness, 'online');
      await call('revoke_node', { node_id: queueIssued.node_id });
      await call('revoke_node', { node_id: issued.node_id });
      assert.equal((await nodePost('/nodes/v1/session', { version: 1 }, issued.token)).status, 401);
      const rejected = await enrollment();
      assert.equal((await call('reject_node_enrollment', { enrollment_id: rejected.id })).status, 'rejected');
      assert.equal((await nodePost(`/nodes/v1/enrollments/${rejected.id}/exchange`, { device_secret: proof })).status, 409);
      const enrollTok = await call('mint_node_enroll_token', { label: 'contract-node' });
      assert.match(enrollTok.token, /^uw_enroll_/);
      assert((await call('list_node_enroll_tokens')).some(t => t.id === enrollTok.id));
      assert.equal((await call('revoke_node_enroll_token', { token_id: enrollTok.id })).state, 'revoked');
      assert.equal((await call('list_node_enroll_tokens')).find(t => t.id === enrollTok.id).state, 'revoked');
    }
    const invalid = await first.callTool({ name: 'create_task', arguments: {} });
    assert.equal(invalid.isError, true);
    const unknown = await first.callTool({ name: 'does_not_exist', arguments: {} });
    assert.equal(unknown.isError, true);
    assert.deepEqual((await call('board')).tasks, []);
    const templates = await call('list_templates');
    assert(templates.some(t => t.id === 'feature'));
    const templated = await call('create_task', { title: 'Templated HTTP task', template: 'feature',
      created_by: agent });
    assert.equal(templated.type, 'feature');
    assert(templated.ac_ids.length > 0);
    assert.match(templated.description, /Definition of Ready/);
    const task = await call('create_task', { title: 'HTTP matrix', ac_ids: ['http-ac'],
      type: 'triage', estimate: 'S', created_by: agent });
    assert.match(task.id, /^task-/);
    const task_id = task.id;
    assert.equal((await call('get_task', { task_id }, second)).title, 'HTTP matrix');
    assert.equal((await call('update_task', { task_id, actor: agent, title: 'Updated HTTP matrix' })).title,
      'Updated HTTP matrix');
    assert((await call('list_tasks', { status: 'open' })).some(t => t.id === task_id));
    assert.equal((await call('claim_task', { task_id, agent_id: agent })).agent_id, agent);
    assert.match((await call('claim_task', { task_id, agent_id: other }, second)).error, /claimed by/);
    assert.equal((await call('get_task', { task_id }, second)).claim.agent_id, agent);
    const renewed = await call('renew_lease', { task_id, agent_id: agent, ttl_seconds: 3600 });
    assert(Date.parse(renewed.lease_expires) > Date.now());
    assert.match((await call('renew_lease', { task_id, agent_id: other })).error, /not claimed/);
    assert.match((await call('release_task', { task_id, agent_id: other })).error, /claimed by/);
    assert.equal((await call('release_task', { task_id, agent_id: agent })).released, task_id);
    assert.equal((await call('get_task', { task_id })).status, 'open');
    await call('claim_task', { task_id, agent_id: agent });
    await call('record_progress', { task_id, agent_id: agent, status: 'progress',
      summary: 'contract progress', operation_id: 'contract-op-1' });
    const resources = ['contract/resource.ts'];
    assert.deepEqual(await call('check_locks', { resources }), []);
    assert.deepEqual((await call('claim_resources', { resources, agent_id: agent, task_id })).claimed, resources);
    assert.equal((await call('claim_resources', { resources, agent_id: other }, second)).error, 'locked');
    assert.equal((await call('check_locks', { resources }, second))[0].agent_id, agent);
    await call('release_resources', { resources, agent_id: agent });
    assert.deepEqual(await call('check_locks', { resources }), []);

    // ADR-0017 decision records: ask/list/record are part of the advertised MCP
    // contract, including provenance and named-decider rejection paths.
    const decisionTask = await call('create_task', { title: 'Decision contract task', ac_ids: ['decision-ac'], created_by: agent });
    const askedDecision = await call('ask_decision', {
      task_id: decisionTask.id,
      question: 'Contract decision?',
      options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      recommended: 'yes',
      decider: 'contract-human',
      gate: 'decision_gate',
      created_by: agent,
    });
    assert.equal(askedDecision.status, 'pending');
    assert.equal(askedDecision.expected_decider, 'contract-human');
    assert((await call('list_pending_decisions', { task_id: decisionTask.id })).some(d => d.id === askedDecision.id));
    const wrongDecider = await call('record_decision', { decision_id: askedDecision.id, chosen_option: 'yes', decider: other,
      recorded_by: 'agent', source: 'contract negative' }, second);
    assert.match(wrongDecider.error, /assigned to decider contract-human/);
    const missingProvenance = await first.callTool({ name: 'record_decision', arguments: {
      decision_id: askedDecision.id, chosen_option: 'yes', decider: 'contract-human' } });
    assert.equal(missingProvenance.isError, true);
    const recordedDecision = await call('record_decision', { decision_id: askedDecision.id, chosen_option: 'yes', decider: 'contract-human',
      recorded_by: 'human', actor: agent });
    assert.equal(recordedDecision.status, 'decided');
    assert.equal(recordedDecision.mirror.chosen_option, 'yes');
    assert.equal((await call('list_pending_decisions', { task_id: decisionTask.id })).length, 0);
    const duplicateDecision = await call('record_decision', { decision_id: askedDecision.id, chosen_option: 'yes', decider: 'contract-human',
      recorded_by: 'human' });
    assert.match(duplicateDecision.error, /already decided/);

    assert.match((await call('post_artifact', { task_id, agent_id: agent, kind: 'design',
      title: 'matrixartifact', content: 'HTTP contract design matrixartifact' })).id, /^art-/);
    assert((await call('search_context', { query: 'matrixartifact', kinds: ['artifact'] })).some(h => h.entity_type === 'artifact'));
    const speckitRes = await call('import_speckit', {
      task_id,
      agent_id: agent,
      documents: [
        { doc_type: 'spec', title: 'specs/http/spec.md', content: '# Spec\n\n## Acceptance Criteria\n- [ ] http-ac: contract tested\n' },
      ],
    });
    assert.equal(speckitRes.artifacts.length, 1);
    assert(speckitRes.ac_ids.includes('http-ac'));
    assert.match((await call('register_helper', { agent_id: agent, path: 'contract/helper.ts',
      symbol: 'matrixhelper', kind: 'fixture', summary: 'matrixhelper HTTP fixture',
      usage: 'm', why: 'contract', tests: 'contract.test', test_evidence: 'contract PASS' })).id, /^hlp-/);
    const hlp2 = await call('register_helper', { agent_id: agent, path: 'contract/helper2.ts',
      symbol: 'matrixhelper2', kind: 'fixture', summary: 'matrixhelper2 HTTP fixture', content: 'export const x = 1;',
      usage: 'x', why: 'contract fixture', tests: 'contract.test', test_evidence: 'contract PASS' });
    assert.match(hlp2.id, /^hlp-/);
    const hlpGot = await call('get_helper', { id: hlp2.id });
    assert.equal(hlpGot.id, hlp2.id);
    assert.equal(hlpGot.content, 'export const x = 1;');
    assert.equal(hlpGot.status, 'curated'); // gh-767: auto-approved on entry
    assert.equal(hlpGot.module, `underwright:helper/${hlp2.id}`);
    assert((await call('list_helpers', {})).some(h => h.id === hlp2.id));
    assert.equal((await call('curate_helper', { id: hlp2.id, status: 'curated', agent_id: agent })).status, 'curated');
    assert((await call('helper_reviews', { id: hlp2.id })).some(r => r.status === 'curated'));
    assert(Array.isArray(await call('helper_review_queue', {})));
    // gh-766 tools are wired via the githubSync ghRunner dep — absent in this
    // contract server. With no token they fail closed on admin auth first.
    const enqErr = (await call('enqueue_helper_review', { repo: 'o/r' })).error;
    const synErr = (await call('sync_helper_reviews', { repo: 'o/r' })).error;
    const synRes = await call('sync_helper_reviews', { repo: 'o/r' });
    assert.match(enqErr, token ? /not wired|no helpers/ : /UNDERWRIGHT_TOKEN/);
    // With a token + wired runner, 'o/r' may fail gh-side (error string) or
    // resolve to an empty issue list ({scanned, applied, errors}) — both fine.
    if (token) assert.ok(synRes.error === undefined ? 'scanned' in synRes : /not wired|gh issue list failed/.test(synRes.error));
    else assert.match(synRes.error, /UNDERWRIGHT_TOKEN/);
    const hs = await call('score_helper', { id: hlp2.id });
    assert.equal(hs.id, hlp2.id);
    assert(['approve', 'rework'].includes(hs.decision) && Array.isArray(hs.checks));
    const hm = await call('helper_metrics', {});
    assert(Array.isArray(hm.reads) && Array.isArray(hm.statuses) && Array.isArray(hm.reviews));
    await call('curate_helper', { id: hlp2.id, status: 'deprecated', agent_id: agent });
    assert.match((await call('get_helper', { id: hlp2.id })).error, /deprecated/);
    assert.deepEqual(await call('harvest_helpers', { agent_id: agent, job_id: 'contract-job', files: [] }),
      { job_id: 'contract-job', proposed: [], duplicates: [], skipped: [] });
    assert((await call('search_context', { query: 'matrixhelper', kinds: ['helper'] })).some(h => h.entity_type === 'helper'));

    await call('index_code', { root: join(root, 'src'), agent_id: agent });
    assert((await call('search_symbols', { query: 'indexWorkspace' })).some(s => s.name === 'indexWorkspace'));
    assert((await call('find_references', { name: 'indexWorkspace' })).length > 0);
    await call('blast_radius', { name: 'indexWorkspace', depth: 1 });

    assert.equal((await call('send_message', { to: other, from: agent, body: 'HTTP handoff', task_id })).sent, other);
    assert.equal((await call('inbox', { agent_id: other }, second))[0].body, 'HTTP handoff');
    assert.deepEqual(await call('inbox', { agent_id: other }, second), []);
    assert.equal((await call('inbox', { agent_id: other, unread_only: false })).length, 1);
    assert.equal((await call('watch_task', { agent_id: other, task_id })).watching, task_id);

    // Dependency fields must survive MCP validation and be visible to another client.
    const dependent = await call('create_task', { title: 'Dependent HTTP task', blocked_by: [task_id] });
    assert.equal(dependent.status, 'blocked');
    assert.deepEqual(dependent.blocked_by, [task_id]);
    assert.deepEqual((await call('get_task', { task_id }, second)).blocks, [dependent.id]);
    assert((await call('list_tasks', { status: 'blocked' }, second)).some(t => t.id === dependent.id));
    assert.equal((await call('board', {}, second)).tasks.find(t => t.id === dependent.id).status, 'blocked');
    assert.match((await call('claim_task', { task_id: dependent.id, agent_id: other }, second)).error, /blocked by/);
    assert.equal((await call('update_task', { task_id: dependent.id, actor: agent, blocked_by: [] })).status, 'open');
    await call('update_task', { task_id: dependent.id, actor: agent, blocked_by: [task_id] });
    // gh-571: reopen_task refusals — unfinished blockers reject; non-blocked status rejects.
    assert.match((await call('reopen_task', { task_id: dependent.id, actor: agent })).error, /unfinished blockers/);
    assert.match((await call('reopen_task', { task_id, actor: agent, reason: 'n/a' })).error, /not blocked/);
    await call('watch_task', { task_id: dependent.id, agent_id: other }, second);

    const job = await call('submit_job', { task_id, agent_id: agent, type: 'test', command: 'echo contract' });
    assert.equal(job.status, 'queued');
    const status = await call('job_status', { job_id: job.id }, second);
    assert.equal(status.status, 'queued');
    assert.equal(status.command, 'echo contract');
    assert.equal((await call('job_status', { job_id: 'missing' })).error, 'not found');
    const pinned = await call('submit_job', { agent_id: agent, type: 'test', command: 'echo remote',
      host: 'host-A', target_agent_id: 'runner-A' });
    const lease = await call('next_job', { agent_id: 'runner-B', host: 'host-B' }, second);
    assert.equal(lease.id, job.id); // unpinned work is available to any runner
    assert.equal(await call('next_job', { agent_id: 'runner-B', host: 'host-B' }, second), null);
    assert.match((await call('finish_job', { job_id: job.id, agent_id: 'runner-A', lease_token: lease.lease_token,
      status: 'done', result: 'stolen' })).error, /lease/);
    await call('renew_job', { job_id: job.id, agent_id: 'runner-B', lease_token: lease.lease_token, result: 'live' }, second);
    assert.equal((await call('job_status', { job_id: job.id })).result, 'live');
    await call('finish_job', { job_id: job.id, agent_id: 'runner-B', lease_token: lease.lease_token, status: 'done', result: 'contract' }, second);

    async function runnerOnce() {
      const runner = spawn(process.execPath, ['dist/uw-runner.js', '--url', `${base}/mcp`, '--host', 'host-A',
        '--agent-id', 'runner-A', '--once'], { cwd: root, env: { ...process.env, UNDERWRIGHT_TOKEN: token ?? '',
        UNDERWRIGHT_POLICY: join(dir, 'no-policy.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      runner.stdout.on('data', chunk => { output += chunk; });
      runner.stderr.on('data', chunk => { output += chunk; });
      const timer = setTimeout(() => runner.kill('SIGKILL'), 15000);
      try {
        const [code] = await once(runner, 'exit');
        assert.equal(code, 0, output);
        return output;
      } finally { clearTimeout(timer); }
    }
    assert.match(await runnerOnce(), /remote/);
    assert.equal((await call('job_status', { job_id: pinned.id })).status, 'done');
    const agentJob = await call('submit_job', { agent_id: agent, type: 'agent', host: 'host-A',
      agent: { executable: process.execPath, args: ['-e', 'console.log(process.argv[1])'],
        prompt: 'Harness {{agent_id}} on {{host}} literal $(exit 99)' } });
    assert.match(await runnerOnce(), /Harness runner-A on host-A literal \$\(exit 99\)/);
    assert.equal((await call('job_status', { job_id: agentJob.id })).status, 'done');
    // Matrix-tagged agent job: harness cmdc is raw-only in the coverage table, so the
    // runner must fall back to the raw CLI even when the spec requests omnigent.
    const matrixJob = await call('submit_job', { agent_id: agent, type: 'agent', host: 'host-A',
      agent: { executable: process.execPath, args: ['-e', 'console.log(process.argv[1])'],
        prompt: 'Matrix {{agent_id}} on {{host}} literal $(exit 99)', backend: 'omnigent', harness: 'cmdc' } });
    assert.match(await runnerOnce(), /Matrix runner-A on host-A literal \$\(exit 99\)/);
    assert.equal((await call('job_status', { job_id: matrixJob.id })).status, 'done');
    await call('submit_job', { agent_id: agent, type: 'build', command: 'echo queued' });
    assert.match((await call('complete_task', { task_id, agent_id: agent })).error, /http-ac/);
    assert.match((await call('report_evidence', { task_id, agent_id: agent, kind: 'contract_test',
      command: 'HTTP matrix', exit_code: 0, output: 'verified', ac_ids: ['http-ac'] })).id, /^ev-/);
    assert.match((await call('complete_task', { task_id, agent_id: other })).error, /claimed by/);
    assert.equal((await call('complete_task', { task_id, agent_id: agent })).completed, task_id);
    assert.equal((await call('task_usage', { task_id }, second)).jobs_with_usage, 0);
    assert.equal((await call('get_task', { task_id: dependent.id }, second)).status, 'open');
    const notifications = await call('inbox', { agent_id: other }, second);
    assert.equal(notifications.filter(m => m.task_id === dependent.id && m.body.includes('unblocked')).length, 1);
    assert((await call('audit_log', { limit: 100 })).some(e => e.entity_id === dependent.id && e.action === 'unblocked'));
    assert.equal((await call('claim_task', { task_id: dependent.id, agent_id: other }, second)).agent_id, other);
    const completed = await call('get_task', { task_id }, second);
    assert.equal(completed.status, 'done');
    assert.equal(completed.claim, null);
    assert((await call('audit_log', { limit: 100 })).some(e => e.entity_id === task_id && e.action === 'completed'));
    const board = await call('board', {}, second);
    assert.equal(board.tasks.find(t => t.id === task_id).status, 'done');
    assert.equal(board.helpers_registered, 2);
    assert(board.job_counts.some(j => j.status === 'queued' && j.n === 1));
    const digest = await call('digest', { since: '24h', to_agent: other, from_agent: agent }, first);
    assert.equal(digest.sent_to, other);
    assert(digest.counts.tasks_completed >= 1);
    assert.match(digest.summary, new RegExp(task_id));
    const intake = await call('intake_digest', {});
    assert.equal(intake.unsynced.checked, false);
    assert.equal(intake.counts.unsynced, null);
    assert.equal(typeof intake.counts.untriaged, 'number');
    assert.equal(typeof intake.counts.fossilized, 'number');
    // The completed task only appears with an explicit non-active status filter.
    const dashAll = `${dashPath}${dashPath.includes('?') ? '&' : '?'}status=all`;
    const dashAfter = await (await request(dashAll)).text();
    assert.match(dashAfter, /Updated HTTP matrix/);
    assert.match(dashAfter, /queued/);
    assert.deepEqual([...exercised].sort(), listed.tools.map(t => t.name).sort(),
      'Every advertised tool must have a contract case');
    console.log(`PASS ${token ? 'bearer auth' : 'no auth'}: initialize, ${exercised.size} tools, shared state, rejection paths, HTTP checks`);
  } catch (error) {
    if (logs) console.error(`Server output:\n${logs}`);
    throw error;
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5_000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

await matrix();
await matrix('contract-only-test-token');
console.log('HTTP contract matrix passed.');
