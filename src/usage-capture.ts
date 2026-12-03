/** Harness/Omnigent usage extraction for node executors. Compact metadata only —
 *  no transcript or raw harness envelope is stored on the board. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeUsageDict, type JobUsage } from './usage.js';

type FetchImpl = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

const parseJsonCandidates = (output: string): { value: any; line?: string } | undefined => {
  const trimmed = output.trim();
  if (trimmed.startsWith('{')) {
    try { return { value: JSON.parse(trimmed) }; } catch { /* scan lines */ }
  }
  const lines = output.split(/\r?\n/).filter(l => l.trim().startsWith('{')).reverse();
  for (const line of lines) {
    try { return { value: JSON.parse(line), line }; } catch { /* next */ }
  }
  return undefined;
};

/** Parse a harness JSON result envelope. Currently Claude's `--output-format json`
 *  is the supported native path; unknown/missing usage simply returns undefined. */
export function extractHarnessOutput(output: string, harness?: string): { usage?: JobUsage; resultText?: string } | undefined {
  if (!harness) return undefined;
  const parsed = parseJsonCandidates(output);
  const obj = parsed?.value;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const rawUsage = { ...(obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) } as Record<string, unknown>;
  if (obj.total_cost_usd !== undefined) rawUsage.total_cost_usd = obj.total_cost_usd;
  if (obj.cost_usd !== undefined) rawUsage.cost_usd = obj.cost_usd;
  if (obj.model && !rawUsage.model) rawUsage.model = obj.model;
  if (!rawUsage.backend) rawUsage.backend = harness;
  if (obj.modelUsage && typeof obj.modelUsage === 'object' && !Array.isArray(obj.modelUsage)) rawUsage.by_model = obj.modelUsage;
  const usage = normalizeUsageDict(rawUsage);
  let resultText: string | undefined;
  if (typeof obj.result === 'string') {
    if (parsed.line) resultText = output.replace(parsed.line, obj.result).trim();
    else resultText = obj.result;
  }
  return usage || resultText !== undefined ? { usage, resultText } : undefined;
}

export interface OmnigentSessionRef { sessionId: string; server?: string }

const cleanServer = (s: string) => s.replace(/\/+$/, '');
const idFrom = (token: string): string | undefined => token.match(/conv_[A-Za-z0-9_-]+|\b[0-9a-f]{32}\b/i)?.[0];

/** Extract the Omnigent session id and server origin from output/argv. */
export function extractOmnigentSessionRef(output: string, args: string[] = []): OmnigentSessionRef | undefined {
  let server: string | undefined;
  const si = args.indexOf('--server');
  if (si >= 0 && args[si + 1]) server = cleanServer(args[si + 1]);
  const tokens = [...output.matchAll(/omnigent session[:\s]+(\S+)/gi)].map(m => m[1]);
  const urls = [...output.matchAll(/https?:\/\/[^\s]+/gi)].map(m => m[0]);
  for (const token of [...tokens.reverse(), ...urls.reverse()]) {
    const sessionId = idFrom(token);
    if (!sessionId) continue;
    if (/^https?:\/\//.test(token)) {
      try { server ??= new URL(token).origin; } catch { /* keep argv server */ }
    }
    return { sessionId, ...(server ? { server } : {}) };
  }
  return undefined;
}


/** Server origin from argv, independent of whether output disclosed a session id. */
export function omnigentServerFromArgs(args: string[] = []): string | undefined {
  const si = args.indexOf('--server');
  return si >= 0 && args[si + 1] ? cleanServer(args[si + 1]) : undefined;
}

/** Correlate a finished CLI run to its server session through the unique launch cwd.
 *  The list is read locally only; only the resulting session id is put in metadata. */
