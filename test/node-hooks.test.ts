import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExecutorRegistry, NODE_TASK_TYPES, type HookSpec, type NodeTask } from '../src/node-executors.js';
import { HOOK_TASK_TYPES, hooksFor, hookTimeoutMs, parseUwResult, redactDeep, runHook, safeHookEnv, preExecOutputSchema } from '../src/node-hooks.js';
import { validateConfig } from '../src/node-config.js';
import { nodeOutcomeReason } from '../src/node-protocol.js';
import { redact } from '../src/node-executors.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'uw-hook-')); dirs.push(d); return d; };
const node = process.execPath;
const TOKEN = 'uw_worker_' + 'a'.repeat(64);

/** A hook is a node script: reads stdin JSON, runs `body` with `input` bound. */
const hook = (id: string, body: string, over: Partial<HookSpec> = {}): HookSpec => ({
  id, executable: node,
  args: ['-e', `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const input=JSON.parse(s);${body}})`],
  ...over,
});
const out = (o: unknown) => `process.stdout.write(${JSON.stringify(JSON.stringify(o))})`;

// Harness echoes argv + selected env so tests can see prompt_append/env.
const harness = { executable: node, args: ['-e', 'console.log(JSON.stringify({argv:process.argv.slice(1),extra:process.env.HOOK_EXTRA??null,tok:process.env.UNDERWRIGHT_TOKEN??null})); console.log("UW-RESULT branch=uw/t1 head=abc123 pr=none tests=ok")', '--'] };
const policy = { allowed_task_types: [...NODE_TASK_TYPES] as any, workspace_ids: ['w1'], repository_ids: [] as string[] };
const worker = { UNDERWRIGHT_TOKEN: TOKEN, UNDERWRIGHT_MCP_URL: 'http://cp/worker/mcp', UNDERWRIGHT_TASK_ID: 'local-1', UNDERWRIGHT_AGENT_ID: 'a@h', UNDERWRIGHT_JOB_ID: 'job-1', UNDERWRIGHT_ATTEMPT_ID: 'att-1', UNDERWRIGHT_SPEC_REF: 'https://example.org/issues/1' };
const launch = (prompt = 'do it'): NodeTask => ({ id: 't1', type: 'launch-agent', params: { workspace_id: 'w1', harness: 'h', prompt }, worker });
const reg = (hooks: any, over: any = {}) => createExecutorRegistry(policy, { workspaces: { w1: tmp() }, harnesses: { h: harness }, scripts: { s: { executable: node, args: ['-e', 'console.log("script-ran")'] } }, hooks, ...over });
const firstLine = (r: { result: string }) => JSON.parse(r.result.trim().split('\n')[0]);

