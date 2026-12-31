import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attestHarnesses, attestWithSmoke, initConfig, probeHarnesses, smokeHarness, SMOKE_FILE, SMOKE_PROMPT, unattendedIssue, validateConfig, which } from "../src/node-config.js";
import { nodeHarnessSchema, smokeBlocks } from "../src/node-protocol.js";
import { launchableHarnesses } from "../src/node-dispatch.js";
import { SMOKE_MCP_FILE } from "../src/node-smoke-mcp.js";

const tmp = () => mkdtempSync(join(tmpdir(), "uw-nodecfg-"));

/** Fake PATH dir with stub executables. */
function fakeBin(names: string[]) {
  const dir = tmp();
  for (const name of names) {
    const p = join(dir, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
  }
  return dir;
}

describe("which", () => {
  it("finds executables on PATH and absolute paths", () => {
    const bin = fakeBin(["stub-cli"]);
    expect(which("stub-cli", bin)).toBe(join(bin, "stub-cli"));
    expect(which(join(bin, "stub-cli"), "")).toBe(join(bin, "stub-cli"));
    expect(which("missing-cli", bin)).toBeNull();
    expect(which("packaged-install-agents", "")).toBe("packaged-install-agents");
  });
});

describe("validateConfig", () => {
  it("rejects a non-object config and missing workspaces", () => {
    expect(validateConfig(null).ok).toBe(false);
    expect(validateConfig({ workspaces: {} }).issues.some((i) => i.level === "error" && i.section === "workspaces")).toBe(true);
  });

  it("flags missing workspace paths and unresolvable executables as errors", () => {
    const bin = fakeBin(["echo"]);
    const report = validateConfig({
      workspaces: { home: "/nonexistent/path/xyz", ok: tmp() },
      scripts: { smoke: { executable: "echo" }, bad: { executable: "no-such-binary" } },
      harnesses: { ghost: { executable: "/absent/cli" } },
    }, bin);
    const errors = report.issues.filter((i) => i.level === "error");
    expect(report.ok).toBe(false);
    expect(errors.some((i) => i.id === "home")).toBe(true);
    expect(errors.some((i) => i.id === "bad")).toBe(true);
    expect(errors.some((i) => i.id === "ghost")).toBe(true);
    expect(errors.some((i) => i.id === "ok")).toBe(false);
    expect(errors.some((i) => i.id === "smoke")).toBe(false);
  });

  it("warns on out-of-range concurrency, unknown keys, and attestation drift", () => {
    const bin = fakeBin(["codex", "echo"]);
    const report = validateConfig({
      workspaces: { home: tmp() },
      scripts: { smoke: { executable: "echo" } },
      harnesses: { codex: { executable: join(bin, "codex") } },
      inventory: { harnesses: [{ id: "codex", installed: true, auth_status: "ready" }, { id: "ghost" }] },
      concurrency: 99,
      typo_key: true,
    }, bin);
    const warnings = report.issues.filter((i) => i.level === "warning");
    expect(report.ok).toBe(true);
    expect(warnings.some((i) => i.section === "concurrency")).toBe(true);
    expect(warnings.some((i) => i.message.includes("typo_key"))).toBe(true);
    expect(warnings.some((i) => i.id === "ghost" && i.message.includes("not in harnesses"))).toBe(true);
  });

  it("warns when a configured harness is not attested", () => {
    const bin = fakeBin(["codex"]);
    const report = validateConfig({
      workspaces: { home: tmp() },
      harnesses: { codex: { executable: join(bin, "codex") } },
    }, bin);
    expect(report.issues.some((i) => i.id === "codex" && i.message.includes("not attested"))).toBe(true);
  });
});

describe("initConfig + probeHarnesses", () => {
  it("produces a config that passes validate on the host", () => {
    const bin = fakeBin(["echo", "grok"]);
    const config = initConfig({ workspaces: { home: tmp() }, pathEnv: bin });
    const report = validateConfig(config, bin);
    expect(report.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(config.harnesses?.grok).toEqual({ executable: join(bin, "grok"), args: ["--permission-mode", "bypassPermissions", "--single"] });
  });

  it("prefers omni for harnesses without a single-prompt native form", () => {
    const bin = fakeBin(["omni", "codex", "kimi"]);
    const found = probeHarnesses(bin);
    expect(found.codex).toEqual({ executable: join(bin, "omni"), args: ["run", "--harness", "codex", "-p"] });
    expect(found.kimi).toEqual({ executable: join(bin, "omni"), args: ["run", "--harness", "kimi", "-p"] });
  });

  it("keeps native CLIs for harnesses with a known single-prompt form", () => {
    const bin = fakeBin(["omni", "grok", "agent"]);
    const found = probeHarnesses(bin);
    expect(found.grok).toEqual({ executable: join(bin, "grok"), args: ["--permission-mode", "bypassPermissions", "--single"] });
    expect(found.cursor).toEqual({ executable: join(bin, "agent"), args: ["-p", "--force", "--trust"] });
  });

  it("tags native devin with a -- prompt separator (gh-247)", () => {
    const bin = fakeBin(["omni", "devin"]);
    const found = probeHarnesses(bin);
    // Native devin CLI is preferred over omni (it has a single-prompt form)…
    expect(found.devin).toEqual({ executable: join(bin, "devin"), args: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"], promptSep: "--" });
    // …and the omni fallback for a devin whose native CLI is absent stays untouched.
    const omniOnly = fakeBin(["omni"]);
    expect(probeHarnesses(omniOnly).devin).toEqual({ executable: join(omniOnly, "omni"), args: ["run", "--harness", "devin-native", "-p"] });
  });
});

describe("attestHarnesses", () => {
  it("marks installed by executable resolution and preserves a still-valid ready", () => {
    const bin = fakeBin(["codex", "echo"]);
    const config = attestHarnesses({
      workspaces: { home: tmp() },
      harnesses: {
        codex: { executable: join(bin, "codex") },
        gone: { executable: "/absent/cli" },
      },
      inventory: { harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "unknown" } }] },
    }, bin);
    const hs = (config.inventory as any).harnesses;
    expect(hs.find((h: any) => h.id === "codex")).toMatchObject({ installed: true, auth_status: "ready" });
    expect(hs.find((h: any) => h.id === "gone")).toMatchObject({ installed: false, auth_status: "unknown" });
  });

  it("gh-799 Node DoR: config defects synthesize a blocking config smoke at attest", () => {
    const bin = fakeBin(["claude", "codex"]);
    const config = attestHarnesses({
      workspaces: { home: tmp() },
      harnesses: {
        // native claude without its unattended flag: every tool call refused
        claude: { executable: join(bin, "claude"), args: ["-p"] },
        // configured env path that does not exist on this host
        codex: { executable: join(bin, "codex"), env: { CODEX_HOME: "/nonexistent/.codex-seat-gmail" } },
      },
    }, bin);
    const hs = (config.inventory as any).harnesses;
    for (const id of ["claude", "codex"]) {
      const h = hs.find((x: any) => x.id === id);
      expect(h.installed, id).toBe(true);
      expect(h.smoke?.ok, id).toBe(false);
      expect(h.smoke?.kind, id).toBe("config");
      expect(h.auth_status, id).not.toBe("ready");
    }
    expect(hs.find((x: any) => x.id === "codex").smoke.detail).toContain("CODEX_HOME");
    // a fresh passing smoke proves the node anyway — config heuristics yield to evidence
    const proven = attestHarnesses({
      workspaces: { home: tmp() },
      harnesses: { claude: { executable: join(bin, "claude"), args: ["-p"] } },
    }, bin, { claude: { ok: true, at: "2026-12-31T00:00:00Z" } });
    expect((proven.inventory as any).harnesses[0]).toMatchObject({ auth_status: "ready", smoke: { ok: true } });
    // validate reports the missing env path as an error, not a warning
    const report = validateConfig({
      workspaces: { home: tmp() },
      harnesses: { codex: { executable: join(bin, "codex"), env: { CODEX_HOME: "/nonexistent/.codex-seat-gmail" } } },
    }, bin);
    expect(report.issues.some((i) => i.level === "error" && i.id === "codex" && i.message.includes("CODEX_HOME"))).toBe(true);
    expect(report.ok).toBe(false);
  });
});

/** Fake harness CLI with a given shell body (runs in the smoke scratch dir). */
function scriptBin(name: string, body: string) {
  const dir = tmp();
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return { dir, exe: p };
}

describe("gh-288 probe defaults", () => {
  it("native harness defaults are unattended (tool use without a terminal)", () => {
    const bin = fakeBin(["claude", "agent", "copilot", "grok", "devin", "cmdc", "perplexity"]);
    const found = probeHarnesses(bin);
    expect(found.claude.args).toEqual(["-p", "--dangerously-skip-permissions"]);
    expect(found.cursor.args).toEqual(["-p", "--force", "--trust"]);
    expect(found.copilot.args).toEqual(["--allow-all-tools", "-p"]);
    expect(found["command-code"].args).toEqual(["-t", "--yolo", "--print"]);
    expect(found.grok.args).toEqual(["--permission-mode", "bypassPermissions", "--single"]);
    expect(found.devin.args).toEqual(["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"]);
    expect(found["perplexity-agent"].args).toEqual(["--yolo", "-p"]);
    const report = validateConfig({ workspaces: { home: tmp() }, harnesses: found }, bin);
    expect(report.issues.filter((i) => i.section === "harnesses")).toEqual([]);
  });

  it("validate warns when a native harness lacks its unattended flag (the production failure)", () => {
    const bin = fakeBin(["claude", "agent", "omni"]);
    const report = validateConfig({
      workspaces: { home: tmp() },
      harnesses: {
        claude: { executable: join(bin, "claude"), args: ["-p"] },
        cursor: { executable: join(bin, "agent"), args: ["-p"] },
        codex: { executable: join(bin, "omni"), args: ["run", "--harness", "codex", "-p"] },
      },
    }, bin);
    const warn = report.issues.filter((i) => i.section === "harnesses");
    expect(warn.map((i) => i.id).sort()).toEqual(["claude", "cursor"]);
    expect(warn.find((i) => i.id === "claude")!.message).toContain("--dangerously-skip-permissions");
    const alt = validateConfig({ workspaces: { home: tmp() }, harnesses: { claude: { executable: join(bin, "claude"), args: ["-p", "--permission-mode", "bypassPermissions"] } } }, bin);
    expect(alt.issues.filter((i) => i.section === "harnesses")).toEqual([]);
  });

  it("gh-358 warns when grok, command-code, or cursor lack current unattended argv", () => {
    const bin = fakeBin(["grok", "cmdc", "agent"]);
    expect(unattendedIssue("grok", { executable: join(bin, "grok"), args: ["--single"] })).toContain("bypassPermissions");
    expect(unattendedIssue("command-code", { executable: join(bin, "cmdc"), args: ["-t", "--print"] })).toContain("--yolo");
    expect(unattendedIssue("cursor", { executable: join(bin, "agent"), args: ["-p", "--force"] })).toContain("--trust");
    expect(unattendedIssue("grok", { executable: join(bin, "grok"), args: ["--permission-mode", "bypassPermissions", "--single"] })).toBeNull();
    expect(unattendedIssue("command-code", { executable: join(bin, "cmdc"), args: ["-t", "--yolo", "--print"] })).toBeNull();
    expect(unattendedIssue("cursor", { executable: join(bin, "agent"), args: ["-p", "--force", "--trust"] })).toBeNull();
  });

  it("warns when perplexity-agent lacks --yolo (auto-approve), accepts --approval-mode yolo", () => {
    const bin = fakeBin(["perplexity"]);
    expect(unattendedIssue("perplexity-agent", { executable: join(bin, "perplexity"), args: ["-p"] })).toContain("--yolo");
    expect(unattendedIssue("perplexity-agent", { executable: join(bin, "perplexity"), args: ["-p", "--yolo"] })).toBeNull();
    expect(unattendedIssue("perplexity-agent", { executable: join(bin, "perplexity"), args: ["-p", "--approval-mode", "yolo"] })).toBeNull();
  });

  it("gh-447 warns when native devin lacks the non-interactive workspace-trust bypass", () => {
    const bin = fakeBin(["devin"]);
    expect(unattendedIssue("devin", { executable: join(bin, "devin"), args: ["-p"] })).toContain("--respect-workspace-trust false");
    expect(unattendedIssue("devin", {
      executable: join(bin, "devin"),
      args: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"],
    })).toBeNull();
  });
});

describe("gh-288 smoke attestation", () => {
  it("gh-447 exercises the configured prompt separator exactly like launch-agent argv", async () => {
    let argv: string[] = [];
    const r = await smokeHarness(
      { executable: "/bin/devin", args: ["--permission-mode", "dangerous", "--respect-workspace-trust", "false", "--print"], promptSep: "--" },
      { run: async (plan) => { argv = plan.args; writeFileSync(join(plan.cwd, SMOKE_FILE), "UW-SMOKE-OK"); return { status: "done", result: "ok" }; } },
    );
    expect(r).toMatchObject({ ok: true });
    expect(argv.slice(-2)).toEqual(["--", SMOKE_PROMPT]);
  });

  it("passes only when the harness actually performed the file write", async () => {
    const good = scriptBin("claude", `echo UW-SMOKE-OK > ${SMOKE_FILE}; echo done`);
    expect(await smokeHarness({ executable: good.exe, args: ["-p", "--dangerously-skip-permissions"] })).toMatchObject({ ok: true });
  });

  it("exit 0 without the side effect is a config failure (permission-refused tools)", async () => {
    const talker = scriptBin("claude", `echo "I need permission to write files."`);
    const r = await smokeHarness({ executable: talker.exe, args: ["-p"] });
    expect(r).toMatchObject({ ok: false, kind: "config" });
    expect(r.detail).toContain("tool use blocked");
  });

  it("classifies failing exits: permission refusal → config, 401 → auth, limit → rate_limit", async () => {
    const perm = scriptBin("claude", `echo "Claude requested permissions to write to uw-smoke.txt, but you haven't granted it yet." >&2; exit 1`);
    expect(await smokeHarness({ executable: perm.exe })).toMatchObject({ ok: false, kind: "config" });
    const auth = scriptBin("claude", `echo "HTTP 401 unauthorized"; exit 1`);
    expect(await smokeHarness({ executable: auth.exe })).toMatchObject({ ok: false, kind: "auth" });
    const lim = scriptBin("claude", `echo "You've hit your usage limit · resets in 2 hours"; exit 1`);
    expect(await smokeHarness({ executable: lim.exe })).toMatchObject({ ok: false, kind: "rate_limit" });
  });

  it("attest: pass → ready; config fail → unknown and sticks; auth → missing; quota → exhausted with reset", () => {
    const bin = fakeBin(["claude", "grok", "agent", "copilot"]);
    const at = "2026-11-29T00:00:00.000Z";
    const now = Date.parse(at);
    const cfg = {
      workspaces: { home: tmp() },
      harnesses: {
        claude: { executable: join(bin, "claude") }, grok: { executable: join(bin, "grok") },
        cursor: { executable: join(bin, "agent") }, copilot: { executable: join(bin, "copilot") },
      },
      // claude was hand-marked ready before — a failed smoke must still demote it.
      inventory: { harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] },
    };
    const attested = attestHarnesses(cfg, bin, {
      claude: { ok: false, at, kind: "config", detail: "tool use blocked" },
      grok: { ok: true, at },
      cursor: { ok: false, at, kind: "auth", detail: "401" },
      copilot: { ok: false, at, kind: "rate_limit", detail: "resets in 3 hours" },
    }, now);
    const hs = (attested.inventory as any).harnesses;
    const get = (id: string) => hs.find((h: any) => h.id === id);
    expect(get("claude")).toMatchObject({ auth_status: "unknown", smoke: { ok: false, kind: "config" } });
    expect(get("grok")).toMatchObject({ auth_status: "ready", smoke: { ok: true } });
    expect(get("cursor")).toMatchObject({ auth_status: "missing" });
    expect(get("copilot")).toMatchObject({ auth_status: "ready", quota: { state: "exhausted", resets_at: new Date(now + 3 * 3_600_000).toISOString() } });
    // A plain re-attest (no fresh smoke) keeps the failure and the demotion.
    const again = (attestHarnesses({ ...cfg, inventory: { harnesses: hs.map((h: any) => h.id === "claude" ? { ...h, auth_status: "ready" } : h) } }, bin).inventory as any).harnesses;
    expect(again.find((h: any) => h.id === "claude")).toMatchObject({ auth_status: "unknown", smoke: { ok: false } });
    // Every attested entry round-trips the strict wire schema.
    for (const h of again) expect(nodeHarnessSchema.safeParse(h).success).toBe(true);
  });

  it("attestWithSmoke runs each installed harness through its configured argv", async () => {
    const good = scriptBin("grok", `[ "$1" = "--single" ] && echo UW-SMOKE-OK > ${SMOKE_FILE}`);
    const bad = scriptBin("claude", `echo answered`);
    const seen: string[] = [];
    // gh-453: harnesses passing the file-write smoke advance to an MCP smoke
    // whose .mcp.json points at a stub server — act like a real harness and
    // make the call, writing the returned marker.
    const runMcp = async (plan: { executable: string; args: string[]; cwd: string; env?: Record<string, string> }) => {
      const cfg = JSON.parse(readFileSync(join(plan.cwd, ".mcp.json"), "utf8"));
      const server = cfg.mcpServers.underwright;
      // Harnesses expand ${VAR} in configured headers from their launch env.
      const expand = (v: string) => v.replace(/\$\{(\w+)\}/g, (_, k) => plan.env?.[k] ?? "");
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, expand(String(v))])) };
      const post = (body: object) => fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) }).then((r) => r.text());
      const reply = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "smoke_marker", arguments: {} } });
      const marker = JSON.parse(reply.match(/data: (.*)/)?.[1] ?? "{}").result?.content?.[0]?.text;
      if (marker) writeFileSync(join(plan.cwd, SMOKE_MCP_FILE), marker);
      return { status: "done" as const, result: marker ?? "" };
    };
    const config = await attestWithSmoke({
      workspaces: { home: tmp() },
      harnesses: { grok: { executable: good.exe, args: ["--single"] }, claude: { executable: bad.exe, args: ["-p"] }, ghost: { executable: "/absent/cli" } },
    }, { pathEnv: "", runMcp, onResult: (id) => seen.push(id) });
    expect(seen.sort()).toEqual(["claude", "grok"]);
    const hs = (config.inventory as any).harnesses;
    expect(hs.find((h: any) => h.id === "grok")).toMatchObject({ auth_status: "ready", smoke: { ok: true } });
    expect(hs.find((h: any) => h.id === "claude")).toMatchObject({ auth_status: "unknown", smoke: { ok: false, kind: "config" } });
    expect(hs.find((h: any) => h.id === "ghost").smoke).toBeUndefined();
  });

  it("routing never selects a harness whose last smoke failed for a non-quota reason", () => {
    const caps = {
      harnesses: [
        { id: "claude", installed: true, auth_status: "ready", smoke: { ok: false, at: "x", kind: "config" } },
        { id: "codex", installed: true, auth_status: "ready", smoke: { ok: true, at: "x" } },
        { id: "grok", installed: true, auth_status: "ready" },
      ],
    };
    expect(launchableHarnesses(JSON.stringify(caps), ["claude", "codex", "grok"])).toEqual(["codex", "grok"]);
    expect(smokeBlocks({ smoke: { ok: false, kind: "rate_limit" } })).toBe(false);
    expect(smokeBlocks({ smoke: { ok: false, kind: "other" } })).toBe(true);
  });
});