export async function findOmnigentSessionByWorkspace(server: string, workspace: string, opts: { fetchImpl?: FetchImpl; token?: string; timeoutMs?: number; sinceEpochSeconds?: number } = {}): Promise<{ ref?: OmnigentSessionRef; error?: string }> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const url = `${cleanServer(server)}/v1/sessions?limit=1000&order=desc&sort_by=created_at`;
  try {
    const fetcher = opts.fetchImpl ?? (fetch as any);
    const work = (async () => {
      const res = await fetcher(url, { headers: opts.token ? { Authorization: `Bearer ${opts.token}` } : {}, signal: controller.signal });
      if (!res.ok) return { error: `session list read failed (${res.status ?? 'error'})` };
      const body = await res.json() as any;
      const rows = Array.isArray(body) ? body : body?.data ?? body?.sessions ?? [];
      const since = (opts.sinceEpochSeconds ?? 0) - 5;
      const matches = rows.filter((r: any) => r?.workspace === workspace && Number(r?.created_at ?? 0) >= since);
      const chosen = matches.sort((a: any, b: any) => Number(b?.created_at ?? 0) - Number(a?.created_at ?? 0))[0];
      return chosen?.id ? { ref: { sessionId: String(chosen.id), server: cleanServer(server) } } : { error: 'no omnigent session matched launch workspace' };
    })();
    const timeout = new Promise<{ error: string }>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve({ error: `session list read timed out after ${timeoutMs}ms` }); }, timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } catch (e) {
    return { error: e instanceof Error ? e.message.slice(0, 160) : 'session list read failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Normalize the usage-only SessionResponse shape; transcript/items are ignored. */
export function usageFromSessionSnapshot(snapshot: any): JobUsage | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined;
  const byModelRaw = snapshot.usage_by_model && typeof snapshot.usage_by_model === 'object' ? snapshot.usage_by_model : {};
  const by: Record<string, JobUsage> = {};
  let input = 0, output = 0, total = 0, cacheRead = 0, cacheCreate = 0, costFromModels = 0, any = false;
  for (const [model, value] of Object.entries(byModelRaw)) {
    const u = normalizeUsageDict(value as Record<string, unknown>);
    if (!u) continue;
    any = true;
    by[model] = u;
    input += u.input_tokens ?? 0; output += u.output_tokens ?? 0; total += u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
    cacheRead += u.cache_read_input_tokens ?? 0; cacheCreate += u.cache_creation_input_tokens ?? 0;
    costFromModels += u.cost_usd ?? 0;
  }
  const base = snapshot.native_usage_baseline && typeof snapshot.native_usage_baseline === 'object' ? snapshot.native_usage_baseline : {};
  if (!any) {
    input = Number(base.cumulative_input_tokens) || 0;
    output = Number(base.cumulative_output_tokens) || 0;
    total = input + output;
    any = input > 0 || output > 0;
  }
  const cost = typeof snapshot.total_cost_usd === 'number' ? snapshot.total_cost_usd : (any && costFromModels ? costFromModels : undefined);
  if (!any && cost === undefined) return undefined;
  const names = Object.keys(by).sort();
  return {
    backend: 'omnigent', input_tokens: input, output_tokens: output, total_tokens: total,
    ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreate ? { cache_creation_input_tokens: cacheCreate } : {}),
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    ...(names.length === 1 ? { model: names[0] } : {}),
    ...(names.length ? { by_model: Object.fromEntries(names.map(n => [n, by[n]])) } : {}),
  };
}

export async function fetchOmnigentUsage(ref: OmnigentSessionRef, opts: { fetchImpl?: FetchImpl; token?: string; timeoutMs?: number } = {}): Promise<{ usage?: JobUsage; error?: string }> {
  if (!ref.server) return { error: 'omnigent server unknown' };
  const params = new URLSearchParams({ include_usage: 'true', include_items: 'false', include_liveness: 'false', refresh_state: 'false' });
  const url = `${cleanServer(ref.server)}/v1/sessions/${encodeURIComponent(ref.sessionId)}?${params}`;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetcher = opts.fetchImpl ?? (fetch as any);
    const work = (async () => {
      const res = await fetcher(url, { headers: opts.token ? { Authorization: `Bearer ${opts.token}` } : {}, signal: controller.signal });
      if (!res.ok) return { error: `session usage read failed (${res.status ?? 'error'})` };
      return { usage: usageFromSessionSnapshot(await res.json()) };
    })();
    const timeout = new Promise<{ error: string }>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve({ error: `session usage read timed out after ${timeoutMs}ms` }); }, timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } catch (e) {
    return { error: e instanceof Error ? e.message.slice(0, 160) : 'session usage read failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Keep usage small enough for the finish metadata budget. Aggregate counters
 *  always survive; oversized per-model detail is pruned first. */
export function compactUsage(usage: JobUsage, maxBytes = 1200): JobUsage {
  const clone: JobUsage = { ...usage, ...(usage.model ? { model: usage.model.slice(0, 120) } : {}) };
  if (usage.by_model) {
    clone.by_model = Object.fromEntries(Object.entries(usage.by_model).slice(0, 8).map(([model, value]) => [model.slice(0, 120), { ...value, model: undefined }]));
  }
  if (JSON.stringify(clone).length <= maxBytes) return clone;
  delete clone.by_model;
  if (JSON.stringify(clone).length <= maxBytes) return clone;
  delete clone.model;
  return clone;
}

/** Read the configured Omni server when argv does not pass --server. */
export function loadOmnigentServer(home = homedir()): string | undefined {
  try {
    const m = readFileSync(join(home, '.omnigent', 'config.yaml'), 'utf8').match(/^server:\s*(\S+)\s*$/m);
    return m?.[1] ? cleanServer(m[1]) : undefined;
  } catch { return undefined; }
}

/** Read the same login-token file used by the Omni CLI. Never refreshes or writes it. */
export function loadOmnigentToken(server: string, home = homedir()): string | undefined {
  try {
    const data = JSON.parse(readFileSync(join(home, '.omnigent', 'auth_tokens.json'), 'utf8')) as Record<string, any>;
    const key = cleanServer(server);
    const rec = data[key] ?? data[`${key}/`] ?? data[Object.keys(data).find(k => cleanServer(k) === key) ?? ''];
    if (rec?.token && (!rec.expires_at || Number(rec.expires_at) * 1000 > Date.now())) return rec.token;
  } catch { /* no usable login token */ }
  return undefined;
}
