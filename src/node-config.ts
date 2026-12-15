import { copyFileSync, existsSync, fsyncSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, isAbsolute, delimiter } from "node:path";
import { configHash, runPlan, type ExecutorConfig, type ExecutorConfigDoc, type NodeResult } from "./node-executors.js";
import { classifyFailure, parseResetAt, type IssueKind, type SmokeResult } from "./provider-health.js";
import { executorHooksSchema } from "./node-hooks.js";
import { governedWhich } from "./probe-cache.js";
import { smokeHarnessMcp } from "./node-smoke-mcp.js";

export const DEFAULT_NODE_CONFIG_PATH = join(homedir(), ".config", "underwright", "node-executors.json");

/** Candidate executables per harness id, in preference order. `agent` is Cursor's CLI. */
const HARNESS_BINARIES: Record<string, string[]> = {
  claude: ["claude"],
  codex: ["codex"],
  grok: ["grok"],
  agy: ["agy", "antigravity"],
  kimi: ["kimi"],
  "command-code": ["cmdc", "command-code"],
  cursor: ["agent", "cursor-agent"],
  devin: ["devin"],
  copilot: ["copilot"],
  opencode: ["opencode"],
  pi: ["pi"],
  "perplexity-agent": ["perplexity"],
  qoder: ["qodercli"],
};

/** Args that put each native CLI in unattended single-prompt mode (prompt is
 *  appended last). Fleet jobs run with nobody at the terminal, so every CLI
 *  that gates tool use behind an interactive approval must be told to skip it
 *  — otherwise the job "runs" and every edit/command is refused (gh-288).
 *  - claude: `-p` alone refuses tool use; needs --dangerously-skip-permissions
 *    (or `--permission-mode bypassPermissions`).
 *  - cursor (`agent`): `-p` without `--force` proposes edits but never applies them.
 *  - copilot: `-p` without `--allow-all-tools` refuses tool calls.
 *  - grok: `--single` runs tools without confirmation; no extra flag.
 *  - perplexity-agent (Gemini-CLI-derived `perplexity` binary): `-p` is print mode; `--yolo`
 *    (alias for `--approval-mode yolo`) auto-approves every tool call.
 *  - devin: fleet worktrees are not interactively trusted; the probe ships its
 *    documented non-interactive trust/permission flags and smoke proves it.
 *  - qoder (`qodercli`): `-p` prints once, but MCP tool calls are still gated;
 *    `--permission-mode bypass_permissions` lets a worker edit and call tools.
 *  Omni-routed harnesses inherit omnigent's own unattended policy. */
export const NATIVE_ARGS: Record<string, string[]> = {
  claude: ["-p", "--dangerously-skip-permissions"],
  grok: ["--permission-mode", "bypassPermissions", "--single"],
  "command-code": ["-t", "--yolo", "--print"],
  cursor: ["-p", "--force", "--trust"],
  copilot: ["-p", "--allow-all-tools"],
  devin: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"],
  "perplexity-agent": ["-p", "--yolo"],
  qoder: ["-p", "--permission-mode", "bypass_permissions"],
};

