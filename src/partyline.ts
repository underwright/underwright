/** gh-165: Partyline bridge — claim deconfliction for repos shared with the
 *  Partyline fleet (Aura).
 *
 *  Three pieces, all keyed off `dispatch.partyline_shared` (workspace ids):
 *  - dispatch skip: a cached snapshot of Partyline claims (refreshed off the
 *    poll path by syncPartylineClaims) is consulted before forming a
 *    launch-agent job; issues held on the line are skipped as `pl-claimed`.
 *    ADR-0013: no Partyline network I/O inside pollNodeJob — only the
 *    snapshot row is read there.
 *  - prompt protocol: partylineClause() tells the agent to register, claim
 *    the issue + `src:` territory, broadcast, and release.
 *  - node prerequisite: probePartyline() reports `partyline: ready|missing`;
 *    a ready node advertises the `partyline` feature token, and dispatch only
 *    sends shared-workspace work to nodes that advertise it. */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const PARTYLINE_FEATURE = "partyline";
export const PARTYLINE_DEFAULT_PROFILE = "dev-eastus2";
export const PARTYLINE_SNAPSHOT_ID = "claims";

export interface PartylineOptions {
  /** Databricks CLI profile the partyline client authenticates with. */
  profile: string;
  /** How often the control plane refreshes the claims snapshot. */
  sync_seconds: number;
  /** A snapshot older than this is treated as unknown — dispatch to shared
   *  workspaces fails closed (`pl-stale`) rather than risk a collision. */
  max_age_seconds: number;
}

export interface PartylineClaim {
  agent_id: string;
  repo?: string | null;
  resource_path: string;
  resource_type?: string | null;
  expires_at?: string | null;
}

export interface PartylineSnapshot {
  claims: PartylineClaim[];
  fetched_at: string;
  source?: string | null;
}

export type PartylineSkip = "pl-claimed" | "pl-stale" | "pl-missing";

export function parsePartylineShared(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map(x => x.trim()))];
}

export function parsePartylineOptions(raw: unknown): PartylineOptions {
  const o = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
  return {
    profile: typeof o.profile === "string" && o.profile.trim() ? o.profile.trim() : PARTYLINE_DEFAULT_PROFILE,
    sync_seconds: num(o.sync_seconds, 60),
    max_age_seconds: num(o.max_age_seconds, 300),
  };
}

/** Is this workspace shared with the Partyline fleet? "*" marks every one. */
export function isPartylineShared(dispatch: { partyline_shared?: readonly string[] }, workspace: string): boolean {
  const shared = dispatch.partyline_shared ?? [];
  return !!workspace && (shared.includes(workspace) || shared.includes("*"));
}

/** The GitHub issue a task mirrors, from its spec_ref URL. */
export function issueFromSpecRef(specRef: string | null | undefined): { repo: string; number: number } | null {
  if (!specRef) return null;
  const m = specRef.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)\/(?:issues|pull)\/(\d+)/);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

/** Partyline resource id for an issue: `issue:owner/repo#n`. */
export function issueResource(repo: string, number: number): string {
  return `issue:${repo}#${number}`;
}

/** Partyline agent id for a uw node: `uw_<node>` with the node name folded to
 *  the line's [a-z0-9_] convention. */
