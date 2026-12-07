import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { serveHa, leadershipLoopGate } from '../src/server.js';
import { SqliteStore } from '../src/store.js';
import { migrateHa, roleUrl, roleName, type HaReadiness } from '../src/ha.js';
import { saveNodeCredential } from '../src/node-client.js';
import { runNode, harmlessExecutor } from '../src/node-run.js';
import { PgStore } from '../src/pstore.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
}, 30_000);

const readiness = (over: Partial<HaReadiness>): HaReadiness => ({
  ready: false, state: 'standby', domain_id: 'd', instance_id: 'b',
  holder_id: 'a', generation: 3, epoch: 2, lease_expires_at: null,
  reason: 'state=standby', leader_url: 'http://leader:8741',
  members: ['http://leader:8741', 'http://b:8741'], ...over,
});

function stubController(r: HaReadiness) {
  return { readiness: () => r, state: r.state, start: async () => {}, stop: async () => {} };
}

async function stubServe(r: HaReadiness, mutate?: (store: SqliteStore) => void, token?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-ha-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteStore(join(dir, 'store.db'));
  mutate?.(store);
  cleanup.push(() => store.close());
  const http = await serveHa({
    domainId: 'd', instanceId: 'b', adminUrl: '', rolePassword: '',
    host: '127.0.0.1', port: 0, advertiseUrl: 'http://b:8741', token,
    store, controller: stubController(r) as any,
  });
  cleanup.push(async () => { await new Promise(res => http.close(res)); });
  const port = (http.address() as { port: number }).port;
  return `http://127.0.0.1:${port}`;
}

describe('serveHa readiness gate', () => {
  it('standby: only /health and /ha/readiness respond; everything else is a retryable 503 with a leader hint', async () => {
    const base = await stubServe(readiness({}));
    const get = async (path: string) => fetch(base + path);
    expect((await get('/health')).status).toBe(200);
    const r = await get('/ha/readiness');
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('3');
    expect(r.headers.get('x-underwright-leader')).toBe('http://leader:8741');
    const body = await r.json() as HaReadiness;
    expect(body.state).toBe('standby');
    expect(body.leader_url).toBe('http://leader:8741');
    for (const path of ['/mcp', '/nodes/v1/session', '/board', '/worker/mcp']) {
      const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status, path).toBe(503);
      expect(res.headers.get('retry-after')).toBe('3');
      expect(res.headers.get('x-underwright-leader')).toBe('http://leader:8741');
      expect((await res.json() as any).leader_url).toBe('http://leader:8741');
    }
  });

  it('active: readiness 200 and surfaces serve normally', async () => {
    const base = await stubServe(readiness({ ready: true, state: 'active', instance_id: 'a', holder_id: 'a', generation: 3, epoch: 3, leader_url: 'http://a:8741', reason: null }));
    const r = await fetch(base + '/ha/readiness');
    expect(r.status).toBe(200);
    expect(((await r.json()) as HaReadiness).ready).toBe(true);
    // Dashboard GET is a real handler, not the gate.
    const board = await fetch(base + '/board');
    expect(board.status).toBe(200);
    expect(await board.text()).toContain('Underwright');
  });

  it('maps fenced writes to a retryable 503 instead of a 500', async () => {
    const base = await stubServe(
      readiness({ ready: true, state: 'active', holder_id: 'a', instance_id: 'a', leader_url: null, members: [] }),
      store => { store.createNodeEnrollment = async () => { throw new Error('fenced: epoch 2 != generation 3'); }; },
      'drill-admin',
    );
    const res = await fetch(base + '/nodes/v1/enrollments', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, name: 'n', device_secret_hash: createHash('sha256').update('x').digest('hex'), platform: 'linux', arch: 'x64', insecure_transport: true }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('3');
    expect((await res.json() as any).error).toBe('not leader');
  });
});

// Process drill: two real `serve --http` HA processes over a scratch Postgres
// database. Needs dist/ built and an admin-capable test database. `ha init`
// re-owns every table in the schema, so this file must not run against the
// same database concurrently with another drill domain
// (`--no-file-parallelism`).
const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms = 15000, label = 'condition') {
  const t = Date.now();
  while (!(await fn())) { if (Date.now() - t > ms) throw new Error(`timeout waiting for ${label}`); await sleep(120); }
  return Date.now() - t;
}
const freePort = () => new Promise<number>((res, rej) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
  s.on('error', rej);
});

