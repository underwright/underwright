import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createExecutorRegistry, effectiveTimeoutMs, containedPath, redact, sanitizedEnv, type NodeTask, type NodeTransport } from '../src/node-executors.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'uw-exec-')); dirs.push(d); return d; };
const node = process.execPath;

function setup(over: any = {}) {
  const ws = tmp();
  const cfg = {
    workspaces: { w1: ws },
    harnesses: { echo: { executable: node, args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--'] } },
    installers: { h: { executable: node, args: ['-e', 'console.log("installed")'] } },
    scripts: { env: { executable: node, args: ['-e', 'console.log(JSON.stringify(Object.keys(process.env)), process.cwd())', '--'] } },
    ...over,
  };
  const policy = { allowed_task_types: ['launch-agent', 'provision', 'install-harness', 'run-script'] as any, workspace_ids: ['w1'], repository_ids: [] as string[] };
  return { ws, cfg, policy, reg: (p = policy) => createExecutorRegistry(p, cfg) };
}
const task = (type: any, params: any): NodeTask => ({ id: 't1', type, params });

describe('node executors', () => {
  it('launch-agent passes prompt as literal argv', async () => {
    const { reg } = setup();
    const prompt = '$(touch pwned); `x` && echo hi';
    const r = await reg().execute(task('launch-agent', { workspace_id: 'w1', harness: 'echo', prompt }));
    expect(r.status).toBe('done');
    expect(JSON.parse(r.result.trim().split('\n')[0])).toEqual(['--', prompt].slice(1).length ? expect.arrayContaining([prompt]) : []);
  });
  it('install-harness runs approved installer only', async () => {
    const { reg } = setup();
    expect((await reg().execute(task('install-harness', { harness: 'h' }))).result).toContain('installed');
    const bad = await reg().execute(task('install-harness', { harness: 'evil' }));
    expect(bad.status).toBe('failed'); expect(bad.result).toMatch(/not approved/);
  });
  it('run-script uses sanitized env and contained cwd', async () => {
    const { reg, ws } = setup();
    mkdirSync(join(ws, 'sub'));
    process.env.SECRET_THING = 'leak';
    const r = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'env', cwd: 'sub' }));
    delete process.env.SECRET_THING;
    expect(r.status).toBe('done');
    expect(r.result).not.toContain('SECRET_THING');
    expect(r.result).toContain('sub');
  });
  it('provision clones an approved repository (real git subprocess)', async () => {
    const src = tmp();
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q', src]);
    execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i']);
    const { reg, ws, cfg, policy } = setup();
    cfg.repositories = { r1: src };
    const p = { ...policy, repository_ids: ['r1'] };
    const r = await createExecutorRegistry(p, cfg).execute(task('provision', { workspace_id: 'w1', repository_id: 'r1', dest: 'clone' }));
    expect(r.status).toBe('done');
    expect(existsSync(join(ws, 'clone', '.git'))).toBe(true);
    const denied = await reg(policy).execute(task('provision', { workspace_id: 'w1', repository_id: 'r1', dest: 'x' }));
    expect(denied.result).toMatch(/denied/);
  });
  it('enforces policy: type, workspace, traversal, symlink', async () => {
    const { reg, ws, policy } = setup();
    const only = reg({ ...policy, allowed_task_types: ['install-harness'] });
    expect((await only.execute(task('run-script', { workspace_id: 'w1', script: 'env' }))).result).toMatch(/not allowed/);
    expect((await reg().execute(task('run-script', { workspace_id: 'w2', script: 'env' }))).result).toMatch(/not approved/);
    expect((await reg().execute(task('run-script', { workspace_id: 'w1', script: 'env', cwd: '../..' }))).result).toMatch(/escapes/);
    const outside = tmp(); symlinkSync(outside, join(ws, 'link'));
    expect(() => containedPath(ws, 'link/x')).toThrow(/symlink/);
    expect((await reg().execute(task('run-script', { workspace_id: 'w1', script: 'env', cwd: 'link' }))).status).toBe('failed');
  });
  it('rejects unknown params without shell fallback', async () => {
    const { reg } = setup();
    const r = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'env', command: 'rm -rf /' }));
    expect(r.result).toBe('invalid task parameters');
  });
  it('timeout and abort kill the process group', async () => {
    const { reg, cfg } = setup({ timeoutMs: 300 });
    cfg.scripts = { sleep: { executable: node, args: ['-e', 'setTimeout(()=>{},60000)'] } } as any;
    const t0 = Date.now();
    const r = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'sleep' }));
    expect(r.status).toBe('failed'); expect(r.result).toMatch(/timed out/); expect(Date.now() - t0).toBeLessThan(5000);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    cfg.timeoutMs = 60000;
    expect((await reg().execute(task('run-script', { workspace_id: 'w1', script: 'sleep' }), ac.signal)).result).toMatch(/aborted/);
  });
  it('gh-332: spec timeout_seconds vs config timeoutMs (Math.min interaction)', () => {
    // No spec budget: config, else the 600s default.
    expect(effectiveTimeoutMs(undefined, undefined)).toBe(600_000);
    expect(effectiveTimeoutMs(900_000, undefined)).toBe(900_000);
    // Spec raises past 600s when the node ceiling allows it — the old bug:
    // min(600000, 7200*1000) killed every L task at 600s.
    expect(effectiveTimeoutMs(14_400_000, 7200)).toBe(7_200_000);
    expect(effectiveTimeoutMs(undefined, 7200)).toBe(7_200_000);
    // Config is a ceiling the spec cannot exceed.
    expect(effectiveTimeoutMs(600_000, 7200)).toBe(600_000);
    expect(effectiveTimeoutMs(1_000_000, 60)).toBe(60_000);
    expect(effectiveTimeoutMs(0, 120)).toBe(120_000);            // non-positive config = unset
  });
  it('gh-332: a job outliving the old default survives when configured higher; timeouts are tagged', async () => {
    const { reg, cfg } = setup();
    cfg.scripts = { nap: { executable: node, args: ['-e', 'setTimeout(()=>console.log("finished"),1200)'] } } as any;
    // Spec asks for 3s, node ceiling 5s → job running 1.2s completes.
    cfg.timeoutMs = effectiveTimeoutMs(5000, 3);
    const ok = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'nap' }));
    expect(ok.status).toBe('done'); expect(ok.result).toMatch(/finished/); expect(ok.metadata).toBeUndefined();
    // Ceiling below the job's runtime → killed, and tagged as a timeout.
    cfg.timeoutMs = effectiveTimeoutMs(400, 3);
    const killed = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'nap' }));
    expect(killed.status).toBe('failed');
    expect(killed.metadata?.outcome_reason).toBe('timeout');
    expect(killed.metadata?.timeout_ms).toBe(400);
    // A crash is distinguishable from a timeout.
    cfg.scripts = { crash: { executable: node, args: ['-e', 'process.exit(3)'] } } as any;
    cfg.timeoutMs = 5000;
    const crashed = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'crash' }));
    expect(crashed.status).toBe('failed');
    expect(crashed.metadata).toMatchObject({ outcome_reason: 'exit_nonzero', exit_code: 3 });
  });
  it('runOnce drives a stub transport', async () => {
    const { reg } = setup();
    const finished: any[] = [];
    const queue: NodeTask[] = [task('install-harness', { harness: 'h' })];
    const transport: NodeTransport = {
      poll: async () => queue.shift() ?? null,
      renew: async () => ({ lease_expires: new Date().toISOString() }),
      finish: async (id, o) => { finished.push([id, o.status]); },
    };
    expect(await reg().runOnce(transport)).toBe(true);
    expect(await reg().runOnce(transport)).toBe(false);
    expect(finished).toEqual([['t1', 'done']]);
  });
  it('redacts credentials and filters env', () => {
    expect(redact('Bearer abcdefghijkl token=xyz uw_node_' + 'a'.repeat(64))).not.toMatch(/abcdefghijkl|xyz|aaaaaaaa/);
    expect(Object.keys(sanitizedEnv([], { PATH: '/x', FOO: 'y' }))).toEqual(['PATH']);
  });
});

