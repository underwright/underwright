import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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
  it('gh-795: a node ceiling below the spec budget refuses pre-launch instead of killing mid-job', async () => {
    const { reg, cfg } = setup();
    cfg.scripts = { nap: { executable: node, args: ['-e', 'console.log("ran")'] } } as any;
    (cfg as any).timeoutMs = 600_000;            // operator ceiling 10m
    (cfg as any).specTimeoutSeconds = 7200;      // dispatch budget L = 2h
    const t0 = Date.now();
    const refused = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'nap' }));
    expect(refused.status).toBe('failed');
    expect(refused.result).toMatch(/refused: node timeout ceiling 600000ms is below job spec budget 7200000ms/);
    expect(refused.metadata).toMatchObject({ outcome_reason: 'env_broken', timeout_ms: 600_000, spec_timeout_ms: 7_200_000 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(refused.result).not.toContain("ran\n");
    // Ceiling at/above spec: job runs under the spec budget.
    (cfg as any).timeoutMs = 14_400_000;
    const ok = await reg().execute(task('run-script', { workspace_id: 'w1', script: 'nap' }));
    expect(ok.status).toBe('done');
  });
  it('gh-799/gh-457: seat env pointing at a missing CODEX_HOME is refused before spawn', async () => {
    const { reg } = setup();
    const t: NodeTask = {
      id: 't-env', type: 'launch-agent',
      params: { workspace_id: 'w1', harness: 'echo', prompt: 'hi' },
      worker: { UNDERWRIGHT_TASK_ID: 'gh-env', CODEX_HOME: '/nonexistent/.codex-seat-gmail' },
    };
    const r = await reg().execute(t);
    expect(r.status).toBe('failed');
    expect(r.metadata).toMatchObject({ outcome_reason: 'env_broken' });
    expect(r.result).toMatch(/CODEX_HOME points to "\/nonexistent\/\.codex-seat-gmail", but that path does not exist/);
    // an existing CODEX_HOME launches normally
    const ok = await reg().execute({ ...t, id: 't-env2', worker: { UNDERWRIGHT_TASK_ID: 'gh-env', CODEX_HOME: tmp() } });
    expect(ok.status).toBe('done');
  });
  it('merges the worker server into a tracked .mcp.json without staging it (gh-493, gh-368)', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const ws = tmp();
    execFileSync('git', ['init', '-q', ws]);
    writeFileSync(join(ws, '.mcp.json'), '{ "mcpServers": { "mine": {} } }\n');
    execFileSync('git', ['-C', ws, 'add', '.mcp.json']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tracked mcp']);
    const t: NodeTask = { id: 'job-tracked', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-1', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'c'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.');
    // job proceeds; the tracked file gains the underwright entry alongside the
    // repo's own servers, and skip-worktree keeps the override unstaged
    const merged = JSON.parse(readFileSync(join(r.cwd, '.mcp.json'), 'utf8'));
    expect(merged.mcpServers.mine).toEqual({});
    expect(merged.mcpServers.underwright.url).toBe('http://x/worker/mcp');
    expect(readFileSync(join(r.cwd, '.cursor', 'mcp.json'), 'utf8')).toContain('underwright');
    expect(JSON.parse(readFileSync(join(r.cwd, '.perplexity', 'settings.json'), 'utf8')).mcpServers.underwright.headers.Authorization).toContain('uw_worker_');
    execFileSync('git', ['-C', r.cwd, 'add', '-A']);
    const staged = execFileSync('git', ['-C', r.cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    expect(staged).not.toMatch(/^\.mcp\.json$/m);
    execFileSync('git', ['-C', r.cwd, 'check-ignore', '-q', '.cursor/mcp.json']); // exit 0 = excluded
    // the parent checkout's tracked file is untouched
    expect(readFileSync(join(ws, '.mcp.json'), 'utf8')).toBe('{ "mcpServers": { "mine": {} } }\n');
  });

  it('merges into a tracked .cursor/mcp.json the same way (gh-493, gh-368)', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const ws = tmp();
    execFileSync('git', ['init', '-q', ws]);
    mkdirSync(join(ws, '.cursor'), { recursive: true });
    writeFileSync(join(ws, '.cursor', 'mcp.json'), '{}\n');
    execFileSync('git', ['-C', ws, 'add', '.cursor/mcp.json']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tracked cursor']);
    const t: NodeTask = { id: 'job-t2', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-2', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'd'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.');
    expect(JSON.parse(readFileSync(join(r.cwd, '.cursor', 'mcp.json'), 'utf8')).mcpServers.underwright.url).toBe('http://x/worker/mcp');
    expect(JSON.parse(readFileSync(join(r.cwd, '.mcp.json'), 'utf8')).mcpServers.underwright.url).toBe('http://x/worker/mcp');
    execFileSync('git', ['-C', r.cwd, 'add', '-A']);
    const staged = execFileSync('git', ['-C', r.cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    expect(staged).not.toMatch(/^\.cursor\//m);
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
    // gh-658: absent HOME falls back to os.homedir() (HOME-less daemons still
    // give jobs resolvable credentials); an explicit source HOME is preserved.
    const noHome = sanitizedEnv([], { PATH: '/x', FOO: 'y' });
    expect(noHome).toEqual({ PATH: '/x', HOME: homedir() });
    expect(sanitizedEnv([], { PATH: '/x', HOME: '/h' }).HOME).toBe('/h');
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

describe('gh-447 workspace trust for unattended launches', () => {
  it('sets Kimi workspace trust for only that job process while preserving worker env', async () => {
    const { cfg, policy } = setup();
    cfg.harnesses = {
      kimi: { executable: node, args: ['-e', 'console.log(JSON.stringify({trust:process.env.KIMI_CODE_TRUST_WORKSPACE??null,task:process.env.UNDERWRIGHT_TASK_ID??null}))'] },
      other: { executable: node, args: ['-e', 'console.log(process.env.KIMI_CODE_TRUST_WORKSPACE??"")'] },
    };
    const reg = createExecutorRegistry(policy, cfg);
    const kimiTask = task('launch-agent', { workspace_id: 'w1', harness: 'kimi', prompt: 'PROMPT-XYZ' });
    kimiTask.worker = { UNDERWRIGHT_TASK_ID: 'gh-447', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'a'.repeat(64) };
    const r = await reg.execute(kimiTask);
    expect(r.status).toBe('done');
    expect(JSON.parse(r.result)).toEqual({ trust: '1', task: 'gh-447' });
    const other = await reg.execute(task('launch-agent', { workspace_id: 'w1', harness: 'other', prompt: 'PROMPT-XYZ' }));
    expect(other.result.trim()).toBe('');
  });

  it('gh-778 applies configured harness env to the job, with worker env winning', async () => {
    const { cfg, policy } = setup();
    cfg.harnesses = {
      h: {
        executable: node,
        args: ['-e', 'console.log(JSON.stringify({a:process.env.MY_FLAG??null,b:process.env.UNDERWRIGHT_MCP_URL??null}))'],
        env: { MY_FLAG: 'configured', UNDERWRIGHT_MCP_URL: 'harness-should-lose' },
      },
    };
    const reg = createExecutorRegistry(policy, cfg);
    const t = task('launch-agent', { workspace_id: 'w1', harness: 'h', prompt: 'PROMPT-XYZ' });
    t.worker = { UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'a'.repeat(64) };
    const r = await reg.execute(t);
    expect(r.status).toBe('done');
    expect(JSON.parse(r.result)).toEqual({ a: 'configured', b: 'http://x/worker/mcp' });
  });
});

describe('prepareLaunchDir worker MCP config matrix', () => {
  const gitRepo = async () => {
    const { execFileSync } = await import('node:child_process');
    const ws = tmp();
    execFileSync('git', ['init', '-q', ws]);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i']);
    return { ws, execFileSync };
  };
  const launchTask = (harness: string, taskId = 'gh-368'): NodeTask => ({
    id: 'job-' + harness,
    type: 'launch-agent',
    params: { harness },
    worker: { UNDERWRIGHT_TASK_ID: taskId, UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'a'.repeat(64) },
  });

  it('writes OpenCode config through OPENCODE_CONFIG with env-token indirection', async () => {
    const { ws } = await gitRepo();
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const r = prepareLaunchDir(ws, launchTask('opencode'), '.');
    const env = (r as any).env ?? {};
    expect(env.OPENCODE_CONFIG).toBeTruthy();
    const raw = (await import('node:fs')).readFileSync(env.OPENCODE_CONFIG, 'utf8');
    const cfg = JSON.parse(raw);
    expect(cfg.mcp.underwright).toMatchObject({ type: 'remote', url: 'http://x/worker/mcp', enabled: true, oauth: false });
    expect(cfg.mcp.underwright.headers.Authorization).toBe('Bearer {env:UNDERWRIGHT_TOKEN}');
    expect(raw).not.toContain('uw_worker_');
  });

  it('writes project Codex and Grok MCP config without embedding the worker token', async () => {
    const { ws } = await gitRepo();
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const r = prepareLaunchDir(ws, launchTask('codex'), '.');
    const read = async (rel: string) => (await import('node:fs')).readFileSync(join(r.cwd, rel), 'utf8');
    const codex = await read('.codex/config.toml');
    expect(codex).toContain('[mcp_servers.underwright]');
    expect(codex).toContain('url = "http://x/worker/mcp"');
    expect(codex).toContain('bearer_token_env_var = "UNDERWRIGHT_TOKEN"');
    expect(codex).not.toContain('uw_worker_');
    const grok = await read('.grok/config.toml');
    expect(grok).toContain('[mcp_servers.underwright]');
    expect(grok).toContain('Bearer ${UNDERWRIGHT_TOKEN}');
    expect(grok).not.toContain('uw_worker_');
  });

  it('writes Cline config through CLINE_MCP_SETTINGS_PATH with an embedded token (no env interpolation)', async () => {
    const { ws } = await gitRepo();
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const t = launchTask('cline');
    const r = prepareLaunchDir(ws, t, '.');
    const env = (r as any).env ?? {};
    expect(env.CLINE_MCP_SETTINGS_PATH).toBeTruthy();
    const raw = (await import('node:fs')).readFileSync(env.CLINE_MCP_SETTINGS_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    expect(cfg.mcpServers.underwright).toMatchObject({ type: 'streamableHttp', url: 'http://x/worker/mcp', disabled: false });
    // cline 3.0.74 performs no ${env:...} expansion in settings — the scoped
    // token must be embedded like agy/antigravity
    expect(cfg.mcpServers.underwright.headers.Authorization).toBe('Bearer ' + t.worker!.UNDERWRIGHT_TOKEN);
    expect(raw).not.toContain('${');
  });

  it('gh-778 writes project kilo.jsonc with the worker MCP and env-token indirection', async () => {
    const { ws } = await gitRepo();
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const r = prepareLaunchDir(ws, launchTask('kilo'), '.');
    const fs = await import('node:fs');
    const raw = fs.readFileSync(join(r.cwd, 'kilo.jsonc'), 'utf8');
    const cfg = JSON.parse(raw);
    expect(cfg.mcp.underwright).toMatchObject({ type: 'remote', url: 'http://x/worker/mcp', enabled: true, oauth: false });
    expect(cfg.mcp.underwright.headers.Authorization).toBe('Bearer {env:UNDERWRIGHT_TOKEN}');
    expect(raw).not.toContain('uw_worker_');
  });

  it('preserves pre-existing MCP servers while replacing only the underwright entry', async () => {
    const { ws, execFileSync } = await gitRepo();
    writeFileSync(join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { other: { type: 'http', url: 'http://other' } } }));
    mkdirSync(join(ws, '.codex'), { recursive: true });
    writeFileSync(join(ws, '.codex', 'config.toml'), '[mcp_servers.other]\nurl = "http://other"\n');
    execFileSync('git', ['-C', ws, 'add', '.mcp.json', '.codex/config.toml']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'preexisting mcp']);
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const r = prepareLaunchDir(ws, launchTask('claude'), '.');
    const fs = await import('node:fs');
    const mcp = JSON.parse(fs.readFileSync(join(r.cwd, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.other).toMatchObject({ url: 'http://other' });
    expect(mcp.mcpServers.underwright).toMatchObject({ url: 'http://x/worker/mcp' });
    const codex = fs.readFileSync(join(r.cwd, '.codex', 'config.toml'), 'utf8');
    expect(codex).toContain('[mcp_servers.other]');
    expect(codex).toContain('[mcp_servers.underwright]');
  });

  it('keeps a tracked .mcp.json override out of git add -A', async () => {
    const { ws, execFileSync } = await gitRepo();
    writeFileSync(join(ws, '.mcp.json'), '{"mcpServers":{}}\n');
    execFileSync('git', ['-C', ws, 'add', '.mcp.json']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'mcp']);
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const r = prepareLaunchDir(ws, launchTask('claude'), '.');
    expect(existsSync(join(r.cwd, '.mcp.json'))).toBe(true);
    execFileSync('git', ['-C', r.cwd, 'add', '-A']);
    const staged = execFileSync('git', ['-C', r.cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    expect(staged).not.toMatch(/^\.mcp\.json$/m);
    expect(staged).not.toMatch(/^\.claude\//m);
    expect(staged).not.toMatch(/^\.cursor\//m);
    expect(staged).not.toMatch(/^\.uw\//m);
  });

  it('protects Antigravity raw-token config from git add -A while keeping other configs token-free', async () => {
    const { ws, execFileSync } = await gitRepo();
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const t = launchTask('agy');
    const r = prepareLaunchDir(ws, t, '.');
    const fs = await import('node:fs');
    const secret = t.worker!.UNDERWRIGHT_TOKEN!;
    const agy = fs.readFileSync(join(r.cwd, '.agents', 'mcp_config.json'), 'utf8');
    expect(agy).toContain(secret);
    // cline also embeds the token (no env interpolation in its settings)
    const cline = fs.readFileSync(join(r.cwd, '.uw', 'mcp', 'cline_mcp_settings.json'), 'utf8');
    expect(cline).toContain(secret);
    for (const rel of ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml', '.grok/config.toml', '.kimi-code/mcp.json', '.uw/mcp/opencode.json']) {
      expect(fs.readFileSync(join(r.cwd, rel), 'utf8'), rel).not.toContain(secret);
    }
    execFileSync('git', ['-C', r.cwd, 'add', '-A']);
    const staged = execFileSync('git', ['-C', r.cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    expect(staged).not.toMatch(/^\.agents\//m);
    expect(staged).not.toMatch(/^\.uw\//m);
  });

  it('passes harness-specific MCP config env through launch execution while worker identity still wins', async () => {
    const { cfg, policy } = setup();
    cfg.harnesses = { opencode: { executable: node, args: ['-e', 'console.log(JSON.stringify({c:process.env.OPENCODE_CONFIG,t:process.env.UNDERWRIGHT_TOKEN?"set":"missing"}))'] } };
    const worker = { UNDERWRIGHT_TASK_ID: 'gh-368', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'b'.repeat(64) };
    const r = await createExecutorRegistry(policy, cfg).execute({ ...task('launch-agent', { workspace_id: 'w1', harness: 'opencode', prompt: 'P' }), worker });
    expect(r.status).toBe('done');
    const out = JSON.parse(r.result.trim().split('\n')[0]);
    expect(out.c).toBeTruthy();
    expect(out.t).toBe('set');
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
    expect(mcp.mcpServers.underwright.headers.Authorization).toBe('Bearer ${UNDERWRIGHT_TOKEN}');
    // worktree gitdir excludes the secret-bearing config files
    const gd = execFileSync('git', ['-C', r.cwd, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).trim();
    const excl = (await import('node:fs')).readFileSync(join(resolve(r.cwd, gd), 'info', 'exclude'), 'utf8');
    expect(excl).toContain('.mcp.json');
    execFileSync('git', ['-C', r.cwd, 'check-ignore', '-q', '.mcp.json']); // exit 0 = excluded
    // perplexity loads workspace MCP servers from .perplexity/settings.json
    const pplx = JSON.parse((await import('node:fs')).readFileSync(join(r.cwd, '.perplexity', 'settings.json'), 'utf8'));
    expect(pplx.mcpServers.underwright.url).toBe('http://x/worker/mcp');
    expect(pplx.mcpServers.underwright.headers.Authorization).toBe('Bearer ' + t.worker!.UNDERWRIGHT_TOKEN);
    execFileSync('git', ['-C', r.cwd, 'check-ignore', '-q', '.perplexity/settings.json']);
    // gh-491: copilot loads repo-scoped MCP from .copilot/mcp-config.json and
    // requires a tools allowlist — ["*"] exposes the task-scoped server fully.
    const cop = JSON.parse((await import('node:fs')).readFileSync(join(r.cwd, '.copilot', 'mcp-config.json'), 'utf8'));
    expect(cop.mcpServers.underwright.url).toBe('http://x/worker/mcp');
    expect(cop.mcpServers.underwright.headers.Authorization).toBe('Bearer ' + t.worker!.UNDERWRIGHT_TOKEN);
    expect(cop.mcpServers.underwright.tools).toEqual(['*']);
    execFileSync('git', ['-C', r.cwd, 'check-ignore', '-q', '.copilot/mcp-config.json']);
  });

  it('cuts the worktree from origin/<base>, not the parked parent HEAD (gh-679)', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const g = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    // origin with a develop trunk
    const remote = tmp();
    execFileSync('git', ['init', '-q', '-b', 'develop', remote]);
    writeFileSync(join(remote, 'trunk.txt'), 'base\n');
    g(remote, ['add', 'trunk.txt']);
    g(remote, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
    // workspace clone parked on a foreign branch carrying a poison commit —
    // the Aura incident: the parent checkout's HEAD must never leak into jobs
    const ws = join(tmp(), 'ws');
    execFileSync('git', ['clone', '-q', remote, ws]);
    g(ws, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-q', '-b', 'uw/foreign']);
    writeFileSync(join(ws, 'poison.txt'), 'stale\n');
    g(ws, ['add', 'poison.txt']);
    g(ws, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'foreign']);
    // advance develop on origin after the clone — the job must see the fresh tip
    writeFileSync(join(remote, 'fresh.txt'), 'fresh\n');
    g(remote, ['add', 'fresh.txt']);
    g(remote, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'advance']);
    const t: NodeTask = { id: 'job-remote', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-679', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'e'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.', 'develop');
    expect(r.branch).toBe('uw/gh-679');
    expect(r.base).toMatch(/^origin\/develop@[0-9a-f]+$/);
    expect(r.env?.UNDERWRIGHT_BASE).toBe(r.base);
    expect(r.env?.UNDERWRIGHT_BASE_STALE).toBeUndefined();
    expect(readFileSync(join(r.cwd, 'fresh.txt'), 'utf8')).toBe('fresh\n');   // fetched tip
    expect(existsSync(join(r.cwd, 'poison.txt'))).toBe(false);                 // no parent-HEAD contamination
    expect(g(r.cwd, ['rev-parse', 'HEAD'])).toBe(g(ws, ['rev-parse', 'origin/develop']));
  });

  it('resumes an existing uw/<task> branch instead of recutting it (gh-679)', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const remote = tmp();
    execFileSync('git', ['init', '-q', '-b', 'develop', remote]);
    writeFileSync(join(remote, 'trunk.txt'), 'base\n');
    execFileSync('git', ['-C', remote, 'add', 'trunk.txt']);
    execFileSync('git', ['-C', remote, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
    const ws = join(tmp(), 'ws');
    execFileSync('git', ['clone', '-q', remote, ws]);
    // a prior attempt's branch with its own commit — retry must reattach, not recut
    execFileSync('git', ['-C', ws, 'branch', 'uw/gh-680']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-q', 'uw/gh-680']);
    writeFileSync(join(ws, 'attempt1.txt'), 'wip\n');
    execFileSync('git', ['-C', ws, 'add', 'attempt1.txt']);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'wip']);
    execFileSync('git', ['-C', ws, 'checkout', '-q', 'develop']);
    const t: NodeTask = { id: 'job-resume', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-680', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'f'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.', 'develop');
    expect(r.branch).toBe('uw/gh-680');
    expect(readFileSync(join(r.cwd, 'attempt1.txt'), 'utf8')).toBe('wip\n');   // prior work preserved
    expect(existsSync(join(r.cwd, 'fresh.txt'))).toBe(false);                  // resumed branch, not remote tip
  });

  it('falls back to HEAD when the workspace has no usable remote base', async () => {
    const { execFileSync } = await import('node:child_process');
    const { prepareLaunchDir } = await import('../src/node-executors.js');
    const ws = tmp();
    execFileSync('git', ['init', '-q', ws]);
    execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i']);
    const t: NodeTask = { id: 'job-local', type: 'launch-agent', params: {},
      worker: { UNDERWRIGHT_TASK_ID: 'gh-7', UNDERWRIGHT_MCP_URL: 'http://x/worker/mcp', UNDERWRIGHT_TOKEN: 'uw_worker_' + 'g'.repeat(64) } };
    const r = prepareLaunchDir(ws, t, '.', 'develop');
    expect(r.branch).toBe('uw/gh-7');
    expect(r.base).toBeUndefined();                                            // no origin — nothing to record
  });
});
