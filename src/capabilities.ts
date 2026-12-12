// gh-94 work-class capability matrix: which classes of work an agent may take.
// Pure decisions shared by both stores — the stores enforce at claim and
// dispatch; this module answers "allowed?" and "how preferred / how cheap?".

import { harnessOf, isSystemActor, tierOf } from "./dispatcher.js";

/** Lifecycle phases a task belongs to, derived from its type. */
export type WorkRole = "triage" | "design" | "develop" | "review" | "verify" | "groom";

/** Soft preferences inside the allowed set. Matching tasks are offered first. */
export interface CapabilityPrefer {
  roles?: string[];
  types?: string[];
  estimates?: string[];
}

/** One `capabilities` entry. Every list is an allow-list; omitted = any.
 *  An empty object `{}` is unrestricted. */
export interface CapabilityRule {
  roles?: string[];
  types?: string[];
  review_kind?: string[];
  estimates?: string[];
  /** "free" | "low" | "high" or 0..2. Overrides the harness cost tier. */
  cost_tier?: string | number;
  prefer?: CapabilityPrefer;
}

/** Normalized rule: lowercased lists, numeric tier. */
export interface CapabilityEntry {
  roles?: string[];
  types?: string[];
  review_kind?: string[];
  estimates?: string[];
  cost_tier?: number;
  prefer: { roles?: string[]; types?: string[]; estimates?: string[] };
}

/** Parsed `capabilities` block. `active` is false when the block is absent
 *  or empty — every agent is then unrestricted and dispatch ordering is
 *  unchanged. */
export interface Capabilities {
  active: boolean;
  entries: Record<string, CapabilityEntry>;
}

/** What a task is, for capability matching. */
export interface WorkClass {
  type?: string | null;
  review_kind?: string | null;
  estimate?: string | null;
}

const COST_TIERS: Record<string, number> = { free: 0, low: 1, high: 2 };

/** Task type → lifecycle role. Unknown types count as development. */
const ROLE_OF_TYPE: Record<string, WorkRole> = {
  review: "review",
  architecture: "design",
  design: "design",
  triage: "triage",
  groom: "groom",
  verify: "verify",
};

export function roleOf(type: string | null | undefined): WorkRole {
  return ROLE_OF_TYPE[(type ?? "").trim().toLowerCase()] ?? "develop";
}

function list(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === "string").map(v => v.trim().toLowerCase()).filter(Boolean);
}

function tier(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") return COST_TIERS[raw.trim().toLowerCase()];
  return undefined;
}

function entryFrom(raw: CapabilityRule): CapabilityEntry {
  const prefer = raw.prefer && typeof raw.prefer === "object" ? raw.prefer : {};
  return {
    roles: list(raw.roles),
    types: list(raw.types),
    review_kind: list(raw.review_kind),
    estimates: list(raw.estimates),
    cost_tier: tier(raw.cost_tier),
    prefer: { roles: list(prefer.roles), types: list(prefer.types), estimates: list(prefer.estimates) },
  };
}

/** Parse policy `capabilities`: keys are agent_id, harness, or "*". Malformed
 *  entries are skipped rather than failing policy load. */
export function getCapabilities(policy: { capabilities?: unknown }): Capabilities {
  const raw = policy.capabilities;
  const entries: Record<string, CapabilityEntry> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        entries[key.trim().toLowerCase()] = entryFrom(value as CapabilityRule);
      }
    }
  }
  return { active: Object.keys(entries).length > 0, entries };
}

/** Exact agent_id wins over harness, harness over "*". No match = null
 *  (unrestricted). */
export function capabilityFor(agentId: string, caps: Capabilities): CapabilityEntry | null {
  if (!caps.active) return null;
  const id = agentId.trim().toLowerCase();
  return caps.entries[id] ?? caps.entries[harnessOf(id)] ?? caps.entries["*"] ?? null;
}

const lc = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

/** Why `agentId` may not take `task`, or null when allowed. System actors
 *  (dispatcher, sync, …) are never gated. */
export function capabilityError(agentId: string, task: WorkClass, caps: Capabilities): string | null {
  if (isSystemActor(agentId)) return null;
  const rule = capabilityFor(agentId, caps);
  if (!rule) return null;
  const type = lc(task.type) || "feature";
  const role = roleOf(type);
  const deny = (what: string, allowed: string[]) =>
    `agent ${agentId} is not allowed ${what} by policy capabilities (allowed: ${allowed.join(", ") || "none"})`;
  if (rule.roles && !rule.roles.includes(role)) return deny(`role "${role}" (task type ${type})`, rule.roles);
  if (rule.types && !rule.types.includes(type)) return deny(`task type "${type}"`, rule.types);
  const kind = lc(task.review_kind);
  // A review_kind allow-list also rejects a review with no kind. Otherwise a
  // standalone review created without review_kind would bypass the restriction.
  if (role === "review" && rule.review_kind && !rule.review_kind.includes(kind)) {
    return deny(kind ? `review_kind "${kind}"` : "a review with no review_kind", rule.review_kind);
  }
  const est = lc(task.estimate).toUpperCase();
  if (est && rule.estimates && !rule.estimates.map(e => e.toUpperCase()).includes(est)) {
    return deny(`estimate "${est}"`, rule.estimates.map(e => e.toUpperCase()));
  }
  return null;
}

export function capabilityAllows(agentId: string, task: WorkClass, caps: Capabilities): boolean {
  return capabilityError(agentId, task, caps) === null;
}

/** How many of the agent's preferences the task meets (higher = offered first). */
export function preferenceScore(agentId: string, task: WorkClass, caps: Capabilities): number {
  const prefer = capabilityFor(agentId, caps)?.prefer;
  if (!prefer) return 0;
  const type = lc(task.type) || "feature";
  let score = 0;
  if (prefer.roles?.includes(roleOf(type))) score++;
  if (prefer.types?.includes(type)) score++;
  const est = lc(task.estimate);
  if (est && prefer.estimates?.includes(est)) score++;
  return score;
}

/** Cost tier for ordering: the capability override, else the harness tier. */
export function costTierOf(agentId: string, caps: Capabilities): number {
  return capabilityFor(agentId, caps)?.cost_tier ?? tierOf(agentId);
}

/** Stable reorder: most-preferred tasks first, original (priority) order kept
 *  within equal scores. */
export function orderByPreference<T extends WorkClass & { id: string }>(
  agentId: string,
  tasks: T[],
  caps: Capabilities,
): T[] {
  if (!caps.active) return tasks;
  return tasks
    .map((t, i) => ({ t, i, s: preferenceScore(agentId, t, caps) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map(x => x.t);
}

/** Dispatcher hooks for one task: `allow` filters candidates by capability,
 *  `cost` orders them by tier. Empty when no `capabilities` block is set, so
 *  routing is unchanged for policies that do not use it. */
export function capabilityRouting(task: WorkClass, caps: Capabilities): {
  allow?: (agentId: string) => boolean;
  cost?: (agentId: string) => number;
} {
  if (!caps.active) return {};
  return {
    allow: (agentId) => capabilityAllows(agentId, task, caps),
    cost: (agentId) => costTierOf(agentId, caps),
  };
}
