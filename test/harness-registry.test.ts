import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HARNESS_TIERS as dispatcherTiers } from "../src/dispatcher.js";
import {
  HARNESS_BINARIES,
  HARNESS_DEFS,
  HARNESS_TIERS,
  NATIVE_ARGS,
  OMNIGENT_HARNESS_SUPPORT,
  OMNI_HARNESSES,
  PACKAGED_INSTALL_HARNESSES,
  PER_REQUEST_BILLING_HARNESSES,
  SEAT_REMEDIATION_HINTS,
} from "../src/harness-registry.js";
import { NATIVE_ARGS as nodeNativeArgs, PER_REQUEST_BILLING_HARNESSES as nodeBilling, probeHarnesses, unattendedIssue } from "../src/node-config.js";
import { planTask } from "../src/node-executors.js";
import { OMNIGENT_HARNESS_SUPPORT as runnerCoverage } from "../src/runner.js";
import { SEAT_REMEDIATION_HINTS as seatHints } from "../src/seat-states.js";

const LEGACY_BINARIES: Record<string, string[]> = {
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
};

const LEGACY_NATIVE: Record<string, string[]> = {
  claude: ["-p", "--dangerously-skip-permissions"],
  grok: ["--permission-mode", "bypassPermissions", "--single"],
  "command-code": ["-t", "--yolo", "--print"],
  cursor: ["-p", "--force", "--trust"],
  copilot: ["--allow-all-tools", "-p"],
  devin: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"],
  "perplexity-agent": ["--yolo", "-p"],
};

const LEGACY_TIERS: Record<string, number> = {
  devin: 0,
  cmdc: 0,
  opencode: 0,
  codex: 1,
  grok: 1,
  "perplexity-agent": 1,
  claude: 2,
  agy: 2,
  kimi: 2,
  copilot: 2,
};

const LEGACY_HINTS: Record<string, string> = {
  codex: "run `codex login --device-auth` on headless nodes (or `codex login` on a desktop)",
  claude: "run `claude auth login` and use its browserless paste-code flow on headless nodes",
  antigravity: "run `agy login --no-browser` on headless nodes (or `agy login` on a desktop)",
  kimi: "run `kimi login` for the native device-code flow",
  opencode: "run `opencode auth login` and choose the provider's device/headless or API-key method",
  "command-code": "export COMMAND_CODE_API_KEY for headless auth, or run `cmd login`/`cmdc login` on a desktop",
  cline: "run `cline auth` and choose a provider/API-key flow; there is no universal device-code login",
  grok: "run `grok login --device-auth` in a headless session (or `grok login` on a desktop)",
  cursor: "run `NO_OPEN_BROWSER=1 agent login` for a printed URL in headless sessions",
  kilo: "run `kilo account login --device` for Kilo account device auth, or `kilo auth` for provider keys",
  perplexity: "run `pplx auth login`, or export PERPLEXITY_API_KEY (perplexity.ai/settings/api)",
  "perplexity-agent": "export PERPLEXITY_API_KEY, or /auth inside the TUI",
  copilot: "run `copilot login --device-code` on headless nodes, or export COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN",
  muse: "run `muse login` and approve the code in a browser on any device, or export META_API_KEY",
};

const LEGACY_PACKAGED = [
  "codex", "claude", "antigravity", "kimi", "opencode", "command-code",
  "cline", "grok", "cursor", "kilo", "perplexity-agent", "copilot",
];

function fakeBin(names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "uw-harness-"));
  for (const name of names) {
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
  }
  return dir;
}