describe('leadership loop gate', () => {
  function counters() {
    const c = { starts: 0, stops: 0, failNextStop: false };
    const start = () => {
      c.starts++;
      return async () => { c.stops++; if (c.failNextStop) { c.failNextStop = false; throw new Error('boom'); } };
    };
    return { c, gate: leadershipLoopGate(start) };
  }

  it('starts nothing on standby, starts once across repeated active, stops once on demotion', async () => {
    const { c, gate } = counters();
    await gate.onState('standby');
    expect(c.starts).toBe(0);
    expect(gate.running).toBe(false);
    await gate.onState('active');
    await gate.onState('active');
    expect(c.starts).toBe(1);
    expect(gate.running).toBe(true);
    await gate.onState('standby');
    await gate.onState('standby');
    expect(c.stops).toBe(1);
    expect(gate.running).toBe(false);
  });

  it('restarts after re-promotion and close is idempotent', async () => {
    const { c, gate } = counters();
    await gate.onState('active');
    await gate.onState('standby');
    await gate.onState('active');
    expect(c).toMatchObject({ starts: 2, stops: 1 });
    await gate.close();
    await gate.close();
    expect(c.stops).toBe(2);
    expect(gate.running).toBe(false);
    await gate.onState('standby');
    expect(c.stops).toBe(2);
  });

  it('a failing stop is not retried by close', async () => {
    const { c, gate } = counters();
    await gate.onState('active');
    c.failNextStop = true;
    await gate.onState('standby');
    expect(c.stops).toBe(1);
    await gate.close();
    expect(c.stops).toBe(1);
  });
});

