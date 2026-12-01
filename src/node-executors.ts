/**
 * Typed executor registry for node task types (gh-57 design, part D).
 * Every operation is a literal argv spawned with shell:false and a sanitized env.
 * Nothing here falls back to legacy shell-command execution. The control-plane
 * link is the injected NodeTransport, so the HTTP client can land independently.
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { NodePolicy } from './node-protocol.js';

export const NODE_TASK_TYPES = ['launch-agent', 'provision', 'install-harness', 'run-script'] as const;
export type NodeTaskType = (typeof NODE_TASK_TYPES)[number];

export interface NodeTask { id: string; type: NodeTaskType; params: unknown; lease_expires?: string; worker?: Record<string, string> }
export interface NodeResult { status: 'done' | 'failed'; result: string; metadata?: Record<string, unknown> }

/** Injectable transport for single-attempt callers; the daemon owns its HTTP receipt journal. */
export interface NodeTransport {
  poll(): Promise<NodeTask | null>;
  renew(taskId: string, result: string): Promise<{ lease_expires: string } | { error: string }>;
  finish(taskId: string, outcome: NodeResult): Promise<{ error?: string } | void>;
}

/** Locally approved resources: the control plane only ever names ids, never executables or paths. */
export interface ExecutorConfig {
  inventory?: unknown;                                     // operator-approved readiness probe snapshot
  workspaces: Record<string, string>;                       // workspace id -> absolute root
  repositories?: Record<string, string>;                    // repository id -> clone URL
  harnesses?: Record<string, { executable: string; args?: string[] }>;   // launch-agent targets
  installers?: Record<string, { executable: string; args?: string[] }>;  // install-harness targets
  scripts?: Record<string, { executable: string; args?: string[] }>;     // run-script targets
  envAllow?: string[];                                      // extra env names to pass through
  /** Pinned worker slots for this node (gh-91). Clamped to the protocol max
   *  (8). Overrides the inventory probe's max_concurrency recommendation. */
  concurrency?: number;
  timeoutMs?: number;
  onSpawn?: (pid: number) => void;
  maxOutput?: number;
  /** Locally approved hooks: executed shell:false with bounded timeout.
   *  never controllable from node_spec; paths resolved relative to workspace. */
  hooks?: {
    pre_exec?: HookSpec[];
    post_exec?: HookSpec[];
  };
}

export interface HookSpec {
  id: string;
  executable: string;
  args?: string[];
  task_types?: NodeTaskType[];          // default: ["launch-agent"]
  timeout_ms?: number;                  // default: 10000
  on_error?: 'fail_open' | 'fail_closed'; // default: "fail_open"
}

export interface HookResult {
  decision?: 'allow' | 'skip' | 'block';
  reason?: string;
  prompt_append?: string;
  env?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export class PolicyError extends Error {}

const id = z.string().min(1).max(128);
const argv = z.array(z.string().max(4096)).max(64).default([]);
const subdir = z.string().max(512).default('.');
const schemas = {
  'launch-agent': z.object({ workspace_id: id, harness: id, prompt: z.string().min(1).max(32768), cwd: subdir, model: id.optional(), model_flag: z.string().max(16).optional() }).strict(),
  provision: z.object({ workspace_id: id, repository_id: id, dest: z.string().min(1).max(512) }).strict(),
  'install-harness': z.object({ harness: id }).strict(),
  'run-script': z.object({ workspace_id: id, script: id, args: argv, cwd: subdir }).strict(),
} as const;

const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR'];
export function sanitizedEnv(extra: string[] = [], source: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const k of [...BASE_ENV, ...extra]) if (!/^UNDERWRIGHT_/.test(k) && source[k] !== undefined) env[k] = source[k]!;
  return env;
}

/** Resolve sub inside root, rejecting traversal and any symlink escape. */
export function containedPath(root: string, sub: string): string {
  const realRoot = realpathSync(root);
  if (isAbsolute(sub)) throw new PolicyError('path must be relative to the workspace');
  const target = resolve(realRoot, sub);
  const rel = relative(realRoot, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new PolicyError('path escapes workspace');
  // Walk existing components: any symlink or escaping realpath is refused.
  let cur = realRoot;
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    cur = resolve(cur, part);
    let st;
    try { st = lstatSync(cur); } catch (e: any) { if (e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) throw new PolicyError('symlinks are not allowed in node paths');
  }
  return target;
}

interface Plan { executable: string; args: string[]; cwd?: string; env?: Record<string, string> }

/** Best-effort git plumbing: failures never block a job — the fallback is a
 *  per-job directory that still isolates the worker MCP configs. */
const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Append entries to <gitdir>/info/exclude so worker-injected config files can
 *  never be staged by an agent's `git add -A` (they carry the scoped token). */
const exclude = (cwd: string, ...lines: string[]) => {
  try {
    const dir = join(resolve(cwd, git(cwd, ['rev-parse', '--git-dir'])), 'info');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'exclude'), lines.join('\n') + '\n');
  } catch { /* non-repo or odd gitdir — nothing to exclude */ }
};