describe("harness registry derives the legacy maps", () => {
  it("keeps existing binary lists, native argv, tiers, hints, coverage, and billing", () => {
    for (const [id, bins] of Object.entries(LEGACY_BINARIES)) expect(HARNESS_BINARIES[id]).toEqual(bins);
    expect(HARNESS_BINARIES.kilo).toBeUndefined();
    for (const [id, args] of Object.entries(LEGACY_NATIVE)) expect(NATIVE_ARGS[id]).toEqual(args);
    for (const [id, tier] of Object.entries(LEGACY_TIERS)) expect(HARNESS_TIERS[id]).toBe(tier);
    expect(HARNESS_TIERS["command-code"]).toBeUndefined();
    expect(HARNESS_TIERS.cursor).toBeUndefined();
    for (const [id, hint] of Object.entries(LEGACY_HINTS)) expect(SEAT_REMEDIATION_HINTS[id]).toBe(hint);
    expect(OMNI_HARNESSES).toEqual({
      codex: "codex", kimi: "kimi", grok: "grok", cursor: "cursor",
      agy: "antigravity", opencode: "opencode-native", copilot: "copilot",
      devin: "devin-native", pi: "pi",
    });
    expect(OMNIGENT_HARNESS_SUPPORT).toEqual({
      codex: true,
      "claude-sdk": true,
      cmdc: false,
      "perplexity-agent": false,
      copilot: false,
    });
    expect([...PER_REQUEST_BILLING_HARNESSES]).toEqual(["perplexity-agent", "perplexity", "pplx"]);
    for (const id of LEGACY_PACKAGED) expect(PACKAGED_INSTALL_HARNESSES).toContain(id);
    expect(PACKAGED_INSTALL_HARNESSES.filter((id) => !LEGACY_PACKAGED.includes(id)).sort()).toEqual(["devin", "genie", "muse"]);
  });

  it("re-exports the same objects the old modules published", () => {
    expect(dispatcherTiers).toBe(HARNESS_TIERS);
    expect(seatHints).toBe(SEAT_REMEDIATION_HINTS);
    expect(runnerCoverage).toBe(OMNIGENT_HARNESS_SUPPORT);
    expect(nodeNativeArgs).toBe(NATIVE_ARGS);
    expect(nodeBilling).toBe(PER_REQUEST_BILLING_HARNESSES);
  });
});

describe("muse, cline, and genie", () => {
  it("registers each once with native unattended argv, a seat hint, and tier 1", () => {
    for (const id of ["muse", "cline", "genie"] as const) {
      expect(HARNESS_DEFS.filter((def) => def.id === id)).toHaveLength(1);
      expect(HARNESS_TIERS[id]).toBe(1);
      expect(SEAT_REMEDIATION_HINTS[id].length).toBeGreaterThan(0);
      expect(NATIVE_ARGS[id]?.length).toBeGreaterThan(0);
    }
    expect(NATIVE_ARGS.muse).toEqual(["exec", "--yolo"]);
    expect(NATIVE_ARGS.cline).toEqual(["--yolo"]);
    expect(NATIVE_ARGS.genie).toEqual(["exec", "--dangerously-bypass-approvals-and-sandbox"]);
    expect(SEAT_REMEDIATION_HINTS.genie).toContain("databricks auth login");
    expect(SEAT_REMEDIATION_HINTS.genie).toContain("--use-device-code");
  });

  it("probe resolves their native argv and still prefers omni for codex", () => {
    const bin = fakeBin(["omni", "genie", "muse", "cline", "codex", "kilo"]);
    const found = probeHarnesses(bin);
    expect(found.genie).toEqual({
      executable: join(bin, "genie"),
      args: ["exec", "--dangerously-bypass-approvals-and-sandbox"],
    });
    expect(found.muse).toEqual({ executable: join(bin, "muse"), args: ["exec", "--yolo"] });
    expect(found.cline).toEqual({ executable: join(bin, "cline"), args: ["--yolo"] });
    expect(found.codex).toEqual({ executable: join(bin, "omni"), args: ["run", "--harness", "codex", "-p"] });
    expect(found.kilo).toBeUndefined();
  });

  it("flags genie and muse entries that omit the bypass flag", () => {
    const bin = fakeBin(["genie", "muse", "omni"]);
    expect(unattendedIssue("genie", { executable: join(bin, "genie"), args: ["exec"] }))
      .toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec"] })).toContain("--yolo");
    expect(unattendedIssue("genie", {
      executable: join(bin, "genie"),
      args: ["exec", "--dangerously-bypass-approvals-and-sandbox"],
    })).toBeNull();
    expect(unattendedIssue("muse", { executable: join(bin, "muse"), args: ["exec", "--yolo"] })).toBeNull();
    expect(unattendedIssue("muse", { executable: join(bin, "omni"), args: ["run", "--harness", "muse"] })).toBeNull();
    expect(unattendedIssue("genie", { executable: join(bin, "omni"), args: ["exec"] })).toBeNull();
  });

  it("allows packaged install of muse and genie and still rejects an unknown id", () => {
    const policy = { allowed_task_types: ["install-harness"] as ["install-harness"], workspace_ids: [] as string[], repository_ids: [] as string[] };
    const planFor = (harness: string) => planTask(
      { id: "fixture", type: "install-harness", params: { harness } },
      policy,
      { workspaces: {}, installers: { [harness]: { executable: "packaged-install-agents" } } },
    );
    expect(planFor("muse").args).toContain("muse");
    expect(planFor("genie").args).toContain("genie");
    expect(planFor("codex").args).toContain("codex");
    expect(() => planFor("not-a-harness")).toThrow(/unsupported packaged harness/);
  });
});
