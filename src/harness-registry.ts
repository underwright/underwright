/**
 * One declarative entry per harness. The maps below are derived — do not
 * re-declare them in node-config, the dispatcher, seat hints, the packaged
 * installer allowlist, or the runner coverage table.
 *
 * A new harness is one entry here, one install-agents.sh pass, one validator
 * stub, and one node-config entry per host. See docs/adding-a-harness.md.
 *
 * Existing ids keep their argv, tier, hint, and coverage. Kilo has no native
 * argv until its binary can be inspected on a fleet host (gh-732).
 */

const has = (args: readonly string[], flag: string) => args.includes(flag);
const pair = (args: readonly string[], flag: string, value: string) =>
  has(args, `${flag}=${value}`) || args.some((arg, i) => arg === flag && args[i + 1] === value);

export interface HarnessUnattended {
  ok: (args: readonly string[]) => boolean;
  hint: string;
}

export interface HarnessDef {
  id: string;
  /** Candidate executables, preference order. Omit when this id is not probed. */
  binaries?: readonly string[];
  /** Native unattended argv. Presence selects the vendor CLI over omnigent. */
  nativeArgs?: readonly string[];
  unattended?: HarnessUnattended;
  /** Placed between config args and the prompt (gh-247). */
  promptSep?: string;
  /** omnigent `--harness` name used when this id has no native argv. */
  omni?: string;
  /**
   * Built-in runner coverage (`OMNIGENT_HARNESS_SUPPORT`). Set only for ids
   * that were already in that table — policy `harness_matrix.coverage` overrides it.
   */
  omniCoverage?: boolean;
  /** 0 free, 1 low, 2 high. Omit and `tierOf` keeps its default of 1. */
  tier?: number;
  seatHint?: string;
  /** Seat-hint key when it is not `id` (`agy` → `antigravity`). */
  seatId?: string;
  /** Included in the packaged `install-agents.sh` allowlist. */
  packaged?: boolean;
  /** Allowlist id when it is not `id`. */
  packagedId?: string;
  /** Attestation billing ids, including aliases that are not harness ids. */
  billingIds?: readonly string[];
}

export const HARNESS_DEFS: readonly HarnessDef[] = [
  {
    id: "claude",
    binaries: ["claude"],
    nativeArgs: ["-p", "--dangerously-skip-permissions"],
    unattended: {
      ok: (a) => has(a, "--dangerously-skip-permissions") || pair(a, "--permission-mode", "bypassPermissions"),
      hint: "--dangerously-skip-permissions",
    },
    tier: 2,
    seatHint: "run `claude auth login` and use its browserless paste-code flow on headless nodes",
    packaged: true,
  },
  {
    id: "codex",
    binaries: ["codex"],
    omni: "codex",
    omniCoverage: true,
    tier: 1,
    seatHint: "run `codex login --device-auth` on headless nodes (or `codex login` on a desktop)",
    packaged: true,
  },
  {
    id: "grok",
    binaries: ["grok"],
    nativeArgs: ["--permission-mode", "bypassPermissions", "--single"],
    unattended: {
      ok: (a) => has(a, "--always-approve") || pair(a, "--permission-mode", "bypassPermissions"),
      hint: "--permission-mode bypassPermissions",
    },
    omni: "grok",
    tier: 1,
    seatHint: "run `grok login --device-auth` in a headless session (or `grok login` on a desktop)",
    packaged: true,
  },
  {
    id: "agy",
    binaries: ["agy", "antigravity"],
    omni: "antigravity",
    tier: 2,
    seatId: "antigravity",
    seatHint: "run `agy login --no-browser` on headless nodes (or `agy login` on a desktop)",
    packaged: true,
    packagedId: "antigravity",
  },
  {
    id: "kimi",
    binaries: ["kimi"],
    omni: "kimi",
    tier: 2,
    seatHint: "run `kimi login` for the native device-code flow",
    packaged: true,
  },
  {
    id: "command-code",
    binaries: ["cmdc", "command-code"],
    nativeArgs: ["-t", "--yolo", "--print"],
    unattended: { ok: (a) => has(a, "--yolo"), hint: "--yolo" },
    seatHint: "export COMMAND_CODE_API_KEY for headless auth, or run `cmd login`/`cmdc login` on a desktop",
    packaged: true,
  },
  {
    id: "cursor",
    binaries: ["agent", "cursor-agent"],
    nativeArgs: ["-p", "--force", "--trust"],
    unattended: {
      ok: (a) => has(a, "--trust") || has(a, "--yolo") || has(a, "-f"),
      hint: "--trust",
    },
    omni: "cursor",
    seatHint: "run `NO_OPEN_BROWSER=1 agent login` for a printed URL in headless sessions",
    packaged: true,
  },
  {
    id: "devin",
    binaries: ["devin"],
    nativeArgs: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"],
    unattended: {
      ok: (a) => pair(a, "--respect-workspace-trust", "false"),
      hint: "--respect-workspace-trust false",
    },
    promptSep: "--",
    omni: "devin-native",
    tier: 0,
    packaged: true,
  },
  {
    id: "copilot",
    binaries: ["copilot"],
    nativeArgs: ["--allow-all-tools", "-p"],
    unattended: {
      ok: (a) => a.some((x) => x === "--allow-all-tools" || x === "--allow-all" || x === "--yolo"),
      hint: "--allow-all-tools",
    },
    omni: "copilot",
    omniCoverage: false,
    tier: 2, // premium-request quota — aligned with PR #213's retiering
    seatHint: "run `copilot login --device-code` on headless nodes, or export COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN",
    packaged: true,
  },
  {
    id: "opencode",
    binaries: ["opencode"],
    omni: "opencode-native",
    tier: 0,
    seatHint: "run `opencode auth login` and choose the provider's device/headless or API-key method",
    packaged: true,
  },
  {
    id: "pi",
    binaries: ["pi"],
    omni: "pi",
  },
  {
    id: "perplexity-agent",
    binaries: ["perplexity"],
    nativeArgs: ["--yolo", "-p"],
    unattended: {
      ok: (a) => has(a, "--yolo") || has(a, "-y") || pair(a, "--approval-mode", "yolo"),
      hint: "--yolo",
    },
    omniCoverage: false,
    tier: 1,
    seatHint: "export PERPLEXITY_API_KEY, or /auth inside the TUI",
    packaged: true,
    billingIds: ["perplexity-agent", "perplexity", "pplx"],
  },
  {
    // pplx is a separate installer id and seat. It is not a probed harness.
    id: "perplexity",
    seatHint: "run `pplx auth login`, or export PERPLEXITY_API_KEY (perplexity.ai/settings/api)",
  },
  {
    // No native argv: the kilo binary is not inspectable on a fleet host yet.
    id: "kilo",
    seatHint: "run `kilo account login --device` for Kilo account device auth, or `kilo auth` for provider keys",
    packaged: true,
  },
  {
    id: "cline",
    binaries: ["cline"],
    // `cline --help`: a prompt runs in yolo mode; `--yolo` is the unsupervised flag.
    nativeArgs: ["--yolo"],
    unattended: {
      ok: (a) => has(a, "--yolo") || pair(a, "--auto-approve", "true"),
      hint: "--yolo",
    },
    tier: 1,
    seatHint: "run `cline auth` and choose a provider/API-key flow; there is no universal device-code login",
    packaged: true,
  },
  {
    id: "muse",
    binaries: ["muse"],
    // `muse exec` is headless. `--yolo` disables approval, the sandbox, and the trust prompt.
    nativeArgs: ["exec", "--yolo"],
    unattended: { ok: (a) => has(a, "--yolo"), hint: "--yolo" },
    tier: 1,
    seatHint: "run `muse login` and approve the code in a browser on any device, or export META_API_KEY",
    packaged: true,
  },
  {
    id: "genie",
    binaries: ["genie"],
    // Alan decision 2026-12-22: fleet jobs use the Codex-style full bypass.
    nativeArgs: ["exec", "--dangerously-bypass-approvals-and-sandbox"],
    unattended: {
      ok: (a) => has(a, "--dangerously-bypass-approvals-and-sandbox"),
      hint: "--dangerously-bypass-approvals-and-sandbox",
    },
    // Genie pay-as-you-go shares the free monthly Genie allowance. Tier 1:
    // quota-bound, same band as grok and perplexity-agent. Not omnigent.
    tier: 1,
    seatHint: "run `databricks auth login --host <workspace-url> --profile <name> --use-device-code` on headless nodes (or `databricks auth login --host <workspace-url>` on a desktop)",
    packaged: true,
  },
  {
    // Agent ids are `cmdc@host`, not `command-code@host`.
    id: "cmdc",
    omniCoverage: false,
    tier: 0,
  },
  {
    id: "claude-sdk",
    omniCoverage: true,
  },
];

