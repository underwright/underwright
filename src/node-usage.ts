/** gh-404: usage capture in the node-daemon executor path.
 *
 *  Harness output is otherwise opaque stdout text — nothing here fabricates
 *  usage; every extractor returns undefined when the shape is absent. The
 *  canonical record matches what the board's usage.ts normalization already
 *  understands, plus the cache/model detail cost attribution needs. */

export interface CanonicalUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  total_cost_usd?: number;
  model?: string;
  backend?: string;
  /** Per-model breakdown where the harness exposes one (claude modelUsage). */
  models?: Record<string, { input_tokens?: number; output_tokens?: number; cost_usd?: number }>;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** Compact a usage record: strip absent keys so metadata stays within the
 *  finish-endpoint budget. Returns undefined when nothing usage-like was found. */
function compact(u: CanonicalUsage): CanonicalUsage | undefined {
  const out: CanonicalUsage = {};
  let any = false;
  for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "total_cost_usd"] as const) {
    if (u[k] !== undefined) { (out as any)[k] = u[k]; any = true; }
  }
  if (!any) return undefined;
  if (u.model) out.model = u.model;
  if (u.backend) out.backend = u.backend;
  if (u.models && Object.keys(u.models).length) out.models = u.models;
  return out;
}

/** Claude `-p --output-format json` emits one final JSON envelope on stdout:
 *  {"type":"result","result":"…","total_cost_usd":…,"usage":{…},"modelUsage":{…}}.
 *  Output may carry stderr noise/progress around it, so scan backwards for the
 *  last line that opens the envelope and parse forward from there. */
export function extractClaudeEnvelope(output: string): { text?: string; usage?: CanonicalUsage; session_id?: string } | undefined {
  const marker = '{"type":"result"';
  const at = output.lastIndexOf(marker);
  if (at === -1) return undefined;
  let env: any;
  try { env = JSON.parse(output.slice(at)); }
  catch {
    // Truncation can clip the envelope tail — fall back to line-wise scan.
    const line = output.split("\n").filter(l => l.startsWith(marker)).pop();
    if (!line) return undefined;
    try { env = JSON.parse(line); } catch { return undefined; }
  }
  if (!env || typeof env !== "object") return undefined;
  const u = env.usage;
  if (!u || typeof u !== "object") return { text: typeof env.result === "string" ? env.result : undefined };
  const models: CanonicalUsage["models"] = {};
  if (env.modelUsage && typeof env.modelUsage === "object") {
    for (const [m, mu] of Object.entries(env.modelUsage as Record<string, any>)) {
      models[m] = {
        input_tokens: num(mu?.inputTokens ?? mu?.input_tokens),
        output_tokens: num(mu?.outputTokens ?? mu?.output_tokens),
        cost_usd: num(mu?.costUSD ?? mu?.cost_usd),
      };
    }
  }
  const modelKeys = Object.keys(models);
  return {
    text: typeof env.result === "string" ? env.result : undefined,
    session_id: typeof env.session_id === "string" ? env.session_id : undefined,
    usage: compact({
      input_tokens: num(u.input_tokens),
      output_tokens: num(u.output_tokens),
      cache_read_input_tokens: num(u.cache_read_input_tokens),
      cache_creation_input_tokens: num(u.cache_creation_input_tokens),
      total_cost_usd: num(env.total_cost_usd),
      model: modelKeys.length === 1 ? modelKeys[0] : undefined,
      backend: "claude",
      models: modelKeys.length ? models : undefined,
    }),
  };
}

/** Codex `exec --json` emits JSONL events; usage lives in
 *  {"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{…}}}}
 *  Shape confirmed against live codex session rollouts (2026-11). The final
 *  agent message text comes from item_completed AgentMessage items. */
export function extractCodexJsonl(output: string): { text?: string; usage?: CanonicalUsage; model?: string } | undefined {
  let usage: CanonicalUsage | undefined;
  let lastMessage: string | undefined;
  let sawJsonl = false;
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: any;
    try { ev = JSON.parse(t); } catch { continue; }
    const payload = ev?.payload ?? ev;
    if (payload?.type === "token_count" || ev?.type === "token_count") {
      sawJsonl = true;
      const tu = (payload?.info ?? ev?.info)?.total_token_usage;
      if (tu && typeof tu === "object") {
        usage = compact({
          input_tokens: num(tu.input_tokens),
          output_tokens: num(tu.output_tokens),
          cache_read_input_tokens: num(tu.cached_input_tokens),
          cache_creation_input_tokens: num(tu.cache_write_input_tokens),
          backend: "codex",
        });
      }
      continue;
    }
    const item = payload?.item ?? ev?.item;
    if ((payload?.type === "item_completed" || ev?.type === "item_completed") && item) {
      sawJsonl = true;
      if ((item.type === "AgentMessage" || item.type === "agent_message") && typeof item.text === "string") {
        lastMessage = item.text;
      }
    }
  }
  if (!sawJsonl) return undefined;
  return { text: lastMessage, usage };
}

