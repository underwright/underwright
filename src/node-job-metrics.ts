/**
 * gh-120: rolling in-flight metrics for a running node job. The tracker is a
 * streaming observer — the executor feeds it output chunks and the renew loop
 * reads snapshots. Metadata only, never transcript text (ADR-0011).
 *
 * What is observable mid-flight:
 *  - omni_session: stamped the moment the marker appears in output — the
 *    transcript linkage survives node death;
 *  - usage: cumulative. Codex `token_count` JSONL events stream mid-run;
 *    claude's envelope only exists at finish, so claude usage lands on the
 *    final beats. Nothing is ever fabricated;
 *  - last_output_at + output_bytes: the stall-detection pair — working-quiet
 *    vs stuck-at-startup;
 *  - phase: spawning (no output yet) → running (output observed) → finishing
 *    (executor winding down);
 *  - warnings: quota/auth/429 shapes seen in output — early quota signal.
 */
import type { NodeJobMetrics } from './node-protocol.js';

const OMNI_MARKER = /omnigent session[:\s]+(\S+)/i;
const CLAUDE_SESSION = /"session_id"\s*:\s*"([\w-]{8,})"/;
const WARNINGS: [RegExp, string][] = [
  [/rate.?limit|429/i, '429_observed'],
  [/quota|insufficient.?credits|usage.?limit/i, 'quota_near'],
  [/auth(entication|orization)?.?(error|failed|expired)|401|invalid api.?key/i, 'auth_error_seen'],
];

export class JobMetricsTracker {
  private bytes = 0;
  private lastOutput: string | undefined;
  private phase: 'spawning' | 'running' | 'finishing' = 'spawning';
  private session: string | undefined;
  private warnings = new Set<string>();
  private usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0 };
  private usageSeen = false;
  private models = new Set<string>();
  private lineBuf = '';

  observe(chunk: string) {
    this.bytes += chunk.length;
    this.lastOutput = new Date().toISOString();
    if (this.phase === 'spawning') this.phase = 'running';
    if (!this.session) {
      const m = chunk.match(OMNI_MARKER) ?? chunk.match(CLAUDE_SESSION);
      if (m) this.session = m[1];
    }
    for (const [re, tag] of WARNINGS) if (!this.warnings.has(tag) && re.test(chunk)) this.warnings.add(tag);
    // Codex-style JSONL token_count events stream mid-run — accumulate them.
    this.lineBuf += chunk;
    const lines = this.lineBuf.split('\n');
    this.lineBuf = lines.pop() ?? '';
    for (const line of lines) this.usageLine(line);
    // Claude envelope fields can appear inline in the final chunk too.
    this.usageLine(this.lineBuf, true);
  }

  private usageLine(line: string, partial = false) {
    const t = line.trim();
    if (!t.startsWith('{')) return;
    let doc: any;
    try { doc = JSON.parse(t); } catch { return; }
    // codex: {"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{...}}}}
    const total = doc?.payload?.type === 'token_count' ? doc.payload.info?.total_token_usage : undefined;
    if (total && typeof total === 'object') {
      this.usage.input_tokens = Math.max(this.usage.input_tokens, num(total.input_tokens));
      this.usage.output_tokens = Math.max(this.usage.output_tokens, num(total.output_tokens));
      this.usage.cache_read_input_tokens = Math.max(this.usage.cache_read_input_tokens, num(total.cached_input_tokens));
      this.usage.cache_creation_input_tokens = Math.max(this.usage.cache_creation_input_tokens, num(total.cache_write_input_tokens));
      this.usageSeen = true;
    }
    // claude envelope: {"type":"result","usage":{...},"modelUsage":{...},"total_cost_usd":...}
    if (doc?.type === 'result' && doc.usage && typeof doc.usage === 'object') {
      const u = doc.usage;
      this.usage.input_tokens = Math.max(this.usage.input_tokens, num(u.input_tokens));
      this.usage.output_tokens = Math.max(this.usage.output_tokens, num(u.output_tokens));
      this.usage.cache_read_input_tokens = Math.max(this.usage.cache_read_input_tokens, num(u.cache_read_input_tokens));
      this.usage.cache_creation_input_tokens = Math.max(this.usage.cache_creation_input_tokens, num(u.cache_creation_input_tokens));
      if (typeof doc.total_cost_usd === 'number') this.usage.cost_usd = Math.max(this.usage.cost_usd, doc.total_cost_usd);
      if (doc.modelUsage && typeof doc.modelUsage === 'object') for (const m of Object.keys(doc.modelUsage).slice(0, 8)) this.models.add(m);
      this.usageSeen = true;
    }
    void partial;
  }

  finishing() { this.phase = 'finishing'; }

  snapshot(): NodeJobMetrics {
    const out: NodeJobMetrics = {
      output_bytes: this.bytes,
      phase: this.phase,
      ...(this.lastOutput ? { last_output_at: this.lastOutput } : {}),
      ...(this.session ? { omni_session: this.session } : {}),
      ...(this.warnings.size ? { warnings: [...this.warnings].sort() } : {}),
    };
    if (this.usageSeen) {
      out.usage = {
        ...(this.usage.input_tokens ? { input_tokens: this.usage.input_tokens } : {}),
        ...(this.usage.output_tokens ? { output_tokens: this.usage.output_tokens } : {}),
        ...(this.usage.cache_read_input_tokens ? { cache_read_input_tokens: this.usage.cache_read_input_tokens } : {}),
        ...(this.usage.cache_creation_input_tokens ? { cache_creation_input_tokens: this.usage.cache_creation_input_tokens } : {}),
        ...(this.usage.cost_usd ? { cost_usd: this.usage.cost_usd } : {}),
        ...(this.models.size ? { models: [...this.models].sort() } : {}),
      };
    }
    return out;
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