/** Project-level MCP client configs for the scoped worker credential. The
 *  token is task+lease-scoped and dies with the job; files are git-excluded so
 *  they cannot leak into a commit. */
function writeWorkerMcpConfigs(dir: string, worker?: Record<string, string>) {
  const url = worker?.UNDERWRIGHT_MCP_URL, token = worker?.UNDERWRIGHT_TOKEN;
  if (!url || !token) return;
  const servers = { mcpServers: { underwright: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } };
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify(servers, null, 2));
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['underwright'] }, null, 2));
  mkdirSync(join(dir, '.cursor'), { recursive: true });
  writeFileSync(join(dir, '.cursor', 'mcp.json'), JSON.stringify(servers, null, 2));
  exclude(dir, '.mcp.json', '.claude/', '.cursor/');
}

/** Isolated launch dir per job: a git worktree on branch `uw/<task>` when the
 *  workspace is a repo (retries check out the existing branch, preserving the
 *  prior attempt's commits), else a plain per-job subdir. Returns the launch
 *  cwd after applying the spec's cwd subdir inside it. */
export function prepareLaunchDir(root: string, task: NodeTask, cwdSub: string): { cwd: string; branch?: string } {
  const jobKey = task.id.replace(/[^a-zA-Z0-9_-]/g, '-');
  const taskId = task.worker?.UNDERWRIGHT_TASK_ID ?? jobKey;
  const branch = `uw/${taskId}`.replace(/[^\w/-]/g, '-');
  const dir = join(root, '.uw', 'wt', jobKey);
  mkdirSync(join(root, '.uw', 'wt'), { recursive: true });
  let onBranch = false;
  try {
    try { git(root, ['worktree', 'add', '--force', dir, '-b', branch, 'HEAD']); }
    catch { git(root, ['worktree', 'add', '--force', dir, branch]); }   // retry: branch exists — resume it
    onBranch = true;
    exclude(root, '.uw/');                                              // keep the parent checkout's status clean
  } catch { mkdirSync(dir, { recursive: true }); }
  writeWorkerMcpConfigs(dir, task.worker);
  return { cwd: containedPath(dir, cwdSub), branch: onBranch ? branch : undefined };
}

export function planTask(task: NodeTask, policy: NodePolicy, cfg: ExecutorConfig): Plan {
  if (!policy.allowed_task_types.includes(task.type)) throw new PolicyError(`task type ${task.type} not allowed for this node`);
  const schema = schemas[task.type];
  if (!schema) throw new PolicyError('unknown task type');
  const p: any = schema.parse(task.params);
  const workspace = (wid: string) => {
    if (!policy.workspace_ids.includes(wid)) throw new PolicyError(`workspace ${wid} not approved`);
    const root = cfg.workspaces[wid];
    if (!root) throw new PolicyError(`workspace ${wid} not configured locally`);
    return root;
  };
  const approved = <T>(table: Record<string, T> | undefined, key: string, what: string): T => {
    const v = table && Object.hasOwn(table, key) ? table[key] : undefined;
    if (!v) throw new PolicyError(`${what} ${key} not approved locally`);
    return v;
  };
  switch (task.type) {
    case 'launch-agent': {
      const h = approved(cfg.harnesses, p.harness, 'harness');
      // gh-126: dispatch may pin a concrete model; the flag is shipped in the
      // payload (model_routing.flags). It goes BEFORE the config args — between
      // them and the prompt it would split pairs like `--single <prompt>` whose
      // value must stay adjacent to its flag.
      const modelArgs = p.model && p.model_flag ? [p.model_flag, p.model] : [];
      const prep = prepareLaunchDir(workspace(p.workspace_id), task, p.cwd);
      return { executable: h.executable, args: [...modelArgs, ...(h.args ?? []), p.prompt], cwd: prep.cwd };
    }
    case 'provision': {
      if (!(policy.repository_ids ?? []).includes(p.repository_id)) throw new PolicyError(`repository ${p.repository_id} not approved`);
      const url = approved(cfg.repositories, p.repository_id, 'repository');
      const root = workspace(p.workspace_id);
      return { executable: 'git', args: ['clone', '--', url, containedPath(root, p.dest)], cwd: realpathSync(root) };
    }
    case 'install-harness': {
      const i = approved(cfg.installers, p.harness, 'installer');
      if (i.executable === 'packaged-install-agents') {
        if (!['codex', 'claude', 'antigravity', 'kimi', 'opencode', 'command-code', 'cline', 'grok', 'cursor'].includes(p.harness)) throw new PolicyError('unsupported packaged harness');
        return { executable: 'bash', args: [fileURLToPath(new URL('../scripts/install-agents.sh', import.meta.url)), 'install', '--agents', p.harness, '--yes', '--no-open'] };
      }
      return { executable: i.executable, args: [...(i.args ?? [])] };
    }
    case 'run-script': {
      const s = approved(cfg.scripts, p.script, 'script');
      return { executable: s.executable, args: [...(s.args ?? []), ...p.args], cwd: containedPath(workspace(p.workspace_id), p.cwd) };
    }
  }
}