describe.skipIf(!url)('ha process drill (postgres)', () => {
  const cli = new URL('../dist/cli.js', import.meta.url).pathname;
  const spawnMember = (domain: string, workdir: string, instance: string, port: number, origin: string) => {
    const child = spawn('node', [cli, 'serve', '--http', `127.0.0.1:${port}`], {
      cwd: workdir,
      env: {
        ...process.env, DATABASE_URL: url!,
        UNDERWRIGHT_HA_DOMAIN: domain, UNDERWRIGHT_HA_INSTANCE: instance,
        UNDERWRIGHT_HA_PASSWORD: 'drillpw', UNDERWRIGHT_HA_ADVERTISE_URL: origin,
        UNDERWRIGHT_HA_TTL_MS: '2000', UNDERWRIGHT_HA_HEARTBEAT_MS: '300',
        UNDERWRIGHT_TOKEN: 'drill-admin', UNDERWRIGHT_TELEMETRY: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', d => process.stderr.write(`[ha-${instance}] ${d}`));
    cleanup.push(async () => { child.kill('SIGKILL'); });
    return child;
  };
  const readinessProbe = async (port: number) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ha/readiness`, { signal: AbortSignal.timeout(2000) });
      return { status: res.status, body: await res.json() as HaReadiness };
    } catch { return null; }
  };
  const workdirFor = () => {
    const dir = mkdtempSync(join(tmpdir(), 'uw-ha-drill-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const runCli = (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; out: string; err: string }>(res => {
    const child = spawn('node', [cli, ...args], {
      cwd: tmpdir(), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout!.on('data', d => out += d);
    child.stderr!.on('data', d => err += d);
    child.on('close', code => res({ code, out, err }));
  });

  it('two-host failover: kill -9 leader, standby promotes and serves, node keeps heartbeating, ex-leader rejoins as standby', async () => {
    // Fresh domain per run: the lease/event tables are shared in the scratch
    // database, and role names are domain-scoped.
    const domain = `procdrill_${Date.now().toString(36)}`;
    const adminUrl = url!;
    await migrateHa(adminUrl, { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' });
    const portA = await freePort();
    const portB = await freePort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;
    const workdir = workdirFor();

    // Deploy order: the primary must hold the lease before the standby starts,
    // otherwise the standby can legitimately win the first election.
    let a = spawnMember(domain, workdir, 'a', portA, originA);
    await until(async () => (await readinessProbe(portA))?.body.ready === true, 20000, 'a active');
    const b = spawnMember(domain, workdir, 'b', portB, originB);
    await until(async () => { const r = await readinessProbe(portB); return r?.status === 503 && r.body.state === 'standby'; }, 20000, 'b standby');
    const aReadiness = (await readinessProbe(portA))!.body;
    expect(aReadiness.leader_url).toBe(originA);
    const genA = aReadiness.generation;

    // Enroll a real node through the leader, then run the daemon in-process.
    // Credential carries both member origins — continuity without re-enrollment.
    const secret = randomBytes(32).toString('hex');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const enroll = await fetch(originA + '/nodes/v1/enrollments', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, name: 'drill-node', platform: 'linux', arch: 'x64', device_secret_hash: hash(secret), insecure_transport: true }),
    }).then(r => r.json() as Promise<any>);
    expect(enroll.id).toBeTruthy();
    // Approve through the leader's fenced member-role connection.
    const asLeader = await PgStore.connect(roleUrl(adminUrl, domain, 'a', 'drillpw'));
    cleanup.push(async () => { await asLeader.close(); });
    const approved = await asLeader.approveNodeEnrollment(enroll.id, enroll.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'drill');
    expect(approved.node_id).toBeTruthy();
    const exchanged = await fetch(originA + `/nodes/v1/enrollments/${enroll.id}/exchange`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_secret: secret }),
    }).then(r => r.json() as Promise<any>);
    expect(exchanged.token).toMatch(/^uw_node_/);
    const nodeDir = mkdtempSync(join(tmpdir(), 'uw-ha-node-'));
    cleanup.push(() => rmSync(nodeDir, { recursive: true, force: true }));
    saveNodeCredential({
      version: 1, url: originA, urls: [originA, originB], node_id: approved.node_id,
      token: exchanged.token, expires_at: exchanged.expires_at, insecure_transport: true,
    }, nodeDir);
    const nodeAbort = new AbortController();
    const nodeDone = runNode({
      dir: nodeDir, signal: nodeAbort.signal, executor: harmlessExecutor,
      heartbeatMs: 250, capabilitiesMs: 800,
    }).catch(e => e);
    // Abort first, then await — a single entry so cleanup order cannot await
    // a daemon that is still polling.
    cleanup.push(async () => { nodeAbort.abort(); await nodeDone; });

    const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    cleanup.push(async () => { await admin.end(); });
    const lastSeen = async () => {
      const rows = await admin`SELECT last_seen_at FROM nodes WHERE id = ${approved.node_id}`;
      return rows.length ? Date.parse(String(rows[0].last_seen_at)) : 0;
    };
    await until(async () => (await lastSeen()) > 0, 10000, 'node heartbeat on leader a');
    const seenBefore = await lastSeen();

    // === Failover drill: kill -9 the leader process (host/process death). ===
    const killedAt = Date.now();
    a.kill('SIGKILL');
    const promotionMs = await until(async () => (await readinessProbe(portB))?.body.ready === true, 20000, 'b promotion');
    expect(promotionMs).toBeLessThan(2000 /* ttl */ + 2 * 300 /* heartbeat */ + 1500 /* slack */);
    const bReadiness = (await readinessProbe(portB))!.body;
    expect(bReadiness.holder_id).toBe('b');
    expect(bReadiness.generation).toBeGreaterThan(genA);
    expect(bReadiness.leader_url).toBe(originB);

    // The serving surface answers on the new leader — a real MCP call.
    const mcp = await fetch(originB + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer drill-admin', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcp.status).toBe(200);

    // === Node continuity: the daemon must resume heartbeats on b without
    // re-enrollment — HaClient rotates to the surviving origin. ===
    await until(async () => (await lastSeen()) > seenBefore, 15000, 'node heartbeat after failover');

    // === Rejoin: restart a — it must come up standby, never a second leader. ===
    a = spawnMember(domain, workdir, 'a', portA, originA);
    await until(async () => { const r = await readinessProbe(portA); return r?.status === 503 && r.body.state === 'standby'; }, 20000, 'a rejoins as standby');
    expect((await readinessProbe(portB))!.body.ready).toBe(true); // still sole leader

    // === Evidence: strictly increasing generations, single audit stream. ===
    const events = await admin`SELECT kind, instance_id, generation FROM uw_ha_events WHERE domain_id = ${domain} ORDER BY id`;
    const acquires = events.filter(e => e.kind === 'acquire');
    expect(acquires.map(e => e.instance_id)).toEqual(['a', 'b']);
    const gens = acquires.map(e => Number(e.generation));
    expect(gens).toEqual([...gens].sort((x, y) => x - y));
    expect(new Set(gens).size).toBe(gens.length); // exactly one holder per generation

    // Leader can move back: kill b, the rejoined a promotes again.
    const genB = (await readinessProbe(portB))!.body.generation;
    b.kill('SIGKILL');
    await until(async () => (await readinessProbe(portA))?.body.ready === true, 20000, 'a promotes after rejoin');
    expect((await readinessProbe(portA))!.body.generation).toBeGreaterThan(genB);
  }, 90000);

  it('SIGTERM release: graceful stop hands over on the next heartbeat, not at lease expiry', async () => {
    const domain = `sigterm_${Date.now().toString(36)}`;
    await migrateHa(url!, { domainId: domain, instanceIds: ['a', 'b'], rolePassword: 'drillpw' });
    const portA = await freePort();
    const portB = await freePort();
    const originA = `http://127.0.0.1:${portA}`;
    const originB = `http://127.0.0.1:${portB}`;
    const workdir = workdirFor();
    const a = spawnMember(domain, workdir, 'a', portA, originA);
    await until(async () => (await readinessProbe(portA))?.body.ready === true, 20000, 'a active');
    const genA = (await readinessProbe(portA))!.body.generation;
    spawnMember(domain, workdir, 'b', portB, originB);
    await until(async () => { const r = await readinessProbe(portB); return r?.status === 503 && r.body.state === 'standby'; }, 20000, 'b standby');

    // A live node holds a 25 s long-poll on the leader. Shutdown must abort
    // in-flight connections, or onClose never runs before systemd's
    // TimeoutStopSec and the lease is left to expire.
    const secret = randomBytes(32).toString('hex');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const enroll = await fetch(originA + '/nodes/v1/enrollments', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, name: 'sigterm-node', platform: 'linux', arch: 'x64', device_secret_hash: hash(secret), insecure_transport: true }),
    }).then(r => r.json() as Promise<any>);
    const asLeader = await PgStore.connect(roleUrl(url!, domain, 'a', 'drillpw'));
    cleanup.push(async () => { await asLeader.close(); });
    const approved = await asLeader.approveNodeEnrollment(enroll.id, enroll.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'drill');
    const exchanged = await fetch(originA + `/nodes/v1/enrollments/${enroll.id}/exchange`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_secret: secret }),
    }).then(r => r.json() as Promise<any>);
    const nodeDir = mkdtempSync(join(tmpdir(), 'uw-ha-node-'));
    cleanup.push(() => rmSync(nodeDir, { recursive: true, force: true }));
    saveNodeCredential({
      version: 1, url: originA, urls: [originA], node_id: approved.node_id,
      token: exchanged.token, expires_at: exchanged.expires_at, insecure_transport: true,
    }, nodeDir);
    const nodeAbort = new AbortController();
    const nodeDone = runNode({
      dir: nodeDir, signal: nodeAbort.signal, executor: harmlessExecutor,
      heartbeatMs: 250, capabilitiesMs: 800,
    }).catch(e => e);
    cleanup.push(async () => { nodeAbort.abort(); await nodeDone; });
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    cleanup.push(async () => { await admin.end(); });
    await until(async () => {
      const rows = await admin`SELECT last_seen_at FROM nodes WHERE id = ${approved.node_id}`;
      return rows.length > 0 && Date.parse(String(rows[0].last_seen_at)) > 0;
    }, 10000, 'node reaches the leader');
    await sleep(300); // let the daemon enter its 25 s poll

    const exited = new Promise<number | null>(res => a.once('exit', code => res(code)));
    a.kill('SIGTERM');
    expect(await exited).toBe(0);
    // release() in onClose nulls the holder, so b's next heartbeat (300 ms)
    // takes the lease. Waiting out the 2000 ms TTL would fail this bound.
    const promotionMs = await until(async () => (await readinessProbe(portB))?.body.ready === true, 5000, 'b promotion after SIGTERM');
    expect(promotionMs).toBeLessThan(1500);
    const body = (await readinessProbe(portB))!.body;
    expect(body.holder_id).toBe('b');
    expect(body.generation).toBeGreaterThan(genA);

    const events = await admin`SELECT kind, instance_id FROM uw_ha_events WHERE domain_id = ${domain} ORDER BY id`;
    expect(events.map(e => `${e.kind}:${e.instance_id}`)).toEqual(['acquire:a', 'release:a', 'acquire:b']);
  }, 60000);

  it('CLI bootstrap: the documented ha init command provisions both members', async () => {
    // Cutover step 4 runs exactly this command shape against Lakebase; a flag
    // that silently drops --urls would only surface during the window.
    const domain = `cli_${Date.now().toString(36)}`;
    const r = await runCli(
      ['ha', 'init', '--domain', domain, '--instances', 'alandennis,yoga',
        '--urls', 'alandennis=http://100.100.250.70:8741,yoga=http://yoga.tailb707d5.ts.net:8741'],
      { DATABASE_URL: url!, UNDERWRIGHT_HA_PASSWORD: 'drillpw' },
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('ha init ok');
    const sql = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql`SELECT instance_id, role_name, advertise_url FROM uw_cp_members WHERE domain_id = ${domain} ORDER BY instance_id`;
      expect(rows.map(x => x.instance_id)).toEqual(['alandennis', 'yoga']);
      expect(rows[0].role_name).toBe(roleName(domain, 'alandennis'));
      expect(rows[1].advertise_url).toBe('http://yoga.tailb707d5.ts.net:8741');
    } finally { await sql.end(); }
  }, 60000);
});
