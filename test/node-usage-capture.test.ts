/** gh-404: usage capture link — parser fixtures (TDD), executor wiring,
 *  normalization detail, and board rollup. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { createExecutorRegistry, type NodeTask } from '../src/node-executors.js';
import { extractClaudeEnvelope, extractCodexJsonl, extractOmnigentSession, canonicalFromOmnigent, harvestOmnigentUsage } from '../src/node-usage.js';
import { extractUsage, sumUsage } from '../src/usage.js';
import { SqliteStore } from '../src/store.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }));
  servers.splice(0).forEach(s => { s.close(); s.closeAllConnections(); });
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'uw-usage-')); dirs.push(d); return d; };

function fakeCli(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

const CLAUDE_ENVELOPE = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false,
  result: 'I fixed the bug in parser.ts and all tests pass.',
  total_cost_usd: 0.0234,
  usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 8000, cache_creation_input_tokens: 500 },
  modelUsage: { 'claude-sonnet-4': { inputTokens: 1200, outputTokens: 340, costUSD: 0.0234 } },
  session_id: 'claude-sess-1',
});

function setup(over: any = {}) {
  const ws = tmp();
  const cfg = {
    workspaces: { w1: ws },
    harnesses: {},
    ...over,
  };
  const policy = { allowed_task_types: ['launch-agent'] as any, workspace_ids: ['w1'], repository_ids: [] as string[] };
  return { ws, cfg, policy };
}
const launch = (params: any): NodeTask => ({ id: 'j1', type: 'launch-agent', params });

describe('parser fixtures', () => {
  it('claude envelope extracts canonical usage with cache + per-model detail', () => {
    const out = extractClaudeEnvelope(`some stderr noise\nprogress line\n${CLAUDE_ENVELOPE}\n`);
    expect(out?.text).toContain('I fixed the bug');
    expect(out?.usage).toMatchObject({
      input_tokens: 1200, output_tokens: 340,
      cache_read_input_tokens: 8000, cache_creation_input_tokens: 500,
      total_cost_usd: 0.0234, backend: 'claude', model: 'claude-sonnet-4',
    });
    expect(out?.usage?.models?.['claude-sonnet-4']).toMatchObject({ input_tokens: 1200, cost_usd: 0.0234 });
  });

  it('negative: plain text output yields no usage (never fabricated)', () => {
    expect(extractClaudeEnvelope('just normal human output\nno json here')).toBeUndefined();
    expect(extractCodexJsonl('plain codex-looking text without jsonl')).toBeUndefined();
  });

  it('codex JSONL token_count extracts canonical usage (confirmed live shape)', () => {
    const jsonl = [
      JSON.stringify({ type: 'item_completed', item: { type: 'AgentMessage', text: 'done work' } }),
      JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 240988, cached_input_tokens: 238720, cache_write_input_tokens: 0, output_tokens: 164, total_tokens: 241152 } } } }),
    ].join('\n');
    const out = extractCodexJsonl(jsonl);
    expect(out?.text).toBe('done work');
    expect(out?.usage).toMatchObject({
      input_tokens: 240988, output_tokens: 164,
      cache_read_input_tokens: 238720, cache_creation_input_tokens: 0,
      backend: 'codex',
    });
  });

  it('omnigent session extraction + canonical usage normalization', () => {
    expect(extractOmnigentSession('noise\nomnigent session: sess-abc123\nmore')).toBe('sess-abc123');
    expect(canonicalFromOmnigent({ input_tokens: 100, output_tokens: 50, total_cost_usd: 0.5, cache_read_input_tokens: 30, model: 'x' }))
      .toMatchObject({ input_tokens: 100, output_tokens: 50, total_cost_usd: 0.5, cache_read_input_tokens: 30, backend: 'omnigent', model: 'x' });
    expect(canonicalFromOmnigent({ nothing: 'usage' })).toBeUndefined();
  });
});

describe('executor wiring', () => {
  it('claude-native harness: format injected, usage in metadata, human text preserved as result', async () => {
    const dir = tmp();
    const claude = fakeCli(dir, 'claude', `
      const envelope = ${JSON.stringify(CLAUDE_ENVELOPE)};
      console.error('arguments:', process.argv.slice(2).join(' '));
      console.log(envelope);
    `);
    const { cfg, policy } = setup({ harnesses: { claude: { executable: claude, args: ['-p', '--dangerously-skip-permissions'] } } });
    const reg = createExecutorRegistry(policy, cfg);
    const r = await reg.execute(launch({ workspace_id: 'w1', harness: 'claude', prompt: 'fix the bug' }));
    expect(r.status).toBe('done');
    // injection: the fake CLI saw --output-format json in argv
    expect(r.metadata?.usage).toMatchObject({ input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 8000, total_cost_usd: 0.0234 });
    expect(r.metadata?.usage_parser).toBe('claude-json');
    // human text preserved — the envelope's own result text, not raw JSON
    expect(r.result).toContain('I fixed the bug in parser.ts');
    expect(r.result.trim()).not.toMatch(/^\{"type":"result"/);
  });

  it('operator-set format flags are not double-injected', async () => {
    const dir = tmp();
    const claude = fakeCli(dir, 'claude', `console.log('args:' + process.argv.slice(2).join(','))`);
    const { cfg, policy } = setup({ harnesses: { claude: { executable: claude, args: ['--output-format', 'text'] } } });
    const reg = createExecutorRegistry(policy, cfg);
    const r = await reg.execute(launch({ workspace_id: 'w1', harness: 'claude', prompt: 'x' }));
    expect(r.result.match(/--output-format/g)).toHaveLength(1);
    expect(r.result).not.toContain('--output-format,json');
    expect(r.metadata?.usage).toBeUndefined();
  });

  it('negative: plain-text harness output carries no usage key', async () => {
    const dir = tmp();
    const grok = fakeCli(dir, 'grok', `console.log('just some text output')`);
    const { cfg, policy } = setup({ harnesses: { grok: { executable: grok, args: ['--single'] } } });
    const reg = createExecutorRegistry(policy, cfg);
    const r = await reg.execute(launch({ workspace_id: 'w1', harness: 'grok', prompt: 'x' }));
    expect(r.result).toContain('just some text output');
    expect(r.metadata?.usage).toBeUndefined();
  });

  it('omnigent-backed run: session harvested usage-only and attached with session id', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.url?.startsWith('/v1/sessions/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ session_usage: { input_tokens: 5000, output_tokens: 900, total_cost_usd: 0.42, cache_read_input_tokens: 3000 } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    servers.push(server);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;

    const dir = tmp();
    const omni = fakeCli(dir, 'omni', `console.log('working...'); console.log('omnigent session: sess-live-001');`);
    const { cfg, policy } = setup({ harnesses: { codex: { executable: omni, args: ['run', '--harness', 'codex', '--server', `http://127.0.0.1:${port}`, '-p'] } } });
    const reg = createExecutorRegistry(policy, cfg);
    const r = await reg.execute(launch({ workspace_id: 'w1', harness: 'codex', prompt: 'x' }));
    expect(r.metadata?.usage).toMatchObject({ input_tokens: 5000, output_tokens: 900, total_cost_usd: 0.42, cache_read_input_tokens: 3000, backend: 'omnigent' });
    expect(r.metadata?.omnigent_session).toBe('sess-live-001');
    // usage-only read: items/liveness excluded, no state refresh
    expect(requests[0]).toContain('include_usage=true');
    expect(requests[0]).toContain('include_items=false');
    expect(requests[0]).toContain('refresh_state=false');
  });

  it('negative: omnigent read failure is recorded, never fabricated zeros', async () => {
    const dir = tmp();
    const omni = fakeCli(dir, 'omni', `console.log('omnigent session: sess-dead');`);
    // --server points at a closed port
    const { cfg, policy } = setup({ harnesses: { codex: { executable: omni, args: ['run', '--server', 'http://127.0.0.1:1', '-p'] } } });
    const reg = createExecutorRegistry(policy, cfg);
    const r = await reg.execute(launch({ workspace_id: 'w1', harness: 'codex', prompt: 'x' }));
    expect(r.metadata?.usage).toBeUndefined();
    expect(r.metadata?.omnigent_usage_error).toBeTruthy();
    expect(r.metadata?.omnigent_session).toBe('sess-dead');
  });
});

describe('normalization preserves detail', () => {
  it('extractUsage keeps cache breakdown and per-model detail; sumUsage rolls them up', () => {
    const u = extractUsage({ usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 70, cache_creation_input_tokens: 10, total_cost_usd: 0.1, models: { 'm-a': { input_tokens: 60, output_tokens: 30, cost_usd: 0.06 } } } });
    expect(u).toMatchObject({ cache_read_input_tokens: 70, cache_creation_input_tokens: 10 });
    expect(u?.models?.['m-a']).toMatchObject({ input_tokens: 60 });
    const roll = sumUsage([u, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cost_usd: 0.01, model: 'm-b' }]);
    expect(roll.jobs_with_usage).toBe(2);
    expect(roll.cache_read_input_tokens).toBe(74);
    expect(roll.cache_creation_input_tokens).toBe(10);
    expect(roll.models).toEqual(['m-a', 'm-b']);
    expect(roll.cost_usd).toBeCloseTo(0.11);
  });

  it('negative: empty usage-shaped noise still yields nothing (no fabricated zeros)', () => {
    expect(extractUsage({ usage: {} })).toBeUndefined();
    expect(extractUsage({ usage: { model: 'x', backend: 'y' } })).toBeUndefined();
  });
});

describe('board rollup integration', () => {
  it('a node job finishing with result_metadata.usage lights up taskUsage', async () => {
    const { createHash, randomBytes } = await import('node:crypto');
    const hash = (x: string) => createHash('sha256').update(x).digest('hex');
    const store: any = new SqliteStore(':memory:');
    await store.createTask({ id: 't-usage', title: 'x', spec_ref: 'x', ac_ids: ['a'], type: 'feature', estimate: 'S' });
    const secret = randomBytes(32).toString('hex');
    const e = await store.createNodeEnrollment({ version: 1, name: 'n', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] }, 'admin');
    const issued = await store.exchangeNodeEnrollment(e.id, secret);
    const session = await store.startNodeSession(issued.token);
    await store.submitNodeTask({
      target_node_id: issued.node_id, task_id: 't-usage',
      node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } },
    });
    const leased = await store.pollNodeJob(issued.token, session.session_id, 0);
    const usage = { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 8000, total_cost_usd: 0.0234, backend: 'claude', model: 'claude-sonnet-4' };
    const fin = await store.finishNodeJob(issued.token, session.session_id, leased.id, leased.lease_token, 'done', 'human text', { usage });
    expect(fin.error).toBeUndefined();
    const tu = await store.taskUsage('t-usage');
    expect(tu.jobs_with_usage).toBe(1);
    expect(tu.input_tokens).toBe(1200);
    expect(tu.output_tokens).toBe(340);
    expect(tu.cost_usd).toBeCloseTo(0.0234);
    expect(tu.models).toContain('claude-sonnet-4');
    expect(tu.cache_read_input_tokens).toBe(8000);
    await store.close();
  });
});