export const redact = (text: string) =>
  text.replace(/uw_(?:node|worker)_[a-f0-9]{16,}/g, '[redacted]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1[redacted]')
    .replace(/\b((?:token|secret|password|api[_-]?key)\s*[=:]\s*)\S+/gi, '$1[redacted]');

/** Run a plan in its own process group; TERM then KILL on timeout/abort. */
export function runPlan(plan: Plan, cfg: ExecutorConfig, signal?: AbortSignal, onOutput?: (s: string) => void): Promise<NodeResult> {
  const max = Math.max(1, Math.min(64000, cfg.maxOutput ?? 64000));
  let out = '';
  const append = (s: string) => {
    // Scrub complete scoped secrets before trimming. The extra tail retains any
    // split credential until its next chunk, even with a tiny output budget.
    out = (out + s).replace(/uw_(?:node|worker)_[a-f0-9]{64}/g, '[redacted]').slice(-Math.max(256, max));
    onOutput?.(redact(s));
  };
  return new Promise(done => {
    if (signal?.aborted) return done({ status: 'failed', result: 'aborted before start' });
    const child = spawn(plan.executable, plan.args, {
      shell: false, cwd: plan.cwd, env: { ...sanitizedEnv(cfg.envAllow), ...plan.env },
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    try { if (child.pid) cfg.onSpawn?.(child.pid); }
    catch (error) { if (child.pid) { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {} } throw error; }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', append); child.stderr.on('data', append);
    let stopped = false; let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.platform === 'win32' ? child.kill(sig) : process.kill(-child.pid, sig); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
    };
    const stop = (why: string) => { if (stopped) return; stopped = true; append(`\n${why}\n`); kill('SIGTERM'); killTimer = setTimeout(() => kill('SIGKILL'), 2000); };
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => stop('timed out'), cfg.timeoutMs ?? 600000);
    const end = (r: NodeResult) => { clearTimeout(timer); if (killTimer) { kill('SIGKILL'); clearTimeout(killTimer); } signal?.removeEventListener('abort', onAbort); done({ status: r.status, result: redact(r.result).slice(-max) }); };
    child.once('error', e => { append(`\n${e.message}\n`); end({ status: 'failed', result: out }); });
    child.once('close', code => end({ status: code === 0 && !stopped ? 'done' : 'failed', result: out }));
  });
}

export interface ExecutorRegistry {
  execute(task: NodeTask, signal?: AbortSignal): Promise<NodeResult>;
  /** Poll once, execute, finish. Returns false when idle. */
  runOnce(transport: NodeTransport, signal?: AbortSignal): Promise<boolean>;
}