/** Per native harness: does this argv let the CLI use tools unattended? */
const UNATTENDED: Record<string, { ok: (args: string[]) => boolean; hint: string }> = {
  claude: {
    ok: (a) => a.includes("--dangerously-skip-permissions") || a.includes("--permission-mode=bypassPermissions")
      || a.some((x, i) => x === "--permission-mode" && a[i + 1] === "bypassPermissions"),
    hint: "--dangerously-skip-permissions",
  },
  grok: {
    ok: (a) => a.includes("--always-approve") || a.includes("--permission-mode=bypassPermissions")
      || a.some((x, i) => x === "--permission-mode" && a[i + 1] === "bypassPermissions"),
    hint: "--permission-mode bypassPermissions",
  },
  "command-code": { ok: (a) => a.includes("--yolo"), hint: "--yolo" },
  cursor: { ok: (a) => a.includes("--trust") || a.includes("--yolo") || a.includes("-f"), hint: "--trust" },
  copilot: { ok: (a) => a.some((x) => x === "--allow-all-tools" || x === "--allow-all" || x === "--yolo"), hint: "--allow-all-tools" },
  devin: {
    ok: (a) => a.includes("--respect-workspace-trust=false") || a.some((x, i) => x === "--respect-workspace-trust" && a[i + 1] === "false"),
    hint: "--respect-workspace-trust false",
  },
  "perplexity-agent": {
    ok: (a) => a.includes("--yolo") || a.includes("-y") || a.includes("--approval-mode=yolo")
      || a.some((x, i) => x === "--approval-mode" && a[i + 1] === "yolo"),
    hint: "--yolo",
  },
  qoder: {
    ok: (a) => a.includes("--dangerously-skip-permissions") || a.includes("--permission-mode=bypass_permissions")
      || a.some((x, i) => x === "--permission-mode" && a[i + 1] === "bypass_permissions"),
    hint: "--permission-mode bypass_permissions",
  },
};

/** True when the harness entry invokes the vendor CLI directly (not via omni). */
const isNative = (id: string, executable: string) => (HARNESS_BINARIES[id] ?? []).includes(basename(executable ?? ""));

/** Missing-unattended-flag diagnosis for a harness entry, or null when fine/unknown. */
export function unattendedIssue(id: string, h: { executable?: string; args?: string[] } | undefined): string | null {
  const rule = UNATTENDED[id];
  if (!rule || !h?.executable || !isNative(id, h.executable)) return null;
  return rule.ok(h.args ?? []) ? null
    : `harness "${id}" args lack ${rule.hint} — non-interactive jobs will have every tool call refused (recommended: ${JSON.stringify(NATIVE_ARGS[id])})`;
}

/** Separator placed between a harness's config args and the appended prompt so
 *  the prompt binds to the prompt positional, never a PATH one (gh-247). */
const PROMPT_SEP: Record<string, string> = {
  devin: "--",
};

/** Harness id → omnigent's harness name (verified against omnigent 0.22.0's
 *  supported list; command-code and plain 'opencode' are NOT omnigent-covered). */
const OMNI_HARNESSES: Record<string, string> = {
  codex: "codex", kimi: "kimi", grok: "grok", cursor: "cursor",
  agy: "antigravity", opencode: "opencode-native", copilot: "copilot",
  devin: "devin-native", pi: "pi",
};

const KNOWN_SECTIONS = new Set([
  "workspaces", "repositories", "harnesses", "installers", "scripts",
  "inventory", "concurrency", "timeoutMs", "envAllow", "maxOutput",
  "prepareHarnesses", "hooks",
]);

export interface ConfigIssue {
  level: "error" | "warning";
  section: string;
  id?: string;
  message: string;
}

export interface ConfigReport {
  ok: boolean;
  issues: ConfigIssue[];
}

export const which = (executable: string, pathEnv = process.env.PATH ?? ""): string | null => {
  if (executable === "packaged-install-agents") return executable;
  // gh-300: resolutions are cached per (exe, PATH) under the probe governor —
  // TTL, failure backoff, load-shed, and telemetry live in probe-cache.ts.
  return governedWhich(executable, pathEnv);
};

