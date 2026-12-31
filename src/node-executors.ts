/**
 * Typed executor registry for node task types (gh-57 design, part D).
 * Every operation is a literal argv spawned with shell:false and a sanitized env.
 * Nothing here falls back to legacy shell-command execution. The control-plane
 * link is the injected NodeTransport, so the HTTP client can land independently.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { NodePolicy } from './node-protocol.js';
import { hooksFor, parseUwResult, postExecOutputSchema, preExecOutputSchema, redactDeep, runHook, safeHookEnv, type ExecutorHooks, type HookSpec } from './node-hooks.js';
import { PACKAGED_INSTALL_HARNESSES } from './harness-registry.js';

export type { ExecutorHooks, HookSpec } from './node-hooks.js';

export const NODE_TASK_TYPES = ['launch-agent', 'provision', 'install-harness', 'run-script', 'configure-node', 'update'] as const;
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
  workspaces: Record<string, string | WorkspaceEntry>;      // workspace id -> absolute root, or {path, base_branch}
  repositories?: Record<string, string>;                    // repository id -> clone URL
  // launch-agent targets. `promptSep` is inserted between the config args and
  // the appended prompt so the prompt can never be parsed as a positional
  // (gh-247: devin's `-p/--print [<PROMPT>]` conflicts with its `[PATH]...`).
  harnesses?: Record<string, { executable: string; args?: string[]; promptSep?: string; env?: Record<string, string> }>;
  installers?: Record<string, { executable: string; args?: string[] }>;  // install-harness targets
  scripts?: Record<string, { executable: string; args?: string[] }>;     // run-script targets
  envAllow?: string[];                                      // extra env names to pass through
  /** Pinned worker slots for this node (gh-91). Clamped to the protocol max
   *  (8). Overrides the inventory probe's max_concurrency recommendation. */
  concurrency?: number;
  /** Operator ceiling (ms) on any single job's runtime; a spec's
   *  timeout_seconds cannot exceed it (gh-332, see effectiveTimeoutMs). */
  timeoutMs?: number;
  /** gh-795: this job's dispatch budget (node_spec.timeout_seconds), set by
   *  the daemon per job. When the operator ceiling would truncate it, the
   *  registry refuses pre-launch instead of killing the job mid-run. */
  specTimeoutSeconds?: number;
  onSpawn?: (pid: number) => void;
  /** gh-802: streaming output callback so the daemon can persist rolling
   *  redacted snapshots on lease renewals. */
  onOutput?: (chunk: string) => void;
  maxOutput?: number;
  /** gh-327: locally approved pre_exec/post_exec hooks. Only the operator's
   *  config names them — node_spec can neither add, select nor parameterize a
   *  hook (ADR-0011). See node-hooks.ts and docs/node-executors.md. */
  hooks?: ExecutorHooks;
  /** gh-151: daemon hook that persists + hot-reloads a validated pushed
   *  config. Absent = this runner cannot apply configure-node. */
  applyConfig?: (plan: ConfigurePlan) => Promise<NodeResult>;
  /** gh-279: daemon hook that applies a validated self-update (the
   *  underwright-pro seam — OSS ships no updater). Absent = this runner
   *  cannot apply update. A result with `metadata.update_applied === true`
   *  asks the daemon to upload the receipt then exit, so the supervisor
   *  restarts it on the new dist and the next attestation closes the loop. */
  applyUpdate?: (plan: UpdatePlan) => Promise<NodeResult>;
}

/** Wire schema for a node-executors.json document (gh-151). Strict: a push
 *  with an unknown top-level key is refused rather than half-understood. */
const entry = z.object({ executable: z.string().min(1).max(4096), args: z.array(z.string().max(4096)).max(64).optional(), env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192)).optional() }).strict();
const table = <T extends z.ZodTypeAny>(v: T) => z.record(z.string().min(1).max(128), v)
  .refine(r => Object.keys(r).length <= 64, { message: 'at most 64 entries' });
/** gh-679: a workspace may declare the base branch job worktrees are cut
 *  from (Aura `develop`, underwright `main`). Plain string entries stay the
 *  common case; the object form adds base_branch. */
const workspaceEntrySchema = z.union([
  z.string().min(1).max(1024).refine(isAbsolute, { message: 'workspace root must be an absolute path' }),
  z.object({
    path: z.string().min(1).max(1024).refine(isAbsolute, { message: 'workspace root must be an absolute path' }),
    base_branch: z.string().min(1).max(128).optional(),
  }).strict(),
]);
export interface WorkspaceEntry { path: string; base_branch?: string }
export const executorConfigSchema = z.object({
  inventory: z.record(z.string(), z.unknown()).optional(),
  workspaces: table(workspaceEntrySchema)
    .refine(r => Object.keys(r).length > 0, { message: 'at least one workspace is required' }),
  repositories: table(z.string().min(1).max(2048)).optional(),
  harnesses: table(entry).optional(),
  installers: table(entry).optional(),
  scripts: table(entry).optional(),
  envAllow: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128)).max(64).optional(),
  concurrency: z.number().int().min(1).max(8).optional(),
  timeoutMs: z.number().int().positive().max(24 * 3600 * 1000).optional(),
  maxOutput: z.number().int().positive().max(64000).optional(),
  prepareHarnesses: z.unknown().optional(),
}).strict();
export type ExecutorConfigDoc = z.output<typeof executorConfigSchema>;