describe('node hooks: config locality (ac1)', () => {
  it('node_spec payloads cannot carry hooks — schemas are strict', async () => {
    const r = await reg({}).execute({ ...launch(), params: { workspace_id: 'w1', harness: 'h', prompt: 'x', hooks: { pre_exec: [{ id: 'evil', executable: 'sh' }] } } });
    expect(r.status).toBe('failed');
    expect(r.result).toBe('invalid task parameters');
  });
  it('hook task types mirror NODE_TASK_TYPES (daemon-applied kinds never run hooks)', () => {
    expect([...HOOK_TASK_TYPES]).toEqual(NODE_TASK_TYPES.filter(t => t !== 'configure-node' && t !== 'update'));
  });
  it('defaults to launch-agent only; task_types widens scope', async () => {
    const h = [hook('a', ''), hook('b', '', { task_types: ['run-script'] })];
    expect(hooksFor(h, 'launch-agent').map(x => x.id)).toEqual(['a']);
    expect(hooksFor(h, 'run-script').map(x => x.id)).toEqual(['b']);
    const marker = join(tmp(), 'ran');
    const r = await reg({ pre_exec: [hook('a', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`)] }).execute({ id: 's', type: 'run-script', params: { workspace_id: 'w1', script: 's' } });
    expect(r.result).toContain('script-ran');
    expect(() => readFileSync(marker)).toThrow();
  });
  it('runs with shell:false — metacharacters in args stay literal', async () => {
    const r = await runHook(
      { id: 'lit', executable: node, args: ['-e', 'process.stdout.write(JSON.stringify({metadata:{a:process.argv[1]}}))', '$(echo pwned); `id`'] },
      {}, { env: {}, schema: preExecOutputSchema, redact },
    );
    expect(r.ok && r.output.metadata).toEqual({ a: '$(echo pwned); `id`' });
  });
  it('bounds the timeout', () => {
    expect(hookTimeoutMs({ id: 'x', executable: 'x' })).toBe(10_000);
    expect(hookTimeoutMs({ id: 'x', executable: 'x', timeout_ms: 10 ** 9 })).toBe(120_000);
    expect(hookTimeoutMs({ id: 'x', executable: 'x', timeout_ms: 1 })).toBe(100);
  });
  it('validateConfig checks hooks shape and executables', () => {
    const ws = tmp();
    expect(validateConfig({ workspaces: { w: ws }, hooks: { pre_exec: [{ id: 'ok', executable: node }] } }).ok).toBe(true);
    const bad = validateConfig({ workspaces: { w: ws }, hooks: { pre_exec: [{ id: 'x', executable: '/nope/missing' }, { id: 'x', executable: node }], post_exec: [{ id: 'y' }] } });
    expect(bad.ok).toBe(false);
    expect(bad.issues.filter(i => i.section === 'hooks').length).toBeGreaterThan(0);
    const dup = validateConfig({ workspaces: { w: ws }, hooks: { pre_exec: [{ id: 'x', executable: '/nope/missing' }, { id: 'x', executable: node }] } });
    expect(dup.issues.map(i => i.message).join('\n')).toMatch(/not found[\s\S]*duplicate|duplicate[\s\S]*not found/);
    expect(validateConfig({ workspaces: { w: ws }, hooks: { pre_exec: [{ id: 'x', executable: node, shell: true }] } }).ok).toBe(false);
  });
});

describe('node hooks: pre_exec (ac2)', () => {
  it('receives the job context on stdin and gets sanitized env + worker vars', async () => {
    const dump = join(tmp(), 'in.json');
    process.env.HOOK_SECRET_PARENT = 'leak';
    const r = await reg({ pre_exec: [hook('ctx', `require('fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify({input, env: process.env}))`)] }).execute(launch());
    delete process.env.HOOK_SECRET_PARENT;
    expect(r.status).toBe('done');
    const { input, env } = JSON.parse(readFileSync(dump, 'utf8'));
    expect(input).toMatchObject({ event: 'pre_exec', job_id: 'job-1', attempt_id: 'att-1', task_id: 'local-1', agent_id: 'a@h', workspace_id: 'w1', harness: 'h', spec_ref: 'https://example.org/issues/1' });
    expect(typeof input.cwd).toBe('string');
    expect('branch' in input).toBe(true);
    expect(env.UNDERWRIGHT_TASK_ID).toBe('local-1');
    expect(env.HOOK_SECRET_PARENT).toBeUndefined();
  });
  it('prompt_append extends the launch prompt and env merges safe vars only', async () => {
    const r = await reg({ pre_exec: [
      hook('ctx', out({ prompt_append: 'SPRINT CONTEXT', env: { HOOK_EXTRA: 'yes', UNDERWRIGHT_TOKEN: 'stolen', LD_PRELOAD: '/x.so', PATH: '/evil' } })),
      hook('ctx2', out({ prompt_append: 'MORE' })),
    ] }).execute(launch('base prompt'));
    expect(r.status).toBe('done');
    const seen = firstLine(r);
    expect(seen.argv.at(-1)).toBe('base prompt\n\nSPRINT CONTEXT\n\nMORE');
    expect(seen.extra).toBe('yes');
    expect(seen.tok).toBe('[redacted]');        // still the worker token (redacted in output), not 'stolen'
    expect(r.result).not.toContain('stolen');
    const pre = (r.metadata!.hooks as any).pre_exec;
    expect(pre[0].rejected_env.sort()).toEqual(['LD_PRELOAD', 'PATH', 'UNDERWRIGHT_TOKEN']);
  });
  it('decision: block fails fast with reason and never spawns the harness', async () => {
    const r = await reg({ pre_exec: [hook('lock', out({ decision: 'block', reason: 'issue claimed by other fleet' }))] }).execute(launch());
    expect(r.status).toBe('failed');
    expect(r.result).toBe('blocked by pre_exec hook lock: issue claimed by other fleet');
    expect(r.metadata!.outcome_reason).toBe('hook_blocked');
    expect(nodeOutcomeReason('failed', r.metadata)).toBe('hook_blocked');
  });
  it('decision: skip declines cleanly with a non-quarantining outcome', async () => {
    const { classifyFailure } = await import('../src/provider-health.js');
    const r = await reg({ pre_exec: [hook('s', out({ decision: 'skip', reason: 'outside sprint' }))] }).execute(launch());
    expect(r.status).toBe('failed');
    expect(r.metadata!.outcome_reason).toBe('hook_skipped');
    expect(['auth', 'config']).not.toContain(classifyFailure(r.result));
    expect(r.result).not.toMatch(/UW-RESULT/);
  });
  it('fail_open: a failing hook is recorded and the job proceeds', async () => {
    const r = await reg({ pre_exec: [hook('bad', 'process.exit(3)')] }).execute(launch());
    expect(r.status).toBe('done');
    expect((r.metadata!.hooks as any).pre_exec[0]).toMatchObject({ id: 'bad', ok: false, kind: 'exit_nonzero' });
  });
  it('fail_closed: a failing hook fails the job without running the harness', async () => {
    const r = await reg({ pre_exec: [hook('bad', 'process.exit(3)', { on_error: 'fail_closed' })] }).execute(launch());
    expect(r.status).toBe('failed');
    expect(r.metadata!.outcome_reason).toBe('hook_failed');
    expect(r.result).toMatch(/pre_exec hook bad failed \(fail_closed\): hook bad exited 3/);
    expect(r.result).not.toContain('UW-RESULT');
  });
});

describe('node hooks: post_exec (ac3)', () => {
  it('receives outcome + UW-RESULT and merges redacted metadata into the result', async () => {
    const dump = join(tmp(), 'post.json');
    const r = await reg({ post_exec: [hook('emit', `require('fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify(input)); ${out({ metadata: { sprint_event: 'recorded', note: `token=${TOKEN}`, auth: 'Bearer abcdefghijklmnop', outcome_reason: 'spoofed' } })}`)] }).execute(launch());
    expect(r.status).toBe('done');
    const input = JSON.parse(readFileSync(dump, 'utf8'));
    expect(input).toMatchObject({ event: 'post_exec', status: 'done', exit_code: 0, task_id: 'local-1', uw_result: { branch: 'uw/t1', head: 'abc123', pr: 'none', tests: 'ok' } });
    expect('head_sha' in input && 'branch' in input).toBe(true);
    expect(input.result_tail).toContain('UW-RESULT');
    expect(input.result_tail).not.toContain(TOKEN);
    expect(r.metadata).toMatchObject({ sprint_event: 'recorded', note: 'token=[redacted]', auth: '[redacted]' });
    expect(JSON.stringify(r.metadata)).not.toContain(TOKEN);
  });
  it('executor keys win over hook metadata', async () => {
    const r = await reg({ post_exec: [hook('m', out({ metadata: { outcome_reason: 'spoofed' } }))] }, { harnesses: { h: { executable: node, args: ['-e', 'process.exit(2)', '--'] } } }).execute(launch());
    expect(r.status).toBe('failed');
    expect(r.metadata!.outcome_reason).toBe('exit_nonzero');
  });
  it('oversized hook metadata is dropped to stay under the finish cap', async () => {
    const big = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'x'.repeat(200)]));
    const r = await reg({ post_exec: [hook('big', out({ metadata: big }))] }).execute(launch());
    expect(JSON.stringify(r.metadata).length).toBeLessThanOrEqual(4096);
    expect(r.metadata!.hook_metadata_dropped).toBe(true);
  });
  it('post_exec fail_closed turns a done job failed; fail_open does not', async () => {
    const open = await reg({ post_exec: [hook('p', 'process.stdout.write("not json")')] }).execute(launch());
    expect(open.status).toBe('done');
    expect((open.metadata!.hooks as any).post_exec[0]).toMatchObject({ ok: false, kind: 'malformed' });
    const closed = await reg({ post_exec: [hook('p', 'process.stdout.write("not json")', { on_error: 'fail_closed' })] }).execute(launch());
    expect(closed.status).toBe('failed');
    expect(closed.metadata!.outcome_reason).toBe('hook_failed');
  });
  it('parseUwResult reads the last UW-RESULT line', () => {
    expect(parseUwResult('x\nUW-RESULT branch=a head=1 pr=none tests=3 passed\nUW-RESULT branch=b head=2 pr=https://x/pull/9 tests=ok')).toEqual({ branch: 'b', head: '2', pr: 'https://x/pull/9', tests: 'ok' });
    expect(parseUwResult('no result')).toBeNull();
  });
});

describe('node hooks: runner edge cases (ac4)', () => {
  const run = (spec: HookSpec, signal?: AbortSignal) => runHook(spec, { event: 'pre_exec' }, { env: { PATH: process.env.PATH ?? '' }, schema: preExecOutputSchema, redact, signal });
  it('times out and kills a hung hook', async () => {
    const t0 = Date.now();
    const r = await run(hook('hang', 'setInterval(()=>{},1000)', { timeout_ms: 300 }));
    expect(r).toMatchObject({ ok: false, kind: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(5000);
  });
  it('timeout respects fail_open/fail_closed end-to-end', async () => {
    const open = await reg({ pre_exec: [hook('hang', 'setInterval(()=>{},1000)', { timeout_ms: 200 })] }).execute(launch());
    expect(open.status).toBe('done');
    const closed = await reg({ pre_exec: [hook('hang', 'setInterval(()=>{},1000)', { timeout_ms: 200, on_error: 'fail_closed' })] }).execute(launch());
    expect(closed.status).toBe('failed');
    expect(closed.result).toMatch(/timed out after 200ms/);
  });
  it('malformed stdout: non-JSON, non-object and schema-invalid all fail', async () => {
    expect(await run(hook('a', 'process.stdout.write("{oops")'))).toMatchObject({ ok: false, kind: 'malformed' });
    expect(await run(hook('b', 'process.stdout.write("[1,2]")'))).toMatchObject({ ok: false, kind: 'malformed' });
    expect(await run(hook('c', out({ decision: 'maybe' })))).toMatchObject({ ok: false, kind: 'malformed' });
    expect(await run(hook('d', out({ env: { A: 1 } })))).toMatchObject({ ok: false, kind: 'malformed' });
  });
  it('empty stdout is a no-op allow', async () => {
    expect(await run(hook('e', ''))).toMatchObject({ ok: true, output: {} });
  });
  it('non-zero exit carries a redacted stderr tail', async () => {
    const r = await run(hook('x', `process.stderr.write('failed with Bearer ${'z'.repeat(20)} ${TOKEN}\\n'); process.exit(7)`));
    expect(r).toMatchObject({ ok: false, kind: 'exit_nonzero' });
    if (!r.ok) {
      expect(r.error).toMatch(/exited 7/);
      expect(r.error).not.toContain(TOKEN);
      expect(r.error).not.toContain('z'.repeat(20));
    }
  });
  it('spawn errors are reported, not thrown', async () => {
    expect(await run({ id: 'gone', executable: '/nonexistent/hook' })).toMatchObject({ ok: false, kind: 'spawn_error' });
  });
  it('abort signal kills the hook', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    expect(await run(hook('hang', 'setInterval(()=>{},1000)'), ac.signal)).toMatchObject({ ok: false, kind: 'aborted' });
  });
  it('secret redaction: pre_exec metadata and block reasons are scrubbed', async () => {
    const r = await reg({ pre_exec: [hook('s', out({ decision: 'block', reason: `password=hunter2 ${TOKEN}`, metadata: { [`key ${TOKEN}`]: { nested: [`api_key: abc`] } } }))] }).execute(launch());
    expect(r.result).not.toContain('hunter2');
    expect(r.result).not.toContain(TOKEN);
    const json = JSON.stringify(r.metadata);
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain('abc');
  });
  it('redactDeep keeps JSON valid where string-level redaction would not', () => {
    const v = redactDeep({ a: 'token=xyz"}', n: 1, b: [true, null] }, redact);
    expect(v).toEqual({ a: 'token=[redacted]', n: 1, b: [true, null] });
  });
  it('redactDeep blanks values under secret-named keys', () => {
    const v = redactDeep({ api_key: 'sk-live-abc', Password: 'p', nested: { access_token: 42 }, count: 3, note: 'fine' }, redact);
    expect(v).toEqual({ api_key: '[redacted]', Password: '[redacted]', nested: { access_token: '[redacted]' }, count: 3, note: 'fine' });
  });
  it('safeHookEnv rejects identity, loader and malformed names', () => {
    expect(safeHookEnv({ OK_VAR: '1', NODE_OPTIONS: '--require x', DYLD_INSERT_LIBRARIES: 'x', 'BAD-NAME': 'x', UNDERWRIGHT_MCP_URL: 'x' })).toEqual({
      env: { OK_VAR: '1' }, rejected: ['NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'BAD-NAME', 'UNDERWRIGHT_MCP_URL'],
    });
  });
  it('without hooks config, execution is unchanged', async () => {
    const r = await createExecutorRegistry(policy, { workspaces: { w1: tmp() }, harnesses: { h: harness } }).execute(launch());
    expect(r.status).toBe('done');
    expect(r.metadata).toBeUndefined();
  });
});
