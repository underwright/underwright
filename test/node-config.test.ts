import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attestHarnesses, attestWithSmoke, initConfig, probeHarnesses, smokeHarness, SMOKE_FILE, validateConfig, which } from "../src/node-config.js";
import { nodeHarnessSchema, smokeBlocks } from "../src/node-protocol.js";
import { launchableHarnesses } from "../src/node-dispatch.js";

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

  it("NATIVE_ARGS: command-code unattended argv accepted", () => {
    const cfg: ExecutorConfig = {
      workspaces: { home: tmp() },
      harnesses: { "command-code": { executable: "/absent/cli", args: ["-p", "--yolo"] } },
      inventory: { harnesses: [{ id: "command-code", installed: true, auth_status: "ready" }] },
    };
    const result = validateConfig(cfg, "");
    // command-code with -p --yolo should have no unattended warning
    const uwIssues = result.issues.filter((i: any) => i.id === "unattended");
    expect(uwIssues).toHaveLength(0);
  });

  it("NATIVE_ARGS: cursor unattended argv with --force accepted", () => {
    const cfg: ExecutorConfig = {
      workspaces: { home: tmp() },
      harnesses: { cursor: { executable: "/absent/cli", args: ["-p", "--force"] } },
      inventory: { harnesses: [{ id: "cursor", installed: true, auth_status: "ready" }] },
    };
    const result = validateConfig(cfg, "");
    const uwIssues = result.issues.filter((i: any) => i.id === "unattended");
    expect(uwIssues).toHaveLength(0);
  });

  it("NATIVE_ARGS: grok unattended argv --single accepted", () => {
    const cfg: ExecutorConfig = {
      workspaces: { home: tmp() },
      harnesses: { grok: { executable: "/absent/cli", args: ["--single"] } },
      inventory: { harnesses: [{ id: "grok", installed: true, auth_status: "ready" }] },
    };
    const result = validateConfig(cfg, "");
    const uwIssues = result.issues.filter((i: any) => i.id === "unattended");
    expect(uwIssues).toHaveLength(0);
  });

  it("unattendedIssue: command-code args lack -p --yolo warning", () => {
    const issue = unattendedIssue("command-code", { executable: "/absent/cli", args: [] });
    expect(issue).not.toBeNull();
    expect(issue).toContain('-p --yolo');
  });

  it("unattendedIssue: cursor args lack --force warning", () => {
    const issue = unattendedIssue("cursor", { executable: "/absent/cli", args: [] });
    expect(issue).not.toBeNull();
    expect(issue).toContain('--force');
  });

  it("unattendedIssue: grok args lack --single warning", () => {
    const issue = unattendedIssue("grok", { executable: "/absent/cli", args: [] });
    expect(issue).not.toBeNull();
    expect(issue).toContain('--single');
  });
});

describe("routing never selects a harness whose last smoke failed for a non-quota reason", () => {
  it("selects only harnesses with passing smoke", () => {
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