/** Validate an ExecutorConfig against the host it would run on. */
export function validateConfig(config: unknown, pathEnv?: string): ConfigReport {
  const issues: ConfigIssue[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, issues: [{ level: "error", section: "", message: "config must be a JSON object" }] };
  }
  const c = config as ExecutorConfig & Record<string, unknown>;
  const whichHere = (e: string) => which(e, pathEnv);

  for (const key of Object.keys(c)) {
    if (!KNOWN_SECTIONS.has(key)) issues.push({ level: "warning", section: key, message: `unknown top-level key "${key}"` });
  }

  if (!c.workspaces || typeof c.workspaces !== "object" || !Object.keys(c.workspaces).length) {
    issues.push({ level: "error", section: "workspaces", message: "workspaces is required and must be a non-empty object" });
  } else {
    for (const [id, ws] of Object.entries(c.workspaces)) {
      const root = typeof ws === "string" ? ws : (ws as any)?.path;
      if (typeof root !== "string" || !isAbsolute(root)) {
        issues.push({ level: "error", section: "workspaces", id, message: `workspace root must be absolute: ${JSON.stringify(ws)}` });
      } else if (!existsSync(root)) {
        issues.push({ level: "error", section: "workspaces", id, message: `workspace path does not exist: ${root}` });
      }
    }
  }

  for (const section of ["harnesses", "scripts", "installers"] as const) {
    const entries = c[section] as Record<string, { executable?: string }> | undefined;
    if (!entries) continue;
    for (const [id, entry] of Object.entries(entries)) {
      if (section === "installers" && entry?.executable === "packaged-install-agents") continue;
      if (!entry || !whichHere(entry.executable ?? "")) {
        issues.push({ level: "error", section, id, message: `executable not found: ${entry?.executable ?? "(missing)"}` });
      }
    }
  }

  // gh-327: hooks are local-only executables; validate shape and resolvability.
  if (c.hooks !== undefined) {
    const parsed = executorHooksSchema.safeParse(c.hooks);
    if (!parsed.success) {
      for (const i of parsed.error.issues) issues.push({ level: "error", section: "hooks", message: `${i.path.join(".") || "hooks"}: ${i.message}` });
    } else {
      for (const phase of ["pre_exec", "post_exec"] as const) {
        const seen = new Set<string>();
        for (const h of parsed.data[phase] ?? []) {
          if (seen.has(h.id)) issues.push({ level: "error", section: "hooks", id: h.id, message: `duplicate ${phase} hook id "${h.id}"` });
          seen.add(h.id);
          if (!whichHere(h.executable)) issues.push({ level: "error", section: "hooks", id: h.id, message: `${phase} hook executable not found: ${h.executable}` });
          if (h.timeout_ms !== undefined && (h.timeout_ms < 100 || h.timeout_ms > 120_000)) {
            issues.push({ level: "warning", section: "hooks", id: h.id, message: `timeout_ms ${h.timeout_ms} will be clamped to [100,120000]` });
          }
        }
      }
    }
  }

  if (c.repositories) {
    for (const [id, url] of Object.entries(c.repositories)) {
      if (typeof url !== "string" || !/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/.test(url)) {
        issues.push({ level: "warning", section: "repositories", id, message: `unusual clone URL: ${JSON.stringify(url)}` });
      }
    }
  }

  if (c.concurrency !== undefined) {
    const n = Math.floor(Number(c.concurrency));
    if (!Number.isFinite(n) || n < 1 || n > 8) {
      issues.push({ level: "warning", section: "concurrency", message: `concurrency ${c.concurrency} will be clamped to [1,8]` });
    }
  }
  if (c.timeoutMs !== undefined && (!Number.isFinite(Number(c.timeoutMs)) || Number(c.timeoutMs) <= 0)) {
    issues.push({ level: "warning", section: "timeoutMs", message: "timeoutMs should be a positive number" });
  }

  for (const [id, h] of Object.entries(c.harnesses ?? {})) {
    const msg = unattendedIssue(id, h);
    if (msg) issues.push({ level: "warning", section: "harnesses", id, message: msg });
  }

  const attested = (c.inventory as { harnesses?: { id?: string }[] } | undefined)?.harnesses;
  if (Array.isArray(attested)) {
    for (const h of attested) {
      if (!h?.id) { issues.push({ level: "warning", section: "inventory", message: "attested harness entry missing id" }); continue; }
      const smoke = (h as { smoke?: SmokeResult }).smoke;
      if (smoke && !smoke.ok) {
        issues.push({ level: "warning", section: "inventory", id: h.id, message: `smoke job failed (${smoke.kind ?? "other"}) at ${smoke.at}: ${smoke.detail ?? ""} — fix the harness and re-run 'node config attest --smoke'` });
      }
      if (!(c.harnesses ?? {})[h.id]) {
        issues.push({ level: "warning", section: "inventory", id: h.id, message: `attested harness "${h.id}" is not in harnesses — launch-agent jobs for it will fail` });
      }
    }
  }
  for (const id of Object.keys(c.harnesses ?? {})) {
    if (!attested?.some((h) => h.id === id)) {
      issues.push({ level: "warning", section: "inventory", id, message: `configured harness "${id}" is not attested — run 'node config attest --smoke' to prove it end-to-end` });
    }
  }
  if (attested && !Array.isArray(attested)) {
    issues.push({ level: "warning", section: "inventory", message: "inventory.harnesses should be an array" });
  }

  return { ok: !issues.some((i) => i.level === "error"), issues };
}