function fromDefs<T>(pick: (def: HarnessDef) => [string, T] | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const def of HARNESS_DEFS) {
    const chosen = pick(def);
    if (chosen) out[chosen[0]] = chosen[1];
  }
  return out;
}

export const HARNESS_BINARIES: Record<string, string[]> = fromDefs((def) =>
  def.binaries ? [def.id, [...def.binaries]] : undefined);

export const NATIVE_ARGS: Record<string, string[]> = fromDefs((def) =>
  def.nativeArgs ? [def.id, [...def.nativeArgs]] : undefined);

export const UNATTENDED: Record<string, HarnessUnattended> = fromDefs((def) =>
  def.unattended ? [def.id, def.unattended] : undefined);

export const PROMPT_SEP: Record<string, string> = fromDefs((def) =>
  def.promptSep ? [def.id, def.promptSep] : undefined);

export const OMNI_HARNESSES: Record<string, string> = fromDefs((def) =>
  def.omni ? [def.id, def.omni] : undefined);

export const HARNESS_TIERS: Readonly<Record<string, number>> = fromDefs((def) =>
  def.tier !== undefined ? [def.id, def.tier] : undefined);

export const SEAT_REMEDIATION_HINTS: Record<string, string> = fromDefs((def) =>
  def.seatHint ? [def.seatId ?? def.id, def.seatHint] : undefined);

export const PACKAGED_INSTALL_HARNESSES: readonly string[] = HARNESS_DEFS.flatMap((def) =>
  def.packaged ? [def.packagedId ?? def.id] : []);

export const PER_REQUEST_BILLING_HARNESSES = new Set<string>(
  HARNESS_DEFS.flatMap((def) => def.billingIds ?? []),
);

export const OMNIGENT_HARNESS_SUPPORT: Record<string, boolean> = fromDefs((def) =>
  def.omniCoverage !== undefined ? [def.id, def.omniCoverage] : undefined);

const isNative = (id: string, executable: string) => {
  const base = executable.split(/[\\/]/).pop() ?? executable;
  return (HARNESS_BINARIES[id] ?? []).includes(base);
};

/** Missing-unattended-flag diagnosis for a harness entry, or null when fine/unknown. */
export function unattendedIssue(id: string, h: { executable?: string; args?: string[] } | undefined): string | null {
  const rule = UNATTENDED[id];
  if (!rule || !h?.executable || !isNative(id, h.executable)) return null;
  return rule.ok(h.args ?? []) ? null
    : `harness "${id}" args lack ${rule.hint} — non-interactive jobs will have every tool call refused (recommended: ${JSON.stringify(NATIVE_ARGS[id])})`;
}