/** Stable content hash of a config document (sorted keys). */
export function configHash(config: unknown): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canon((v as any)[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canon(config))).digest('hex');
}

export interface ConfigurePlan { config: ExecutorConfigDoc; hash: string }

/** gh-279: a validated update request. `version` is the exact release to
 *  install, or null — pull the latest. What "latest" resolves to and how the
 *  dist is swapped is the injected updater's business, never OSS. For a
 *  pinned build the plan also carries the artifact coordinates; the applier
 *  must pass the fetched bytes through verifyPinnedArtifact before swapping. */
export interface UpdatePlan {
  version: string | null;
  artifact_url?: string;
  artifact_sha256?: string;
  artifact_signature?: string;
}

/** gh-279: verify a fetched pinned artifact before swap. Fail-closed: any
 *  mismatch — or a signature the node has no key to check — is a refusal, and
 *  the node keeps running its current dist and keeps serving work. */
export function verifyPinnedArtifact(
  bytes: Buffer,
  expected: { artifact_sha256?: string; artifact_signature?: string },
  signingKey?: string,
): { ok: true } | { ok: false; reason: string } {
  if (expected.artifact_sha256) {
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== expected.artifact_sha256) return { ok: false, reason: `checksum mismatch: expected ${expected.artifact_sha256}, got ${got}` };
  }
  if (expected.artifact_signature) {
    if (!signingKey) return { ok: false, reason: 'signature present but no pin signing key configured on this node' };
    const got = `hmac-sha256:${createHmac('sha256', signingKey).update(bytes).digest('hex')}`;
    const a = Buffer.from(got);
    const b = Buffer.from(expected.artifact_signature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' };
  }
  if (!expected.artifact_sha256 && !expected.artifact_signature)
    return { ok: false, reason: 'pin carries neither checksum nor signature' };
  return { ok: true };
}

/** Zod failure carrying the issue list into the failed receipt. */
export class ConfigValidationError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) { super('config validation failed'); }
}

/** Plan a configure-node push: schema-validate only — nothing is written here.
 *  The policy gate (allow_remote_config) is enforced server-side at submit and
 *  again at lease time; the daemon's session policy can lag a policy update. */
export function planConfigureNode(task: NodeTask): ConfigurePlan {
  if (task.type !== 'configure-node') throw new PolicyError('not a configure-node task');
  const parsed = schemas['configure-node'].safeParse(task.params);
  if (!parsed.success) throw new ConfigValidationError(parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  const config = parsed.data.config;
  return { config, hash: configHash(config) };
}

/** gh-279: plan an update job — schema-validate only, nothing is fetched or
 *  staged here. The policy gate (allow_remote_update) is enforced server-side
 *  at submit and again at lease time. */
export function planUpdateNode(task: NodeTask): UpdatePlan {
  if (task.type !== 'update') throw new PolicyError('not an update task');
  const parsed = schemas['update'].safeParse(task.params);
  if (!parsed.success) throw new ConfigValidationError(parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
  const { artifact_url, artifact_sha256, artifact_signature } = parsed.data;
  return { version: parsed.data.version ?? null, ...(artifact_url ? { artifact_url } : {}), ...(artifact_sha256 ? { artifact_sha256 } : {}), ...(artifact_signature ? { artifact_signature } : {}) };
}

export class PolicyError extends Error {}

/** Executor default when neither node config nor spec names a budget. */
export const DEFAULT_JOB_TIMEOUT_MS = 600_000;

/**
 * gh-332: the wall-clock budget a job actually gets. The spec's
 * `timeout_seconds` (estimate-scaled by dispatch) is the request; the node
 * config's `timeoutMs`, when set, is the operator CEILING the spec cannot
 * exceed (Math.min). With no spec value the config (or 600s default) applies.
 */
export function effectiveTimeoutMs(configTimeoutMs: number | undefined, specTimeoutSeconds: number | undefined): number {
  const ceiling = Number.isFinite(configTimeoutMs) && (configTimeoutMs as number) > 0 ? configTimeoutMs as number : undefined;
  const requested = Number.isFinite(specTimeoutSeconds) && (specTimeoutSeconds as number) > 0 ? (specTimeoutSeconds as number) * 1000 : undefined;
  if (requested === undefined) return ceiling ?? DEFAULT_JOB_TIMEOUT_MS;
  return ceiling === undefined ? requested : Math.min(ceiling, requested);
}

const id = z.string().min(1).max(128);
const argv = z.array(z.string().max(4096)).max(64).default([]);
const subdir = z.string().max(512).default('.');
const schemas = {
  'launch-agent': z.object({ workspace_id: id, harness: id, prompt: z.string().min(1).max(32768), cwd: subdir, model: id.optional(), model_flag: z.string().max(16).optional() }).strict(),
  provision: z.object({ workspace_id: id, repository_id: id, dest: z.string().min(1).max(512) }).strict(),
  'install-harness': z.object({ harness: id }).strict(),
  'run-script': z.object({ workspace_id: id, script: id, args: argv, cwd: subdir }).strict(),
  'configure-node': z.object({ config: z.lazy(() => executorConfigSchema) }).strict(),
  // gh-279: an exact release (semver, optional prerelease) or a dist-tag
  // ("latest", "next", …). Absent = latest. The version is never a URL, path,
  // or arg; a pinned build may additionally name the artifact coordinates the
  // applier fetches and verifies (verifyPinnedArtifact) before swapping.
  'update': z.object({
    version: z.string().regex(/^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|[a-z][a-z0-9-]{0,31})$/).max(64).optional(),
    artifact_url: z.string().url().max(2048).optional(),
    artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    artifact_signature: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/).optional(),
  }).strict(),
} as const;