/** Probe PATH for known harness CLIs and omni; return a harnesses section. */
export function probeHarnesses(pathEnv = process.env.PATH ?? ""): Record<string, { executable: string; args: string[]; promptSep?: string }> {
  const found: Record<string, { executable: string; args: string[]; promptSep?: string }> = {};
  const omni = which("omni", pathEnv);
  for (const [id, bins] of Object.entries(HARNESS_BINARIES)) {
    for (const bin of bins) {
      const exe = which(bin, pathEnv);
      if (!exe) continue;
      // Prefer omnigent for harnesses without a known single-prompt native form.
      if (omni && OMNI_HARNESSES[id] && !NATIVE_ARGS[id]) {
        found[id] = { executable: omni, args: ["run", "--harness", OMNI_HARNESSES[id], "-p"] };
      } else {
        found[id] = { executable: exe, args: NATIVE_ARGS[id] ?? [], ...(PROMPT_SEP[id] ? { promptSep: PROMPT_SEP[id] } : {}) };
      }
      break;
    }
  }
  // Omni can still carry harnesses whose native CLI is absent.
  if (omni) {
    for (const [id, omniName] of Object.entries(OMNI_HARNESSES)) {
      if (!found[id]) found[id] = { executable: omni, args: ["run", "--harness", omniName, "-p"] };
    }
  }
  return found;
}

/** Scaffold a fresh config for this host. */
export function initConfig(opts: { workspaces?: Record<string, string>; concurrency?: number; pathEnv?: string } = {}): ExecutorConfig {
  const harnesses = probeHarnesses(opts.pathEnv);
  return {
    workspaces: opts.workspaces ?? { home: homedir() },
    scripts: { smoke: { executable: "echo", args: ["node-ok"] } },
    ...(Object.keys(harnesses).length ? { harnesses } : {}),
    concurrency: opts.concurrency ?? 1,
    // gh-332: operator ceiling, not the per-job budget — dispatch sets an
    // estimate-scaled timeout_seconds (S 30m … L 2h) and the executor uses
    // min(spec, this). 4h lets every default tier through.
    timeoutMs: 14_400_000,
  };
}

export const SMOKE_MARKER = "UW-SMOKE-OK";
export const SMOKE_FILE = "uw-smoke.txt";
/** Exercises the path that breaks in production: an unattended file write. A
 *  harness that only answers text but cannot use tools fails this. */
export const SMOKE_PROMPT = `Create a file named ${SMOKE_FILE} in the current directory whose entire content is ${SMOKE_MARKER}. Do not ask for confirmation. Then reply with ${SMOKE_MARKER}.`;

