/**
 * gh-327: locally approved pre_exec / post_exec hooks for node jobs.
 *
 * Hooks live only in the operator's local ExecutorConfig — the control plane
 * never names an executable, args, or hook id (ADR-0011). Each hook is a
 * literal argv spawned with shell:false, a sanitized env plus the job's
 * UNDERWRIGHT_* worker vars, and a bounded timeout. It reads one JSON object
 * on stdin and may print one JSON object on stdout. Everything it returns is
 * redacted before it can reach the control plane.
 */
import { spawn } from 'node:child_process';
import { z } from 'zod';
// NODE_TASK_TYPES minus the daemon-applied kinds (node-executors imports this
// module, so importing back would form a cycle; a test pins the two together).
// configure-node and update are applied in-process by the daemon and never
// run hooks.
export const HOOK_TASK_TYPES = ['launch-agent', 'provision', 'install-harness', 'run-script'] as const;
type NodeTaskType = (typeof HOOK_TASK_TYPES)[number];

export type HookOnError = 'fail_open' | 'fail_closed';
export interface HookSpec {
  id: string;
  executable: string;
  args?: string[];
  /** Task types the hook runs for. Default: ["launch-agent"]. */
  task_types?: NodeTaskType[];
  /** Wall-clock budget. Default 10000ms, clamped to [100, 120000]. */
  timeout_ms?: number;
  /** What a hook failure (spawn error, timeout, non-zero exit, malformed
   *  stdout) does to the job. Default: fail_open (logged, job proceeds). */
  on_error?: HookOnError;
}
export interface ExecutorHooks { pre_exec?: HookSpec[]; post_exec?: HookSpec[] }

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 120_000;
const MAX_STDOUT = 256 * 1024;
const MAX_STDERR_TAIL = 2000;

export const hookSpecSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  executable: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(64).optional(),
  task_types: z.array(z.enum(HOOK_TASK_TYPES)).min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
  on_error: z.enum(['fail_open', 'fail_closed']).optional(),
}).strict();
export const executorHooksSchema = z.object({
  pre_exec: z.array(hookSpecSchema).max(16).optional(),
  post_exec: z.array(hookSpecSchema).max(16).optional(),
}).strict();