const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR'];
export function sanitizedEnv(extra: string[] = [], source: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const k of [...BASE_ENV, ...extra]) if (!/^UNDERWRIGHT_/.test(k) && source[k] !== undefined) env[k] = source[k]!;
  // gh-658: a daemon launched without HOME (bare systemd unit, cron, minimal
  // container) would spawn HOME-less jobs — git/gh/npm then cannot find
  // credentials or config. Fall back to the passwd-derived home dir.
  env.HOME ??= homedir();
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

interface Plan {
  executable: string; args: string[]; cwd?: string; env?: Record<string, string>;
  /** Launch context for hooks: where the prompt sits in args, and the job's
   *  workspace/harness/branch (launch-agent only). */
  launch?: { promptIndex: number; workspace_id: string; harness: string; branch?: string; base?: string };
}

/** Best-effort git plumbing: failures never block a job — the fallback is a
 *  per-job directory that still isolates the worker MCP configs. */
const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Append entries to git's info/exclude so worker-injected config files are
 *  not staged by an agent's `git add -A`. In a linked worktree `--git-dir` is
 *  the per-worktree administrative directory, but ignore rules live in the
 *  common git dir; write both so tests can inspect the worktree path while git
 *  actually enforces the common one. */
const exclude = (cwd: string, ...lines: string[]) => {
  try {
    const dirs = new Set<string>();
    for (const flag of ['--git-dir', '--git-common-dir']) {
      try { dirs.add(join(resolve(cwd, git(cwd, ['rev-parse', flag])), 'info')); } catch { /* try the other spelling */ }
    }
    for (const dir of dirs) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'exclude'), lines.join('\n') + '\n');
    }
  } catch { /* non-repo or odd gitdir — nothing to exclude */ }
};

/** info/exclude does not protect a path that is already tracked. Mark generated
 *  overrides skip-worktree in this worktree's index so `git add -A` cannot turn
 *  a job-scoped MCP config into repository content. */
const skipTracked = (cwd: string, ...paths: string[]) => {
  for (const path of paths) {
    try {
      git(cwd, ['ls-files', '--error-unmatch', '--', path]);
      git(cwd, ['update-index', '--skip-worktree', '--', path]);
    } catch { /* untracked or non-repo — info/exclude covers the untracked case */ }
  }
};

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
};
const readJson = (path: string): Record<string, any> => {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
};
/** Merge the generated underwright server into an existing JSON MCP config.
 *  Other servers/settings are operator or repository configuration, not ours
 *  to discard. */
const writeMergedMcpJson = (path: string, server: Record<string, unknown>, topKey = 'mcpServers') => {
  const existing = readJson(path);
  existing[topKey] = { ...(existing[topKey] && typeof existing[topKey] === 'object' ? existing[topKey] : {}), underwright: server };
  writeJson(path, existing);
};
const toml = (value: string) => JSON.stringify(value);
/** Insert or replace one TOML table while preserving unrelated tables. This is
 *  deliberately small: generated config only owns `[mcp_servers.underwright]`. */
const upsertTomlTable = (path: string, table: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true });
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { /* new file */ }
  const lines = text.split('\n');
  const header = `[${table}]`;
  const start = lines.findIndex(l => l.trim() === header);
  const block = `${header}\n${body.trimEnd()}`.split('\n');
  if (start >= 0) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (lines[i].trimStart().startsWith('[')) { end = i; break; }
    lines.splice(start, end - start, ...block);
  } else {
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push(...block, '');
  }
  writeFileSync(path, lines.join('\n'));
};

/** Project-level MCP client configs for the scoped worker credential. Prefer
 *  each harness's environment-variable indirection so the generated file does
 *  not itself become a secret. Antigravity is the exception: its workspace
 *  config currently does not expand env vars in remote headers, so that one
 *  file receives the job-scoped token and is aggressively git-protected. */