const lastLine = (text: string) =>
  (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";

/** Run one lightweight end-to-end job through the harness exactly as a fleet
 *  job would (same argv shape, sanitized env, envAllow) in a scratch dir. */
export async function smokeHarness(
  h: { executable: string; args?: string[]; promptSep?: string },
  opts: { envAllow?: string[]; timeoutMs?: number; run?: (plan: { executable: string; args: string[]; cwd: string }) => Promise<NodeResult>; now?: () => number } = {},
): Promise<SmokeResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const cwd = mkdtempSync(join(tmpdir(), "uw-smoke-"));
  try {
    const plan = { executable: h.executable, args: [...(h.args ?? []), ...(h.promptSep ? [h.promptSep] : []), SMOKE_PROMPT], cwd };
    const res = await (opts.run ?? ((p) => runPlan(p, { workspaces: {}, envAllow: opts.envAllow, timeoutMs: opts.timeoutMs ?? 180_000, maxOutput: 8000 })))(plan);
    let wrote = false;
    try { wrote = readFileSync(join(cwd, SMOKE_FILE), "utf8").includes(SMOKE_MARKER); } catch { /* not written */ }
    const base = { at: new Date(started).toISOString(), duration_ms: now() - started };
    if (res.status === "done" && wrote) return { ok: true, ...base };
    if (res.status === "done") {
      // Exit 0 but no side effect: the CLI answered without being allowed to act.
      return { ok: false, kind: "config", detail: `exited 0 but did not write ${SMOKE_FILE} — tool use blocked (missing unattended/permission flag?): ${lastLine(res.result)}`.slice(0, 300), ...base };
    }
    return { ok: false, kind: classifyFailure(res.result), detail: lastLine(res.result), ...base };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** gh-489: harnesses that bill per request (no plan window to observe).
 *  Attestation stamps billing:"per_request" so dispatch can apply
 *  dispatcher.billing_daily_caps against the billing_usage counter. */
export const PER_REQUEST_BILLING_HARNESSES = new Set(["perplexity-agent", "perplexity", "pplx"]);

/** Refresh inventory.harnesses from what actually resolves on this host.
 *  `smoke` carries fresh smoke results by harness id: a pass is what flips a
 *  harness to ready; a failure demotes it (auth → missing, quota → exhausted,
 *  anything else → unknown) and is kept on the entry so the control plane can
 *  show why. Without a fresh result, a prior failed smoke blocks ready. */
export function attestHarnesses(config: ExecutorConfig, pathEnv = process.env.PATH ?? "", smoke: Record<string, SmokeResult> = {}, now = Date.now()): ExecutorConfig {
  const prior = new Map(
    ((config.inventory as { harnesses?: any[] } | undefined)?.harnesses ?? []).map((h: any) => [h.id, h]),
  );
  const harnesses = Object.entries(config.harnesses ?? {}).map(([id, h]) => {
    const installed = Boolean(h?.executable && which(h.executable, pathEnv));
    const keep = prior.get(id);
    const result: SmokeResult | undefined = smoke[id] ?? keep?.smoke;
    let auth_status: string = installed ? (keep?.auth_status === "ready" ? "ready" : "unknown") : "unknown";
    let quota = keep?.quota ?? { state: "unknown" };
    if (installed && smoke[id]) {
      const s = smoke[id];
      if (s.ok) auth_status = "ready";
      else {
        auth_status = s.kind === "auth" ? "missing" : "unknown";
        if (s.kind === "billing" || s.kind === "rate_limit") {
          const resets = parseResetAt(s.detail, now);
          quota = { state: "exhausted", observed_at: s.at, ...(resets ? { resets_at: resets } : {}) };
          auth_status = "ready";   // credentials work; the quota gate holds dispatch until reset
        }
      }
    } else if (result && !result.ok && result.kind !== "billing" && result.kind !== "rate_limit") {
      auth_status = installed && result.kind === "auth" ? "missing" : "unknown";
    }
    return {
      id,
      version: keep?.version ?? "unknown",
      installed,
      auth_status,
      quota,
      ...(keep?.billing ?? (PER_REQUEST_BILLING_HARNESSES.has(id) ? "per_request" : undefined)
        ? { billing: keep?.billing ?? "per_request" }
        : {}),
      ...(result ? { smoke: result } : {}),
    };
  });
  return { ...config, inventory: { ...(config.inventory as object | undefined), harnesses } };
}

/** Smoke every installed harness (or `only`), then attest with the results. */
export async function attestWithSmoke(
  config: ExecutorConfig,
  opts: { pathEnv?: string; only?: string[]; timeoutMs?: number; run?: NonNullable<Parameters<typeof smokeHarness>[1]>["run"]; runMcp?: NonNullable<Parameters<typeof smokeHarnessMcp>[1]>["run"]; onResult?: (id: string, r: SmokeResult) => void } = {},
): Promise<ExecutorConfig> {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
  const results: Record<string, SmokeResult> = {};
  for (const [id, h] of Object.entries(config.harnesses ?? {})) {
    if (opts.only?.length && !opts.only.includes(id)) continue;
    if (!h?.executable || !which(h.executable, pathEnv)) continue;
    results[id] = await smokeHarness(h, { envAllow: config.envAllow, timeoutMs: opts.timeoutMs, run: opts.run });
    // gh-453: a file-write pass alone doesn't prove the scoped worker MCP
    // loads. Only harnesses that can write files advance to the MCP check —
    // its result replaces the recorded smoke so a skipped/untrusted MCP
    // blocks "ready" with a classified reason.
    if (results[id].ok) {
      results[id] = await smokeHarnessMcp(h, { envAllow: config.envAllow, timeoutMs: opts.timeoutMs, run: opts.runMcp ?? opts.run });
    }
    opts.onResult?.(id, results[id]);
  }
  return attestHarnesses(config, pathEnv, results);
}

export interface AppliedNodeConfig {
  ok: boolean;
  /** Hash of the document actually written (after local attestation). */
  config_hash?: string;
  /** Hash of the pushed document as received. */
  pushed_hash: string;
  previous_hash: string | null;
  backup_path: string | null;
  issues: ConfigIssue[];
  config?: ExecutorConfig;
}

/** Write a file atomically: tmp in the same dir, fsync, rename over target. */
export function writeFileAtomic(path: string, data: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tmp, "wx", mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** gh-151: apply a pushed, schema-valid config to this host. Host checks
 *  (workspace paths exist, executables resolve) run before anything touches
 *  disk; any error returns ok:false with no write. On success the previous
 *  file is kept as `<path>.bak` and the new one lands via tmp+rename, so a
 *  reader never sees a partial file. */
export function applyNodeConfig(path: string, pushed: ExecutorConfigDoc, pathEnv = process.env.PATH ?? ""): AppliedNodeConfig {
  const pushed_hash = configHash(pushed);
  let previous: string | null = null;
  try { previous = readFileSync(path, "utf8"); } catch { /* first push */ }
  let previous_hash: string | null = null;
  let localHooks: unknown;
  if (previous !== null) {
    try { const prev = JSON.parse(previous); previous_hash = configHash(prev); localHooks = prev?.hooks; } catch { previous_hash = "unparseable"; }
  }
  // gh-327 / ADR-0011: hooks are local-only. The push schema cannot carry
  // them, so carry the operator's on-disk hooks forward rather than letting a
  // remote push silently drop them.
  const merged = localHooks !== undefined ? { ...pushed, hooks: localHooks } : pushed;
  const report = validateConfig(merged, pathEnv);
  if (!report.ok) return { ok: false, pushed_hash, previous_hash, backup_path: null, issues: report.issues };
  // Derive installed flags from this host; admin-asserted auth_status=ready
  // survives only while the binary actually resolves.
  const config = attestHarnesses(merged as ExecutorConfig, pathEnv);
  let backup_path: string | null = null;
  if (previous !== null) { backup_path = `${path}.bak`; copyFileSync(path, backup_path); }
  writeFileAtomic(path, JSON.stringify(config, null, 2) + "\n");
  return { ok: true, config_hash: configHash(config), pushed_hash, previous_hash, backup_path, issues: report.issues, config };
}