it('redacts split scoped credentials before output truncation', async () => {
  const secret = 'uw_worker_' + 'a'.repeat(64);
  const cfg = { workspaces: {}, maxOutput: 12, installers: { fixture: { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(secret.slice(0, 35))});setTimeout(()=>process.stdout.write(${JSON.stringify(secret.slice(35))}),30)`] } } };
  const reg = createExecutorRegistry({ allowed_task_types: ['install-harness'], workspace_ids: [] }, cfg);
  const result = await reg.execute(task('install-harness', { harness: 'fixture' }));
  expect(result.result).toBe('[redacted]');
});

it('runOnce aborts its process and refuses stale finish when transport renewal is rejected', async () => {
  const cfg = { workspaces: {}, installers: { fixture: { executable: node, args: ['-e', 'setInterval(()=>{},1000)'] } } };
  const reg = createExecutorRegistry({ allowed_task_types: ['install-harness'], workspace_ids: [] }, cfg);
  let finishes = 0;
  const transport: NodeTransport = {
    poll: async () => ({ ...task('install-harness', { harness: 'fixture' }), lease_expires: new Date(Date.now() + 10000).toISOString() }),
    renew: async () => ({ error: 'lease lost' }),
    finish: async () => { finishes++; },
  };
  await expect(reg.runOnce(transport)).rejects.toThrow('lease lost');
  expect(finishes).toBe(0);
});

it('model flag precedes config args so flag-value pairs stay adjacent to the prompt', async () => {
  const { cfg, policy } = setup();
  // grok-style: `--single` expects its value next; inserting the model flag
  // between it and the prompt (--single -m X <prompt>) orphans the flag.
  cfg.harnesses = { groklike: { executable: '/bin/echo', args: ['--single'] } };
  const r = await createExecutorRegistry(policy, cfg).execute(
    task('launch-agent', { workspace_id: 'w1', harness: 'groklike', prompt: 'PROMPT-XYZ', model: 'grok-4.7', model_flag: '-m' }));
  expect(r.status).toBe('done');
  expect(r.result.trim()).toBe('-m grok-4.7 --single PROMPT-XYZ');
});

describe('gh-247 devin prompt separator', () => {
  /** Stub CLI that echoes its argv, one per line, installed under a chosen name. */
  const stubCli = (name: string) => {
    const exe = join(tmp(), name);
    writeFileSync(exe, '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n');
    chmodSync(exe, 0o755);
    return exe;
  };
  const echoArgv = async (harnesses: any, harness: string, extra: any = {}) => {
    const { cfg, policy } = setup();
    cfg.harnesses = harnesses;
    const r = await createExecutorRegistry(policy, cfg).execute(
      task('launch-agent', { workspace_id: 'w1', harness, prompt: 'PROMPT-XYZ', ...extra }));
    expect(r.status).toBe('done');
    return r.result.trim().split('\n');
  };

  it('separates the prompt from PATH positionals when a native devin CLI has trailing config flags', async () => {
    // Reproduces the failing argv from the issue: flags after --print leave the
    // prompt to be parsed as devin's [PATH]... positional.
    const argv = await echoArgv(
      { 'my-devin': { executable: stubCli('devin'), args: ['--print', '--permission-mode', 'auto'] } },
      'my-devin', { model: 'swe-2-high', model_flag: '--model' });
    expect(argv).toEqual(['--model', 'swe-2-high', '--print', '--permission-mode', 'auto', '--', 'PROMPT-XYZ']);
  });

  it('does not touch omni-carried devin (executable omni)', async () => {
    const argv = await echoArgv(
      { devin: { executable: '/bin/echo', args: ['run', '--harness', 'devin-native', '-p'] } }, 'devin');
    expect(argv.join(' ')).toBe('run --harness devin-native -p PROMPT-XYZ');
  });

  it('honors an explicit per-entry promptSep on any harness', async () => {
    const argv = await echoArgv(
      { odd: { executable: '/bin/echo', args: [], promptSep: '::' } }, 'odd');
    expect(argv.join(' ')).toBe(':: PROMPT-XYZ');
  });
});


describe('gh-404 usage capture', () => {
  it('injects JSON output for native claude and returns human result plus usage metadata', async () => {
    const { cfg, policy } = setup();
    const script = join(tmp(), 'claude');
    writeFileSync(script, '#!/bin/sh\nprintf %s \'{"result":"human answer","total_cost_usd":0.01,"model":"claude-test","usage":{"input_tokens":11,"output_tokens":7,"cache_read_input_tokens":5}}\'\n');
    chmodSync(script, 0o755);
    cfg.harnesses = { claude: { executable: script, args: ['-p', '--dangerously-skip-permissions'] } };
    const r = await createExecutorRegistry(policy, cfg).execute(
      task('launch-agent', { workspace_id: 'w1', harness: 'claude', prompt: 'PROMPT' }));
    expect(r.status).toBe('done');
    expect(r.result).toContain('human answer');
    expect(r.result).not.toContain('total_cost_usd');
    expect(r.metadata?.usage).toMatchObject({ input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 5, cost_usd: 0.01, model: 'claude-test' });
  });

  it('parses the Claude envelope even when display output is truncated small', async () => {
    const { cfg, policy } = setup({ maxOutput: 32 });
    const script = join(tmp(), 'claude');
    const envelope = JSON.stringify({ result: 'x'.repeat(500), total_cost_usd: 0.02, usage: { input_tokens: 20, output_tokens: 8 } });
    writeFileSync(script, `#!/bin/sh
printf %s '${envelope}'
`);
    chmodSync(script, 0o755);
    cfg.harnesses = { claude: { executable: script, args: ['-p'] } };
    const r = await createExecutorRegistry(policy, cfg).execute(
      task('launch-agent', { workspace_id: 'w1', harness: 'claude', prompt: 'PROMPT' }));
    expect(r.status).toBe('done');
    expect(r.result.length).toBeLessThanOrEqual(32);
    expect(r.metadata?.usage).toMatchObject({ input_tokens: 20, output_tokens: 8, cost_usd: 0.02 });
  });

  it('harvests Omnigent session usage through the usage-only session API', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      expect(req.url).toContain('/v1/sessions/conv_test123?');
      expect(req.url).toContain('include_items=false');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ total_cost_usd: 0.33, usage_by_model: { 'model-x': { input_tokens: 30, output_tokens: 9, total_cost_usd: 0.33 } } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    try {
      const { cfg, policy } = setup();
      const script = join(tmp(), 'omni');
      writeFileSync(script, `#!/bin/sh
echo 'Omnigent session: http://127.0.0.1:${port}/c/conv_test123'
`);
      chmodSync(script, 0o755);
      cfg.harnesses = { codex: { executable: script, args: ['run', '--harness', 'codex', '-p'] } };
      const r = await createExecutorRegistry(policy, cfg).execute(
        task('launch-agent', { workspace_id: 'w1', harness: 'codex', prompt: 'PROMPT', model: 'gpt-test', model_flag: '--model' }));
      expect(r.status).toBe('done');
      expect(r.metadata?.omnigent_session_id).toBe('conv_test123');
      expect(r.metadata?.usage).toMatchObject({ backend: 'omnigent', input_tokens: 30, output_tokens: 9, cost_usd: 0.33 });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('correlates an Omnigent job by unique launch workspace when output has no session id', async () => {
    const sid = '4e7471e928794072b184592a334264dc';
    let expectedCwd = '';
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v1/sessions?')) return res.end(JSON.stringify({ object: 'list', data: [
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', workspace: '/other', created_at: 1 },
        { id: sid, workspace: expectedCwd, created_at: Math.floor(Date.now() / 1000) },
      ] }));
      if (req.url?.startsWith(`/v1/sessions/${sid}?`)) return res.end(JSON.stringify({ total_cost_usd: 0.11, usage_by_model: { codex: { input_tokens: 7, output_tokens: 3, total_tokens: 10, total_cost_usd: 0.11 } } }));
      res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    try {
      const { cfg, policy } = setup();
      const script = join(tmp(), 'omni');
      writeFileSync(script, '#!/bin/sh\nexit 0\n');
      chmodSync(script, 0o755);
      cfg.harnesses = { codex: { executable: script, args: ['run', '--server', `http://127.0.0.1:${port}`, '--harness', 'codex', '-p'] } };
      const t = task('launch-agent', { workspace_id: 'w1', harness: 'codex', prompt: 'PROMPT' });
      const { planTask } = await import('../src/node-executors.js');
      expectedCwd = planTask(t, policy, cfg).cwd ?? '';
      const r = await createExecutorRegistry(policy, cfg).execute(t);
      expect(r.status).toBe('done');
      expect(r.metadata?.omnigent_session_id).toBe(sid);
      expect(r.metadata?.usage).toMatchObject({ backend: 'omnigent', input_tokens: 7, output_tokens: 3, cost_usd: 0.11 });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('adds --output-format json to a native claude invocation only once', async () => {
    const { cfg, policy } = setup();
    cfg.harnesses = { claude: { executable: '/bin/echo', args: ['-p'] } };
    const { planTask } = await import('../src/node-executors.js');
    const plan = planTask(task('launch-agent', { workspace_id: 'w1', harness: 'claude', prompt: 'PROMPT' }), policy, cfg);
    expect(plan.args.slice(0, 4)).toEqual(['--output-format', 'json', '-p', 'PROMPT']);
    cfg.harnesses.claude.args = ['--output-format=json', '-p'];
    const equalsForm = planTask(task('launch-agent', { workspace_id: 'w1', harness: 'claude', prompt: 'PROMPT' }), policy, cfg);
    expect(equalsForm.args.filter(a => a === '--output-format' || a.startsWith('--output-format='))).toHaveLength(1);
    cfg.harnesses.claude.args = ['--output-format', 'json', '-p'];
    const splitForm = planTask(task('launch-agent', { workspace_id: 'w1', harness: 'claude', prompt: 'PROMPT' }), policy, cfg);
    expect(splitForm.args.filter(a => a === '--output-format' || a.startsWith('--output-format='))).toHaveLength(1);
  });
});


describe('prepareLaunchDir', () => {
  it('creates a git worktree on a task branch and writes worker MCP config', async () => {
    const { execFileSync } = await import('node:child_process');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const ws = tmp();
    execFileSync('git', ['init', '-q', ws]);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i']);
    const t: NodeTask = { id: 'job-abc123', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-42', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'a'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.');
    expect(r.branch).toBe('uw/gh-42');
    expect(r.cwd).toContain('.uw');
    expect(existsSync(join(r.cwd, '.mcp.json'))).toBe(true);
    const mcp = JSON.parse((await import('node:fs')).readFileSync(join(r.cwd, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.underwright.url).toBe('http://x/worker/mcp');
    // worktree gitdir excludes the secret-bearing config files
    const gd = execFileSync('git', ['-C', r.cwd, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).trim();
    const excl = (await import('node:fs')).readFileSync(join(resolve(r.cwd, gd), 'info', 'exclude'), 'utf8');
    expect(excl).toContain('.mcp.json');
  });
});