export function writeWorkerMcpConfigs(dir: string, worker?: Record<string, string>, harness?: string): { env: Record<string, string> } {
  const url = worker?.UNDERWRIGHT_MCP_URL, token = worker?.UNDERWRIGHT_TOKEN;
  if (!url || !token) return { env: {} };
  const env: Record<string, string> = {};
  const claudeServers = { mcpServers: { underwright: { type: 'http', url, headers: { Authorization: 'Bearer ${UNDERWRIGHT_TOKEN}' } } } };
  writeMergedMcpJson(join(dir, '.mcp.json'), claudeServers.mcpServers.underwright);
  writeJson(join(dir, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['underwright'] });

  // Command Code discovers .cursor/mcp.json before .mcp.json but uses Claude's
  // ${VAR} form rather than Cursor's ${env:VAR}; omit the Cursor shim for it.
  if (harness !== 'command-code' && harness !== 'cmdc') {
    writeMergedMcpJson(join(dir, '.cursor', 'mcp.json'), { url, headers: { Authorization: 'Bearer ${env:UNDERWRIGHT_TOKEN}' } });
  }

  // OpenCode: use its explicit custom-config path rather than overwriting any
  // project opencode.json. `{env:NAME}` is OpenCode's native interpolation.
  const mcpDir = join(dir, '.uw', 'mcp');
  const opencodeConfig = join(mcpDir, 'opencode.json');
  writeJson(opencodeConfig, {
    $schema: 'https://opencode.ai/config.json',
    mcp: { underwright: { type: 'remote', url, enabled: true, oauth: false, headers: { Authorization: 'Bearer {env:UNDERWRIGHT_TOKEN}' } } },
  });
  if (harness === 'opencode') env.OPENCODE_CONFIG = opencodeConfig;

  // Cline CLI honors CLINE_MCP_SETTINGS_PATH but performs NO env interpolation
  // in settings (verified against the 3.0.74 binary: zero `${` sequences) —
  // embed the scoped token like agy/antigravity.
  const clineConfig = join(mcpDir, 'cline_mcp_settings.json');
  writeJson(clineConfig, {
    mcpServers: { underwright: { type: 'streamableHttp', url, headers: { Authorization: `Bearer ${token}` }, disabled: false } },
  });
  if (harness === 'cline') env.CLINE_MCP_SETTINGS_PATH = clineConfig;

  // Codex project config (read for trusted projects) names the bearer env var.
  upsertTomlTable(join(dir, '.codex', 'config.toml'), 'mcp_servers.underwright',
    `url = ${toml(url)}\nbearer_token_env_var = "UNDERWRIGHT_TOKEN"`);

  // Grok project config expands ${VAR} at load time.
  upsertTomlTable(join(dir, '.grok', 'config.toml'), 'mcp_servers.underwright',
    `url = ${toml(url)}\nheaders = { Authorization = "Bearer \${UNDERWRIGHT_TOKEN}" }`);

  // Kimi Code project config uses bearerTokenEnvVar; trust is required for
  // project MCP in headless mode.
  writeMergedMcpJson(join(dir, '.kimi-code', 'mcp.json'), { url, bearerTokenEnvVar: 'UNDERWRIGHT_TOKEN' });
  if (harness === 'kimi') env.KIMI_CODE_TRUST_WORKSPACE = '1';

  // gh-778: codex only reads project .codex/config.toml from trusted projects;
  // a fresh launch dir is untrusted by default. Register it in the daemon
  // user's global config so the worker-MCP table actually loads. Lives here,
  // not in prepareLaunchDir, so the smoke path gets the same treatment.
  if (harness === 'codex') {
    upsertTomlTable(join(homedir(), '.codex', 'config.toml'), `projects.${JSON.stringify(dir)}`, 'trust_level = "trusted"');
  }

  // Kilo (opencode engine) reads project-level kilo.jsonc in the launch cwd —
  // verified against kilo 7.10.0 (`kilo mcp list` surfaces it). Same schema as
  // opencode.json; {env:NAME} interpolation defers the token to runtime.
  writeJson(join(dir, 'kilo.jsonc'), {
    mcp: { underwright: { type: 'remote', url, enabled: true, oauth: false, headers: { Authorization: 'Bearer {env:UNDERWRIGHT_TOKEN}' } } },
  });

  // Antigravity workspace config. No env expansion in remote headers yet, so
  // this is the only generated config containing the scoped token itself.
  if (harness === 'agy' || harness === 'antigravity') {
    writeMergedMcpJson(join(dir, '.agents', 'mcp_config.json'), { serverUrl: url, headers: { Authorization: `Bearer ${token}` }, disabled: false });
  }


  // Perplexity reads workspace MCP servers from .perplexity/settings.json; its
  // folder-trust gate is off by default, so the file loads unattended.
  writeJson(join(dir, '.perplexity', 'settings.json'), { mcpServers: { underwright: { url, headers: { Authorization: `Bearer ${token}` } } } });

  // gh-491: copilot loads repo-scoped MCP servers from .copilot/mcp-config.json;
  // its schema requires a per-server tools allowlist — ["*"] enables all.
  writeJson(join(dir, '.copilot', 'mcp-config.json'), { mcpServers: { underwright: { type: 'http', url, headers: { Authorization: `Bearer ${token}` }, tools: ['*'] } } });
  const files = [
    '.mcp.json', '.claude/settings.local.json', '.cursor/mcp.json',
    '.codex/config.toml', '.grok/config.toml', '.kimi-code/mcp.json',
    '.agents/mcp_config.json', '.uw/mcp/opencode.json', '.uw/mcp/cline_mcp_settings.json', '.perplexity/settings.json', '.copilot/mcp-config.json', 'kilo.jsonc',
  ];
  exclude(dir, '.mcp.json', '.claude/', '.cursor/', '.codex/', '.grok/', '.kimi-code/', '.agents/', '.uw/', '.perplexity/', '.copilot/', 'kilo.jsonc');
  skipTracked(dir, ...files);
  return { env };
}

/** Isolated launch dir per job: a git worktree on branch `uw/<task>` when the
 *  workspace is a repo (retries check out the existing branch, preserving the
 *  prior attempt's commits), else a plain per-job subdir. Returns the launch
 *  cwd after applying the spec's cwd subdir inside it.
 *
 *  gh-679: worktrees are cut from `origin/<base>` after a bounded fetch —
 *  never the parent checkout's HEAD, which may sit on a stale develop or a
 *  foreign uw/* branch and silently infect every spawned job (the Aura
 *  shared-five-stale-commits incident). The resume path (existing uw branch)
 *  is unchanged. baseBranch comes from workspaces.<id>.base_branch; falls
 *  back to origin/HEAD, then develop, then main. */
