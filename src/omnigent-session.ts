/**
 * gh-116: omnigent session ids — capture from job output, link task → job →
 * transcript, and pick the session a re-dispatched attempt forks from.
 *
 * Pure helpers shared by both store backends, the node executor and the local
 * runner. No SQL here: callers fetch job rows with portable queries and hand
 * them in.
 */

const SESSION_MARKER = /omnigent session[:\s]+(\S+)/i;
const SESSION_URL = /https?:\/\/\S*omni\S*/i;

/** A session id safe to pass as an argv value: never starts with `-` (no flag
 *  injection), no whitespace or shell metacharacters. */
export const FORK_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Capability feature a node daemon attests when its launch-agent payload
 *  schema accepts `fork_session` (older daemons reject unknown keys). */
export const NODE_FEATURE_FORK_SESSION = "launch-fork-session";

/** Omnigent transcript locator from process output: the last `omnigent session: X`
 *  marker, else the last URL that looks like an omnigent transcript. */
export function extractOmnigentSession(output: string): string | null {
  return extractOmnigentSessionMarker(output) ?? lastMatch(output, SESSION_URL);
}

/** Only the explicit `omnigent session: <id>` marker (last one wins). Used for
 *  capture into result_metadata, where a stray URL must not be mistaken for a
 *  transcript. Trailing sentence punctuation is trimmed. */
export function extractOmnigentSessionMarker(output: string | null | undefined): string | null {
  if (!output) return null;
  const raw = lastMatch(output, SESSION_MARKER, 1);
  const id = raw?.replace(/[.,;:)\]'"`]+$/, "");
  return id ? id.slice(0, 512) : null;
}

function lastMatch(text: string, re: RegExp, group = 0): string | null {
  const all = [...text.matchAll(new RegExp(re.source, "gi"))];
  return all.length ? all[all.length - 1][group] ?? null : null;
}

/** Merge the session marker found in `result` into a result_metadata object.
 *  An explicit metadata value (e.g. stamped by the node executor) wins.
 *  Returns the input unchanged when there is nothing to add. */
export function withOmnigentSession<T extends Record<string, unknown> | undefined | null>(
  meta: T, result: string | null | undefined,
): T | Record<string, unknown> {
  if (meta && typeof meta.omnigent_session === "string" && meta.omnigent_session) return meta;
  const session = extractOmnigentSessionMarker(result);
  if (!session) return meta;
  return { ...(meta ?? {}), omnigent_session: session };
}

/** Parse a result_metadata column value (TEXT on SQLite, TEXT/JSONB on PG). */
export function parseMetadata(value: unknown): Record<string, unknown> | null {
  let v = value;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

const sessionOf = (value: unknown): string | null => {
  const s = parseMetadata(value)?.omnigent_session;
  return typeof s === "string" && s ? s : null;
};

export interface SessionJobRow {
  id: string; agent_id?: string | null; type?: string | null; status?: string | null;
  retry_of?: string | null; created_at?: unknown; finished_at?: unknown;
  node_spec?: unknown; agent_spec?: unknown; result_metadata?: unknown;
}

export interface SessionLink {
  job_id: string; status: string | null; harness: string | null; agent_id: string | null;
  omnigent_session: string; forked_from: string | null; retry_of: string | null; finished_at: string | null;
}

const iso = (v: unknown): string | null =>
  v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null;

/** Harness that ran a job: launch-agent payload harness, else agent spec
 *  harness, else the `<harness>@<host>` agent id prefix. */
export function jobHarness(row: SessionJobRow): string | null {
  const spec = parseMetadata(row.node_spec);
  const payloadHarness = (spec?.payload as any)?.harness;
  if (typeof payloadHarness === "string") return payloadHarness;
  const agentSpec = parseMetadata(row.agent_spec);
  if (typeof agentSpec?.harness === "string") return agentSpec.harness;
  return row.agent_id?.includes("@") ? row.agent_id.split("@")[0] : null;
}

/** task → job → omnigent session chain, oldest first. Jobs without a captured
 *  session are omitted. */
export function sessionChain(rows: SessionJobRow[]): SessionLink[] {
  return rows.flatMap(row => {
    const session = sessionOf(row.result_metadata);
    if (!session) return [];
    const fork = (parseMetadata(row.node_spec)?.payload as any)?.fork_session;
    return [{
      job_id: row.id, status: row.status ?? null, harness: jobHarness(row), agent_id: row.agent_id ?? null,
      omnigent_session: session, forked_from: typeof fork === "string" ? fork : null,
      retry_of: row.retry_of ?? null, finished_at: iso(row.finished_at),
    }];
  });
}

/** Session a re-dispatched attempt should fork: the newest finished job's
 *  captured session, if it is a safe argv id. `rows` must be newest first. */
export function latestForkSession(rows: Array<{ result_metadata?: unknown }>): string | null {
  for (const row of rows) {
    const s = sessionOf(row.result_metadata);
    if (s) return FORK_SESSION_ID.test(s) ? s : null;
  }
  return null;
}

/** True when a node's attested capabilities list `feature`. */
export function nodeHasFeature(capabilitiesJson: string | null | undefined, feature: string): boolean {
  try {
    const features = JSON.parse(capabilitiesJson || "{}").features;
    return Array.isArray(features) && features.includes(feature);
  } catch { return false; }
}

/** Splice `--fork <id>` into an omni argv. `omni run …` takes it as a `run`
 *  option, so it goes right after the subcommand; otherwise it leads. */
export function withForkArgs(args: string[], session: string): string[] {
  return args[0] === "run" ? ["run", "--fork", session, ...args.slice(1)] : ["--fork", session, ...args];
}