const preOutputSchema = z.object({
  decision: z.enum(['allow', 'skip', 'block']).optional(),
  reason: z.string().max(2000).optional(),
  prompt_append: z.string().max(16384).optional(),
  env: z.record(z.string(), z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
const postOutputSchema = z.object({ metadata: z.record(z.string(), z.unknown()).optional() }).passthrough();
export type PreExecOutput = z.infer<typeof preOutputSchema>;
export type PostExecOutput = z.infer<typeof postOutputSchema>;

/** Hooks that apply to a task type (default scope: launch-agent only). */
export const hooksFor = (hooks: HookSpec[] | undefined, type: string): HookSpec[] =>
  (hooks ?? []).filter(h => (h.task_types?.length ? h.task_types : ['launch-agent'] as string[]).includes(type));

export const hookTimeoutMs = (h: HookSpec) =>
  Math.max(100, Math.min(MAX_HOOK_TIMEOUT_MS, Number.isFinite(h.timeout_ms) && (h.timeout_ms as number) > 0 ? h.timeout_ms as number : DEFAULT_HOOK_TIMEOUT_MS));

/** Env names a hook may never inject into the harness: worker identity and
 *  credentials, and loader/interpreter knobs that change what actually runs. */
const UNSAFE_ENV = /^(UNDERWRIGHT_|LD_|DYLD_)|^(PATH|HOME|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|BASH_ENV|ENV|SHELL|IFS|PERL5LIB|PERL5OPT|RUBYOPT|GIT_SSH|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)$/;
export function safeHookEnv(env: Record<string, string> | undefined): { env: Record<string, string>; rejected: string[] } {
  const out: Record<string, string> = {}; const rejected: string[] = [];
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || UNSAFE_ENV.test(k) || typeof v !== 'string' || v.length > 4096 || v.includes('\0')) rejected.push(k.slice(0, 64));
    else out[k] = v;
  }
  return { env: out, rejected };
}

/** Redact every string (keys and values) in a JSON-like value. Applied per
 *  string, never to serialized JSON — `token=\S+` would eat the closing quote. */
const SECRET_KEY = /(token|secret|passw(or)?d|api[_-]?key|credential|auth(orization)?|private[_-]?key|cookie|session)/i;

export function redactDeep(value: unknown, redact: (s: string) => string, depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return redact(value).slice(0, 8192);
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactDeep(v, redact, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    // A secret under a secret-named key carries no `key=` prefix in its own
    // string, so string-level redact() would miss it: blank the whole value.
    for (const [k, v] of Object.entries(value).slice(0, 100))
      out[redact(k)] = SECRET_KEY.test(k) && v != null && typeof v !== 'object' ? '[redacted]' : redactDeep(v, redact, depth + 1);
    return out;
  }
  return typeof value === 'number' || typeof value === 'boolean' || value === null ? value : undefined;
}

/** Parse the session's trailing `UW-RESULT k=v …` line, if any. */
export function parseUwResult(text: string): Record<string, string> | null {
  const lines = (text ?? '').split('\n').filter(l => /\bUW-RESULT\b/.test(l));
  const line = lines.pop();
  if (!line) return null;
  const out: Record<string, string> = {};
  for (const m of line.slice(line.indexOf('UW-RESULT') + 9).matchAll(/([A-Za-z_][\w-]*)=(\S+)/g)) out[m[1]] = m[2];
  return out;
}

export type HookRun<T> = { ok: true; output: T; elapsed_ms: number } | { ok: false; error: string; kind: 'timeout' | 'exit_nonzero' | 'spawn_error' | 'malformed' | 'aborted'; elapsed_ms: number };

/** Spawn one hook: JSON on stdin, JSON (or nothing) on stdout. Empty stdout
 *  is a no-op `{}`; anything else that is not a JSON object is malformed. */
export function runHook<T>(
  spec: HookSpec,
  input: Record<string, unknown>,
  opts: { cwd?: string; env: Record<string, string>; schema: z.ZodType<T>; redact: (s: string) => string; signal?: AbortSignal },
): Promise<HookRun<T>> {
  const timeoutMs = hookTimeoutMs(spec);
  const t0 = Date.now();
  return new Promise(done => {
    let settled = false;
    const finish = (r: HookRun<T>) => { if (!settled) { settled = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); done(r); } };
    const fail = (kind: Exclude<HookRun<T>, { ok: true }>['kind'], error: string) =>
      finish({ ok: false, kind, error: opts.redact(error).slice(0, 2000), elapsed_ms: Date.now() - t0 });
    if (opts.signal?.aborted) return fail('aborted', 'aborted before start');
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.executable, spec.args ?? [], {
        shell: false, cwd: opts.cwd, env: opts.env,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e: any) { return fail('spawn_error', e?.message ?? String(e)); }
    const kill = () => {
      if (!child.pid) return;
      try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    let stopped: 'timeout' | 'aborted' | undefined;
    const timer = setTimeout(() => { stopped = 'timeout'; kill(); }, timeoutMs);
    const onAbort = () => { stopped = 'aborted'; kill(); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let stdout = ''; let stderr = ''; let overflow = false;
    child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (s: string) => { if (stdout.length + s.length > MAX_STDOUT) { overflow = true; kill(); } else stdout += s; });
    child.stderr!.on('data', (s: string) => { stderr = (stderr + s).slice(-MAX_STDERR_TAIL); });
    child.stdin!.on('error', () => { /* hook closed stdin early — judged by exit/stdout */ });
    child.stdin!.end(JSON.stringify(input));
    child.once('error', e => fail('spawn_error', e.message));
    child.once('close', (code, sig) => {
      if (stopped === 'timeout') return fail('timeout', `hook ${spec.id} timed out after ${timeoutMs}ms`);
      if (stopped === 'aborted') return fail('aborted', `hook ${spec.id} aborted`);
      if (overflow) return fail('malformed', `hook ${spec.id} stdout exceeded ${MAX_STDOUT} bytes`);
      if (code !== 0) return fail('exit_nonzero', `hook ${spec.id} exited ${code ?? sig}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`);
      const text = stdout.trim();
      let parsed: unknown = {};
      if (text) {
        try { parsed = JSON.parse(text); } catch { return fail('malformed', `hook ${spec.id} stdout is not JSON`); }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('malformed', `hook ${spec.id} stdout is not a JSON object`);
      const r = opts.schema.safeParse(parsed);
      if (!r.success) return fail('malformed', `hook ${spec.id} stdout failed validation: ${r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      finish({ ok: true, output: r.data, elapsed_ms: Date.now() - t0 });
    });
  });
}

export const preExecOutputSchema = preOutputSchema;
export const postExecOutputSchema = postOutputSchema;