export function prepareLaunchDir(root: string, task: NodeTask, cwdSub: string, baseBranch?: string): { cwd: string; branch?: string; env?: Record<string, string>; base?: string } {
  const jobKey = task.id.replace(/[^a-zA-Z0-9_-]/g, '-');
  const taskId = task.worker?.UNDERWRIGHT_TASK_ID ?? jobKey;
  const branch = `uw/${taskId}`.replace(/[^\w/-]/g, '-');
  const dir = join(root, '.uw', 'wt', jobKey);
  mkdirSync(join(root, '.uw', 'wt'), { recursive: true });
  const remote = resolveRemoteBase(root, baseBranch);
  let onBranch = false;
  try {
    try {
      if (remote) {
        git(root, ['worktree', 'add', '--force', dir, '-b', branch, remote.ref]);
      } else {
        git(root, ['worktree', 'add', '--force', dir, '-b', branch, 'HEAD']);
      }
    }
    catch { git(root, ['worktree', 'add', '--force', dir, branch]); }   // retry: branch exists — resume it
    onBranch = true;
    exclude(root, '.uw/');                                              // keep the parent checkout's status clean
  } catch { mkdirSync(dir, { recursive: true }); }
  const mcp = writeWorkerMcpConfigs(dir, task.worker, (task.params as any)?.harness);
  const env = { ...mcp.env };
  let base: string | undefined;
  if (remote) {
    env.UNDERWRIGHT_BASE = remote.name;
    if (remote.stale) env.UNDERWRIGHT_BASE_STALE = '1';
    base = remote.name;
  }
  return { cwd: containedPath(dir, cwdSub), branch: onBranch ? branch : undefined, env: Object.keys(env).length ? env : undefined, base };
}

/** Bounded base-branch resolution + fetch for worktree cuts (gh-679).
 *  Fetches at most once per FETCH_TTL_MS per repo; a failed fetch falls back
 *  to the last-known remote tip and marks the base stale — jobs still run. */
const FETCH_TTL_MS = 60_000;
const lastFetch = new Map<string, number>();
export interface RemoteBase { ref: string; name: string; stale: boolean }
function resolveRemoteBase(root: string, baseBranch?: string): RemoteBase | null {
  let base = baseBranch;
  if (!base) {
    try { base = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, ''); } catch { /* fall through */ }
  }
  if (!base) {
    for (const candidate of ['develop', 'main']) {
      try { git(root, ['rev-parse', '--verify', `origin/${candidate}`]); base = candidate; break; } catch { /* try next */ }
    }
  }
  if (!base) return null;
  try { git(root, ['rev-parse', '--verify', `origin/${base}`]); } catch { return null; }   // ref absent entirely — not a git remote layout we understand
  const last = lastFetch.get(root) ?? 0;
  let stale = false;
  if (Date.now() - last > FETCH_TTL_MS) {
    try {
      execFileSync('git', ['-C', root, 'fetch', '--quiet', 'origin', base], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
      lastFetch.set(root, Date.now());
    } catch { stale = true; }
  }
  let sha = '';
  try { sha = git(root, ['rev-parse', '--short', `origin/${base}`]); } catch { /* best-effort */ }
  return { ref: `origin/${base}`, name: `origin/${base}${sha ? `@${sha}` : ''}`, stale };
}