export function partylineAgentId(node: string): string {
  return "uw_" + (node.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node");
}

/** Who holds this issue on the line right now (case-insensitive — the line
 *  lower-cases resource paths), ignoring expired claims and our own node. */
export function partylineHolder(snapshot: PartylineSnapshot, resource: string, now: number, self?: string): PartylineClaim | undefined {
  const want = resource.toLowerCase();
  return snapshot.claims.find(c =>
    typeof c.resource_path === "string" && c.resource_path.toLowerCase() === want
    && (!c.expires_at || !(Date.parse(c.expires_at) <= now))
    && (!self || c.agent_id !== self));
}

/** Does the node attest a working partyline client? */
export function nodeHasPartyline(capabilitiesJson: string | null | undefined): boolean {
  try { return ((JSON.parse(capabilitiesJson || "{}").features ?? []) as unknown[]).includes(PARTYLINE_FEATURE); }
  catch { return false; }
}

/** Dispatch-time gate for one task. Pure: callers pass the cached snapshot.
 *  Returns undefined when the task may dispatch, else the skip reason. */
export function partylineGate(input: {
  workspace: string;
  specRef: string | null | undefined;
  dispatch: { partyline_shared?: readonly string[]; partyline?: PartylineOptions };
  snapshot: PartylineSnapshot | undefined;
  capabilitiesJson: string | null | undefined;
  nodeName: string;
  now: number;
}): { skip: PartylineSkip; resource?: string; holder?: string } | undefined {
  if (!isPartylineShared(input.dispatch, input.workspace)) return undefined;
  if (!nodeHasPartyline(input.capabilitiesJson)) return { skip: "pl-missing" };
  const issue = issueFromSpecRef(input.specRef);
  if (!issue) return undefined; // board-internal task: nothing on the line to collide with
  const resource = issueResource(issue.repo, issue.number);
  const maxAge = (input.dispatch.partyline?.max_age_seconds ?? 300) * 1000;
  const fetched = input.snapshot ? Date.parse(input.snapshot.fetched_at) : NaN;
  if (!input.snapshot || !Number.isFinite(fetched) || input.now - fetched > maxAge) return { skip: "pl-stale", resource };
  const held = partylineHolder(input.snapshot, resource, input.now, partylineAgentId(input.nodeName));
  return held ? { skip: "pl-claimed", resource, holder: held.agent_id } : undefined;
}

/** The claim protocol appended to the launch prompt for shared workspaces. */
export function partylineClause(input: { specRef: string | null | undefined; node: string; taskId: string; harness: string; profile?: string }): string {
  const issue = issueFromSpecRef(input.specRef);
  if (!issue) return "";
  const id = partylineAgentId(input.node);
  const pl = `partyline --profile ${input.profile ?? PARTYLINE_DEFAULT_PROFILE}`;
  const res = issueResource(issue.repo, issue.number);
  return `PARTYLINE (${issue.repo} is shared with the Partyline fleet — be a good line citizen; your line id is ${id}): `
    + `(1) Register: \`${pl} register ${id} --repo ${issue.repo} --branch uw/${input.taskId} --harness ${input.harness}\`. `
    + `(2) Before editing, claim the issue and the source areas you will touch: \`${pl} claim-issue ${id} ${issue.repo} ${res} --path src:${issue.repo}/<area>\` (repeat --path per area). `
    + `Use src: paths, never your local worktree path — src: claims are clone-independent and every uw agent has its own checkout. `
    + `If the claim is refused, someone on the line holds it: post_artifact kind=blocked naming the holder, release_task, and stop — do not work it. `
    + `(3) Broadcast transitions: \`${pl} post ${id} --type status --payload "<task ${input.taskId}: what you are doing>"\`, then --type done (with the PR URL) or --type blocked. `
    + `(4) On completion or exit, release every claim you took (release_resource): \`${pl} release ${id} ${issue.repo} ${res}\` and each src: path.`;
}

// ── node prerequisite ────────────────────────────────────────────────────

function onPath(bin: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Local readiness probe: partyline-client on PATH plus the Databricks
 *  profile it authenticates with. No network — safe for the caps loop. */
export function probePartyline(opts: { pathEnv?: string; home?: string; profile?: string; cfgFile?: string } = {}): { status: "ready" | "missing"; detail: string } {
  const profile = opts.profile ?? process.env.UNDERWRIGHT_PARTYLINE_PROFILE ?? PARTYLINE_DEFAULT_PROFILE;
  const bin = onPath("partyline", opts.pathEnv ?? process.env.PATH ?? "");
  if (!bin) return { status: "missing", detail: "partyline-client not on PATH" };
  const cfg = opts.cfgFile ?? process.env.DATABRICKS_CONFIG_FILE ?? join(opts.home ?? homedir(), ".databrickscfg");
  let text = "";
  try { text = readFileSync(cfg, "utf8"); } catch { return { status: "missing", detail: `no Databricks config at ${cfg}` }; }
  const esc = profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const section = text.match(new RegExp(`^\\[${esc}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m"));
  if (!section) return { status: "missing", detail: `Databricks profile [${profile}] not found in ${cfg}` };
  if (!/^\s*host\s*=\s*\S+/m.test(section[1])) return { status: "missing", detail: `Databricks profile [${profile}] has no host` };
  return { status: "ready", detail: `${bin} · profile ${profile}` };
}

// ── snapshot sync (control plane, off the poll path) ─────────────────────

export type PartylineFetcher = (profile: string) => Promise<PartylineClaim[]>;

/** Default fetcher: `partyline --profile P claims` (JSON list). */
export const fetchPartylineClaims: PartylineFetcher = (profile) => new Promise((resolve, reject) => {
  execFile("partyline", ["--profile", profile, "claims"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) { reject(new Error(`partyline claims failed: ${String(stderr || err.message).trim().slice(0, 500)}`)); return; }
    try {
      const parsed = JSON.parse(stdout);
      if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
      resolve(parsed.filter((c: any) => c && typeof c.resource_path === "string" && typeof c.agent_id === "string").map((c: any) => ({
        agent_id: c.agent_id, repo: c.repo ?? null, resource_path: c.resource_path,
        resource_type: c.resource_type ?? null, expires_at: c.expires_at ?? null,
      })));
    } catch (e) { reject(new Error(`partyline claims: unparseable output (${(e as Error).message})`)); }
  });
});

export interface PartylineSnapshotStore {
  setPartylineSnapshot(claims: PartylineClaim[], source: string, fetchedAt?: string): unknown;
}

/** Refresh the cached claims snapshot once. */
export async function syncPartylineClaims(store: PartylineSnapshotStore, opts: { profile: string; fetcher?: PartylineFetcher }) {
  const claims = await (opts.fetcher ?? fetchPartylineClaims)(opts.profile);
  const fetched_at = new Date().toISOString();
  await store.setPartylineSnapshot(claims, `partyline --profile ${opts.profile} claims`, fetched_at);
  return { claims: claims.length, issues: claims.filter(c => c.resource_path.toLowerCase().startsWith("issue:")).length, fetched_at };
}

/** Periodic sync, started by the server only when some workspace is
 *  partyline-shared. Failures leave the old snapshot to age into `pl-stale`. */
export function startPartylineSync(
  store: PartylineSnapshotStore,
  opts: { profile: string; intervalMs: number; fetcher?: PartylineFetcher; onError?: (e: unknown) => void },
): () => Promise<void> {
  const onError = opts.onError ?? (e => console.error("[underwright] partyline claims sync failed:", e instanceof Error ? e.message : e));
  let inflight: Promise<void> | undefined;
  let stopped = false;
  const tick = () => {
    if (stopped || inflight) return;
    inflight = syncPartylineClaims(store, opts).then(() => undefined, onError).finally(() => { inflight = undefined; });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs);
  timer.unref?.();
  return async () => { stopped = true; clearInterval(timer); await inflight; };
}