/** Omnigent session locator from process output — the last `omnigent session: X`
 *  marker, else the last omnigent-looking URL. (Shared with runner.ts, which
 *  re-exports this for its legacy path.) */
const SESSION_MARKER = /omnigent session[:\s]+(\S+)/i;
const SESSION_URL = /https?:\/\/\S*omni\S*/i;
export function extractOmnigentSession(output: string): string | null {
  const markers = [...output.matchAll(new RegExp(SESSION_MARKER.source, "gi"))].map(m => m[1]);
  if (markers.length) return markers[markers.length - 1];
  const urls = [...output.matchAll(new RegExp(SESSION_URL.source, "gi"))].map(m => m[0]);
  return urls.length ? urls[urls.length - 1] : null;
}

/** A session locator can be a bare id or a transcript URL carrying the id. */
export function omnigentSessionId(locator: string): string | null {
  const m = locator.match(/sessions?\/([A-Za-z0-9_-]{6,})/) ?? locator.match(/^([A-Za-z0-9_-]{6,})$/);
  return m ? m[1] : null;
}

/** Normalize an Omnigent session_usage record into the canonical shape. */
export function canonicalFromOmnigent(su: unknown): CanonicalUsage | undefined {
  if (!su || typeof su !== "object" || Array.isArray(su)) return undefined;
  const d = su as Record<string, unknown>;
  const out: CanonicalUsage = { backend: "omnigent" };
  let any = false;
  const copy: Array<[string, keyof CanonicalUsage]> = [
    ["input_tokens", "input_tokens"], ["output_tokens", "output_tokens"],
    ["cache_read_input_tokens", "cache_read_input_tokens"], ["cache_creation_input_tokens", "cache_creation_input_tokens"],
    ["total_cost_usd", "total_cost_usd"],
  ];
  for (const [from, to] of copy) {
    const v = num(d[from]);
    if (v !== undefined) { (out as any)[to] = v; any = true; }
  }
  if (!any) return undefined;
  if (typeof d.model === "string") out.model = d.model;
  return out;
}

/** Usage-only read against the Omnigent server (gh-404): the thinnest session
 *  fetch — no items, no liveness, no state refresh. Transcripts/items never
 *  cross the plane boundary; only the compact usage record does. */
export async function harvestOmnigentUsage(
  server: string, sessionLocator: string,
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ session_id: string; usage?: CanonicalUsage; error?: string }> {
  const id = omnigentSessionId(sessionLocator);
  if (!id) return { session_id: sessionLocator.slice(0, 128), error: "could not parse session id" };
  const fetchFn = options.fetchFn ?? fetch;
  const base = server.replace(/\/+$/, "");
  const url = `${base}/v1/sessions/${encodeURIComponent(id)}?include_usage=true&include_items=false&include_liveness=false&refresh_state=false`;
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) } as any);
    if (!res.ok) return { session_id: id, error: `omnigent read HTTP ${res.status}` };
    const body: any = await res.json();
    const su = body?.session_usage ?? body?.usage ?? body?.session?.session_usage;
    const usage = canonicalFromOmnigent(su);
    if (!usage) return { session_id: id, error: "session carries no usage" };
    return { session_id: id, usage };
  } catch (error) {
    return { session_id: id, error: error instanceof Error ? error.message.slice(0, 200) : String(error) };
  }
}

/** Native-harness usage capture profiles, keyed by executable basename.
 *  `inject` lists args inserted before the prompt tail when absent — only for
 *  profiles where the machine format replaces human output anyway, because the
 *  extractor then restores the human-readable text as the job result. */
export const HARNESS_USAGE_PROFILES: Record<string, {
  formatFlags: string[];
  extract: (output: string) => { text?: string; usage?: CanonicalUsage } | undefined;
}> = {
  claude: { formatFlags: ["--output-format", "json"], extract: extractClaudeEnvelope },
  // codex: extraction supported (extractCodexJsonl) but NOT auto-injected —
  // `--json` is only valid for the exec subcommand and config argv shapes
  // vary; operators opt in by adding it to the harness args, extraction then
  // fires on its own. See docs/usage-capture.md.
};

/** Extract usage from harness output using any known profile, regardless of
 *  whether capture was injected (operators may set the flags themselves, and
 *  omni-carried harnesses sometimes leak their backend's envelope). */
export function extractAnyHarnessUsage(output: string): { text?: string; usage?: CanonicalUsage; parser: string } | undefined {
  const claude = extractClaudeEnvelope(output);
  if (claude?.usage) return { ...claude, parser: "claude-json" };
  const codex = extractCodexJsonl(output);
  if (codex?.usage) return { ...codex, parser: "codex-jsonl" };
  return undefined;
}