export function planTask(task: NodeTask, policy: NodePolicy, cfg: ExecutorConfig): Plan {
  if (task.type === 'configure-node') throw new PolicyError('configure-node is applied by the daemon, not spawned');
  if (task.type === 'update') throw new PolicyError('update is applied by the daemon, not spawned');
  if (!policy.allowed_task_types.includes(task.type)) throw new PolicyError(`task type ${task.type} not allowed for this node`);
  const schema = schemas[task.type];
  if (!schema) throw new PolicyError('unknown task type');
  const p: any = schema.parse(task.params);
  const workspace = (wid: string) => {
    if (!policy.workspace_ids.includes(wid)) throw new PolicyError(`workspace ${wid} not approved`);
    const entry = cfg.workspaces[wid];
    if (!entry) throw new PolicyError(`workspace ${wid} not configured locally`);
    return typeof entry === 'string' ? entry : entry.path;
  };
  const workspaceBase = (wid: string) => {
    const entry = cfg.workspaces[wid];
    return typeof entry === 'string' ? undefined : entry?.base_branch;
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
      // gh-247: devin's `-p/--print [<PROMPT>]` takes an OPTIONAL value, so any
      // config flag after it (e.g. `--permission-mode auto`) leaves the trailing
      // prompt to be parsed as devin's `[PATH]...` positional and the CLI aborts
      // on a flag conflict. Native devin therefore gets a `--` separator before
      // the prompt (devin documents `[-- <PROMPT>...]`), making the argv robust
      // regardless of what else the config args contain. Keyed on the executable
      // basename so mis-keyed configs are covered too; omni-carried devin
      // (executable `omni`) is left alone. Per-entry `promptSep` overrides.
      const sep = h.promptSep ?? (h.executable.split('/').pop() === 'devin' ? '--' : undefined);
      const tail = sep ? [sep, p.prompt] : [p.prompt];
      const prep = prepareLaunchDir(workspace(p.workspace_id), task, p.cwd, workspaceBase(p.workspace_id));
      const args = [...modelArgs, ...(h.args ?? []), ...tail];
      // gh-447 unconditional kimi trust + gh-368/gh-778 per-harness config envs:
      // operator-declared h.env applies first, worker-MCP prep.env wins.
      const env = { ...(h.env ?? {}), ...(p.harness === "kimi" ? { KIMI_CODE_TRUST_WORKSPACE: "1" } : {}), ...(prep.env ?? {}) };
      return { executable: h.executable, args, cwd: prep.cwd, env: Object.keys(env).length ? env : undefined, launch: { promptIndex: args.length - 1, workspace_id: p.workspace_id, harness: p.harness, branch: prep.branch, base: prep.base } };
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
        if (!PACKAGED_INSTALL_HARNESSES.includes(p.harness)) throw new PolicyError('unsupported packaged harness');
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

/** gh-799/gh-457: env entries that name a host directory (*_HOME/*_DIR,
 *  e.g. a seat's CODEX_HOME) must exist on this node. Returns one message
 *  per missing path, phrased like the harness CLIs' own errors so result
 *  tails classify identically. Shared by config validation, attestation,
 *  and the pre-launch check. */
export function missingEnvPaths(env: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!/(_HOME|_DIR)$/.test(key) || typeof value !== 'string' || !isAbsolute(value)) continue;
    if (!existsSync(value)) out.push(`${key} points to "${value}", but that path does not exist`);
  }
  return out;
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
    // gh-332: why the child was stopped, so the job row can tell a timeout
    // kill from an abort or a harness crash (outcome_reason).
    let stopReason: 'timeout' | 'aborted' | undefined;
    const kill = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.platform === 'win32' ? child.kill(sig) : process.kill(-child.pid, sig); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
    };
    const stop = (why: string, reason: 'timeout' | 'aborted') => { if (stopped) return; stopped = true; stopReason = reason; append(`\n${why}\n`); kill('SIGTERM'); killTimer = setTimeout(() => kill('SIGKILL'), 2000); };
    const onAbort = () => stop('aborted', 'aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timeoutMs = cfg.timeoutMs ?? 600000;
    const t0 = Date.now();
    const timer = setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)}s`, 'timeout'), timeoutMs);
    const end = (r: NodeResult) => { clearTimeout(timer); if (killTimer) { kill('SIGKILL'); clearTimeout(killTimer); } signal?.removeEventListener('abort', onAbort); done({ status: r.status, result: redact(r.result).slice(-max), ...(r.metadata ? { metadata: r.metadata } : {}) }); };
    const meta = (extra: Record<string, unknown>) => ({ ...extra, timeout_ms: timeoutMs, elapsed_ms: Date.now() - t0 });
    child.once('error', e => { append(`\n${e.message}\n`); end({ status: 'failed', result: out, metadata: meta({ outcome_reason: 'spawn_error' }) }); });
    child.once('close', (code, sig) => {
      const ok = code === 0 && !stopped;
      const outcome_reason = stopReason ?? (ok ? undefined : 'exit_nonzero');
      end({ status: ok ? 'done' : 'failed', result: out, ...(outcome_reason ? { metadata: meta({ outcome_reason, exit_code: code, ...(sig ? { signal: sig } : {}) }) } : {}) });
    });
  });
}

/** Best-effort HEAD of the launch dir for post_exec (null outside a repo). */
const headSha = (cwd?: string) => { try { return cwd ? git(cwd, ['rev-parse', 'HEAD']) : null; } catch { return null; } };

/** Headroom under the protocol's 4096-byte result_metadata cap. */
const METADATA_BUDGET = 3800;

type HookSummary = { id: string; ok: boolean; decision?: string; error?: string; kind?: string; elapsed_ms: number; rejected_env?: string[] };

/**
 * gh-327: pre_exec → runPlan → post_exec. pre_exec runs after the launch dir
 * is prepared (planTask) and before the harness spawns; post_exec runs after
 * the harness exits and before the outcome goes to finishNodeJob. Hook
 * metadata is redacted and merged under the executor's own keys, which win.
 */
async function executeWithHooks(task: NodeTask, plan: Plan, cfg: ExecutorConfig, signal?: AbortSignal): Promise<NodeResult> {
  const pre = hooksFor(cfg.hooks?.pre_exec, task.type);
  const post = hooksFor(cfg.hooks?.post_exec, task.type);
  const w = task.worker ?? {};
  // Hooks get the sanitized base env plus this job's UNDERWRIGHT_* worker vars.
  const hookEnv = { ...sanitizedEnv(cfg.envAllow), ...Object.fromEntries(Object.entries(w).filter(([k]) => /^UNDERWRIGHT_/.test(k))) };
  const base = {
    job_id: w.UNDERWRIGHT_JOB_ID ?? task.id, attempt_id: w.UNDERWRIGHT_ATTEMPT_ID ?? null,
    task_id: w.UNDERWRIGHT_TASK_ID ?? null, agent_id: w.UNDERWRIGHT_AGENT_ID ?? null,
    task_type: task.type, workspace_id: plan.launch?.workspace_id ?? (task.params as any)?.workspace_id ?? null,
    cwd: plan.cwd ?? null, branch: plan.launch?.branch ?? null, base: plan.launch?.base ?? null, harness: plan.launch?.harness ?? null,
    spec_ref: w.UNDERWRIGHT_SPEC_REF ?? null,
  };
  const hookMeta: Record<string, unknown> = {};
  const summary: { pre_exec: HookSummary[]; post_exec: HookSummary[] } = { pre_exec: [], post_exec: [] };
  const run = (spec: HookSpec, input: Record<string, unknown>, schema: any) =>
    runHook<any>(spec, input, { cwd: plan.cwd, env: hookEnv, schema, redact, signal });
  const merge = (m: unknown) => { if (m && typeof m === 'object') Object.assign(hookMeta, redactDeep(m, redact) as object); };
  const withHooks = (r: NodeResult, extra: Record<string, unknown> = {}): NodeResult => {
    const hooks = Object.fromEntries(Object.entries(summary).filter(([, v]) => v.length));
    const core = { ...(r.metadata ?? {}), ...extra };
    const withSummary = { ...core, ...(Object.keys(hooks).length ? { hooks } : {}) };
    // The finish endpoint rejects result_metadata over 4096 bytes, which would
    // strand the job: shed hook metadata first, then the summary, never core.
    const fits = (o: object) => JSON.stringify(o).length <= METADATA_BUDGET;
    const metadata = [{ ...hookMeta, ...withSummary }, { ...withSummary, hook_metadata_dropped: true }, { ...core, hook_metadata_dropped: true }]
      .find(fits) ?? core;
    return { ...r, ...(Object.keys(metadata).length ? { metadata } : {}) };
  };
  const denied = (outcome_reason: string, text: string): NodeResult =>
    withHooks({ status: 'failed', result: redact(text) }, { outcome_reason });

  const appends: string[] = [];
  const extraEnv: Record<string, string> = {};
  for (const spec of pre) {
    const r = await run(spec, { event: 'pre_exec', ...base }, preExecOutputSchema);
    if (!r.ok) {
      summary.pre_exec.push({ id: spec.id, ok: false, kind: r.kind, error: r.error.slice(0, 300), elapsed_ms: r.elapsed_ms });
      if (r.kind === 'aborted') return denied('aborted', `aborted during pre_exec hook ${spec.id}`);
      if ((spec.on_error ?? 'fail_open') === 'fail_closed') return denied('hook_failed', `pre_exec hook ${spec.id} failed (fail_closed): ${r.error}`);
      continue;
    }
    const o = r.output;
    const { env, rejected } = safeHookEnv(o.env);
    summary.pre_exec.push({ id: spec.id, ok: true, decision: o.decision ?? 'allow', elapsed_ms: r.elapsed_ms, ...(rejected.length ? { rejected_env: rejected } : {}) });
    merge(o.metadata);
    const why = o.reason ? `: ${o.reason}` : '';
    // A hook decision must never quarantine the harness: the control plane
    // skips provider/harness health observation for hook_* outcome reasons.
    if (o.decision === 'block') return denied('hook_blocked', `blocked by pre_exec hook ${spec.id}${why}`);
    if (o.decision === 'skip') return denied('hook_skipped', `skipped by pre_exec hook ${spec.id}${why}`);
    if (o.prompt_append) appends.push(o.prompt_append);
    Object.assign(extraEnv, env);
  }
  if (appends.length && plan.launch) {
    const i = plan.launch.promptIndex;
    plan.args = plan.args.map((a, j) => (j === i ? `${a}\n\n${appends.join('\n\n')}` : a));
  }
  // Worker vars win over hook env: a hook cannot rebind the job's identity.
  if (Object.keys(extraEnv).length) plan.env = { ...extraEnv, ...(plan.env ?? {}) };

  let result = await runPlan(plan, cfg, signal, cfg.onOutput);
  if (!post.length) return withHooks(result);
  const m = result.metadata ?? {};
  const outcome = {
    event: 'post_exec', ...base,
    status: result.status, outcome_reason: m.outcome_reason ?? null, exit_code: m.exit_code ?? (result.status === 'done' ? 0 : null),
    head_sha: headSha(plan.cwd), result_tail: result.result.slice(-4000), uw_result: parseUwResult(result.result),
  };
  for (const spec of post) {
    const r = await run(spec, outcome, postExecOutputSchema);
    if (!r.ok) {
      summary.post_exec.push({ id: spec.id, ok: false, kind: r.kind, error: r.error.slice(0, 300), elapsed_ms: r.elapsed_ms });
      if ((spec.on_error ?? 'fail_open') === 'fail_closed' && result.status === 'done') {
        result = { status: 'failed', result: redact(`${result.result}\npost_exec hook ${spec.id} failed (fail_closed): ${r.error}`), metadata: { ...m, outcome_reason: 'hook_failed' } };
      }
      continue;
    }
    summary.post_exec.push({ id: spec.id, ok: true, elapsed_ms: r.elapsed_ms });
    merge(r.output.metadata);
  }
  return withHooks(result);
}

export interface ExecutorRegistry {
  execute(task: NodeTask, signal?: AbortSignal): Promise<NodeResult>;
  /** Poll once, execute, finish. Returns false when idle. */
  runOnce(transport: NodeTransport, signal?: AbortSignal): Promise<boolean>;
}

export function createExecutorRegistry(policy: NodePolicy, cfg: ExecutorConfig): ExecutorRegistry {
  const execute = async (task: NodeTask, signal?: AbortSignal): Promise<NodeResult> => {
    if (task.type === 'configure-node') {
      let plan: ConfigurePlan;
      try { plan = planConfigureNode(task); }
      catch (e) {
        if (e instanceof ConfigValidationError) return { status: 'failed', result: `config rejected: ${JSON.stringify(e.issues)}`.slice(0, 8000), metadata: { config_applied: false, issues: e.issues.slice(0, 20) } };
        return { status: 'failed', result: 'invalid task parameters' };
      }
      if (!cfg.applyConfig) return { status: 'failed', result: 'denied: this runner cannot apply configure-node', metadata: { config_applied: false } };
      return cfg.applyConfig(plan);
    }
    if (task.type === 'update') {
      let plan: UpdatePlan;
      try { plan = planUpdateNode(task); }
      catch (e) {
        if (e instanceof ConfigValidationError) return { status: 'failed', result: `update spec rejected: ${JSON.stringify(e.issues)}`.slice(0, 8000), metadata: { update_applied: false, issues: e.issues.slice(0, 20) } };
        return { status: 'failed', result: 'invalid task parameters' };
      }
      // gh-279: the updater is injected (underwright-pro). No hook = a clean
      // failed receipt — the node keeps running its current dist.
      if (!cfg.applyUpdate) return { status: 'failed', result: 'denied: this runner cannot apply update', metadata: { update_applied: false } };
      return cfg.applyUpdate(plan);
    }
    // gh-795: a ceiling below the spec budget would kill the job mid-run at
    // the ceiling (190 such kills in 30d). Refuse in seconds with the class
    // that keeps the task strike-free; dispatch can route elsewhere.
    const effectiveMs = effectiveTimeoutMs(cfg.timeoutMs, cfg.specTimeoutSeconds);
    const requestedMs = Number.isFinite(cfg.specTimeoutSeconds) && (cfg.specTimeoutSeconds as number) > 0
      ? (cfg.specTimeoutSeconds as number) * 1000 : undefined;
    if (requestedMs !== undefined && effectiveMs < requestedMs) {
      return { status: 'failed', result: `refused: node timeout ceiling ${effectiveMs}ms is below job spec budget ${requestedMs}ms — raise timeoutMs in node config or route to another node`,
        metadata: { outcome_reason: 'env_broken', timeout_ms: effectiveMs, spec_timeout_ms: requestedMs } };
    }
    const runCfg: ExecutorConfig = { ...cfg, timeoutMs: effectiveMs };
    let plan: Plan;
    try { plan = planTask(task, policy, cfg); }
    catch (e) { return { status: 'failed', result: e instanceof PolicyError ? `denied: ${e.message}` : 'invalid task parameters' }; }
    plan.env = { ...(plan.env ?? {}), ...(task.worker ?? {}) };
    // gh-799/gh-457: a seat/env directory that does not exist on this node
    // is refused pre-spawn (env_broken, strike-exempt) — not discovered by
    // the harness CLI after a full launch (222 such jobs in 30d).
    const missing = missingEnvPaths(plan.env);
    if (missing.length) {
      return { status: 'failed', result: `refused: ${missing[0]} on this node — fix the seat/env config; not launching`,
        metadata: { outcome_reason: 'env_broken' } };
    }
    if (!cfg.hooks) return runPlan(plan, runCfg, signal, runCfg.onOutput);
    return executeWithHooks(task, plan, runCfg, signal);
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

/** gh-151 submit-side gate shared by both stores: configure-node is admin-only,
 *  must name its target (never auto-routed), and the config must pass the wire
 *  schema before it is queued. Returns the audit summary or an error. */
export function checkConfigurePush(spec: { kind: string; payload?: Record<string, unknown> }, targetNodeId: string | undefined, agentId: string | undefined):
  { error: string; status_code: number; issues?: { path: string; message: string }[] } | { config_hash: string; sections: string[] } {
  if ((agentId ?? 'admin') !== 'admin') return { error: 'configure-node requires admin scope', status_code: 403 };
  if (!targetNodeId) return { error: 'configure-node requires an explicit target_node_id', status_code: 400 };
  try {
    const plan = planConfigureNode({ id: 'submit', type: 'configure-node', params: spec.payload });
    return { config_hash: plan.hash, sections: Object.keys(plan.config).sort() };
  } catch (e) {
    return { error: 'invalid configure-node config', status_code: 400, issues: e instanceof ConfigValidationError ? e.issues.slice(0, 20) : [] };
  }
}

/** gh-279 submit-side gate shared by both stores: update is admin-only, must
 *  name its target (never auto-routed), and the payload must pass the wire
 *  schema before it is queued. Returns the resolved target or an error. */
export function checkUpdatePush(spec: { kind: string; payload?: Record<string, unknown> }, targetNodeId: string | undefined, agentId: string | undefined):
  { error: string; status_code: number; issues?: { path: string; message: string }[] } | { target: string } {
  if ((agentId ?? 'admin') !== 'admin') return { error: 'update requires admin scope', status_code: 403 };
  if (!targetNodeId) return { error: 'update requires an explicit target_node_id', status_code: 400 };
  try {
    const plan = planUpdateNode({ id: 'submit', type: 'update', params: spec.payload });
    return { target: plan.version ?? 'latest' };
  } catch (e) {
    return { error: 'invalid update spec', status_code: 400, issues: e instanceof ConfigValidationError ? e.issues.slice(0, 20) : [] };
  }
}