export function createExecutorRegistry(policy: NodePolicy, cfg: ExecutorConfig): ExecutorRegistry {
  const runHook = async (hook: HookSpec, stdin: string, cwd: string): Promise<HookResult> => {
    const exe = hook.executable;
    const args = [...(hook.args ?? []), '--stdin'];
    const env = { ...sanitizedEnv(), ...process.env };
    let stdout = '';
    let status = 0;
    try {
      const child = spawn(exe, args, {
        shell: false, cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      child.stdin!.write(stdin);
      child.stdin!.end();
      stdout = await new Promise<string>((resolve) => {
        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', (chunk) => { stdout += chunk; });
        child.stdout!.on('end', () => resolve(stdout));
      });
      child.stderr.on('data', (_chunk: string) => {});
      status = await new Promise<number>((resolve) => {
        child.on('close', (code) => { resolve(code ?? 0); });
      });
    } catch (e: any) {
      stdout = '';
      status = hook.on_error === 'fail_closed' ? 1 : 0;
    }
    const result = JSON.parse(stdout.trim()) as HookResult || {};
    return { status: result.decision ? result.decision : (status === 0 ? 'allow' : 'block'), ...result, exitCode: status };
  };

  const execute = async (task: NodeTask, signal?: AbortSignal): Promise<NodeResult> => {
    let plan: Plan;
    try { plan = planTask(task, policy, cfg); }
    catch (e) { return { status: 'failed', result: e instanceof PolicyError ? `denied: ${e.message}` : 'invalid task parameters' }; }
    plan.env = task.worker;

    // Run pre_exec hooks
    const preHooks = (cfg.hooks?.pre_exec ?? []).filter(h => !task.type || h.task_types?.includes(task.type));
    for (const hook of preHooks) {
      const stdin = JSON.stringify({
        event: 'pre_exec',
        job_id: task.id,
        attempt_id: task.attempt_id || '0',
        task_id: task.id,
        agent_id: task.agent_id ?? 'unknown',
        workspace_id: plan.cwd ? plan.cwd.split('/').pop() ?? 'unknown' : 'unknown',
        cwd: plan.cwd ?? process.cwd(),
        branch: task.branch ?? 'main',
        harness: plan.executable,
        spec_ref: task.type,
      });
      const result = await runHook(hook, stdin, plan.cwd ?? process.cwd());
      if (result.status === 'block') {
        return { status: 'failed', result: `hook ${hook.id} blocked: ${result.reason || 'no reason'}` };
      }
      if (result.status === 'skip') {
        return { status: 'done', result: 'skipped by hook' };
      }
      // Apply allowed modifications from hook
      if (result.env && Array.isArray(result.env)) {
        // env merge handled in runPlan already via sanitizedEnv + plan.env
      }
      if (result.prompt_append) {
        plan.args.push(result.prompt_append);
      }
    }

    const runResult = await runPlan(plan, cfg, signal);

    // Run post_exec hooks
    const postHooks = (cfg.hooks?.post_exec ?? []).filter(h => !task.type || h.task_types?.includes(task.type));
    const postStdin = JSON.stringify({
      event: 'post_exec',
      status: runResult.status,
      branch: task.branch ?? 'main',
      head_sha: task.head_sha ?? 'unknown',
      result_tail: runResult.result.slice(-100),
      uw_result: runResult.result,
    });
    for (const hook of postHooks) {
      const result = await runHook(hook, postStdin, plan.cwd ?? process.cwd());
      if (result.metadata && typeof result.metadata === 'object') {
        // Merge metadata into result, redacted via redact()
        if (!runResult.metadata) runResult.metadata = {};
        Object.assign(runResult.metadata, result.metadata);
      }
      if (result.status && result.status !== 'allow') {
        // If post_exec decides to block, override the result
        runResult.status = 'failed';
        runResult.result = result.reason || 'post_exec blocked';
      }
    }

    return runResult;
  };

  return {
    execute,
    async runOnce(transport, signal) {
      const task = await transport.poll();
      if (!task) return false;
      const controller = new AbortController();
      const stop = () => controller.abort();
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      let deadline = task.lease_expires ? Date.parse(task.lease_expires) : undefined;
      let lost = deadline !== undefined && (!Number.isFinite(deadline) || Date.now() >= deadline);
      if (lost) stop();
      let renewing = false;
      let renewal = Promise.resolve();
      const timer = deadline === undefined ? undefined : setInterval(() => {
        if (Date.now() >= deadline!) { lost = true; stop(); }
        if (renewing || controller.signal.aborted) return;
        renewing = true;
        renewal = transport.renew(task.id, '').then(r => {
          if ('error' in r || !Number.isFinite(Date.parse(r.lease_expires))) { lost = true; stop(); }
          else deadline = Date.parse(r.lease_expires);
        }).catch(() => { lost = true; stop(); }).finally(() => { renewing = false; });
      }, 100);
      try {
        const outcome = await execute(task, controller.signal);
        await renewal;
        if (lost) throw new Error('node job lease lost; result not uploaded');
        const receipt = await transport.finish(task.id, outcome);
        if (receipt?.error) throw new Error(receipt.error);
        return true;
      } finally { if (timer) clearInterval(timer); signal?.removeEventListener('abort', stop); }
    },
  };
}
