import { describe, expect, it } from "vitest";
import { aggregateProviders, classifyFailure, classifyJobOutcome } from "../src/provider-health.js";

it("classifies execution failures into provider issue buckets", () => {
  expect(classifyFailure("Error: inner executor error: Your workspace is out of credits.; codexErrorInfo=usageLimitExceeded")).toBe("billing");
  expect(classifyFailure("You've hit your 5-hour limit · resets 8:50am (America/New_York)")).toBe("rate_limit");
  expect(classifyFailure("error: a value is required for '--single <PROMPT>' but none was supplied")).toBe("config");
  expect(classifyFailure("the REPL-only option(s) -p/--prompt have no effect there")).toBe("config");
  expect(classifyFailure("AntigravityExecutor requires the 'google-antigravity' package")).toBe("config");
  expect(classifyFailure("aborted")).toBe("aborted");
  expect(classifyFailure("HTTP 401 unauthorized")).toBe("auth");
  expect(classifyFailure("something weird")).toBe("other");
  expect(classifyFailure(null)).toBe("other");
});

it("gh-801: classifyJobOutcome gives failed jobs a retry disposition, not exit_nonzero", () => {
  // quota wordings that used to hide in exit_nonzero (live tails, 2026-12-31)
  expect(classifyJobOutcome("Error: Agent error: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage")).toBe("quota_exhausted");
  expect(classifyJobOutcome("ERROR: Your workspace is out of credits. Add credits to continue. tokens used 8,599")).toBe("quota_exhausted");
  // broken node environment — the node is the problem, not the task
  expect(classifyJobOutcome('could not create PATH aliases: CODEX_HOME points to "/home/alan/.codex-seat-gmail", but that path does not exist')).toBe("env_broken");
  expect(classifyJobOutcome("bash: kilo: command not found")).toBe("env_broken");
  // harness launched without non-interactive permission args
  expect(classifyJobOutcome("Error: run ended with an auto-rejected permission; pass --auto for autonomous use")).toBe("permission_refused");
  expect(classifyJobOutcome("HTTP 401 unauthorized")).toBe("auth");
  // genuine work failure stays work; empty/unknown stays unclassified (caller keeps reported reason)
  expect(classifyJobOutcome("FAIL test/foo.test.ts > adds numbers: expected 3, got 4")).toBe("work_failed");
  expect(classifyJobOutcome("")).toBeNull();
  expect(classifyJobOutcome(null)).toBeNull();
});

it("aggregates attested quota, job activity, and issues per provider", () => {
  const nodes = [
    { name: "desktop", harnesses: [
      { id: "claude", installed: true, auth_status: "ready", quota: { state: "exhausted", resets_at: "2026-11-16T16:46:00Z" } },
      { id: "grok", installed: true, auth_status: "ready", quota: { state: "unknown" } },
      { id: "opencode", installed: false, auth_status: "unknown", quota: { state: "unknown" } }, // not installed → skipped
    ] },
    { name: "laptop", harnesses: [
      { id: "claude", installed: true, auth_status: "ready", quota: { state: "unknown" } },
      { id: "grok", installed: true, auth_status: "unknown", quota: { state: "unknown" } },
    ] },
  ];
  const failures = [
    { agent_id: "codex@desktop", result: "x\nYour workspace is out of credits", finished_at: "2026-11-15T13:00:00Z" },
    { agent_id: "codex@desktop", result: "x\nusageLimitExceeded", finished_at: "2026-11-15T13:05:00Z" },
    { agent_id: "claude@laptop", result: "x\nYou've hit your 5-hour limit · resets 8:50am", finished_at: "2026-11-15T13:10:00Z" },
  ];
  const counts = [
    { agent_id: "codex@desktop", status: "failed", n: 7 },
    { agent_id: "claude@laptop", status: "done", n: 2 },
    { agent_id: "grok@desktop", status: "failed", n: 3 },
  ];

  const rows = aggregateProviders(nodes, failures, counts, Date.parse("2026-11-15T13:20:00Z"));
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));

  expect(byId.claude.nodes).toBe(2);
  expect(byId.claude.ready).toBe(1);          // desktop exhausted+past-reset? no — future reset → blocked; laptop ready
  expect(byId.claude.exhausted).toBe(1);
  expect(byId.claude.resets_at).toBe("2026-11-16T16:46:00Z");
  expect(byId.claude.jobs_6h.done).toBe(2);
  expect(byId.claude.issues[0].kind).toBe("rate_limit");

  expect(byId.grok.nodes).toBe(2);
  expect(byId.grok.ready).toBe(1);            // desktop auth ready; laptop auth unknown → not ready
  expect(byId.grok.jobs_6h.failed).toBe(3);

  expect(byId.codex.nodes).toBe(0);           // never attested installed — jobs still surface it
  expect(byId.codex.jobs_6h.failed).toBe(7);
  expect(byId.codex.issues[0].kind).toBe("billing");
  expect(byId.codex.issues[0].count).toBe(2);
  expect(byId.codex.issues[0].last_msg).toBe("usageLimitExceeded"); // newer failure wins excerpt

  expect(byId.opencode).toBeUndefined();       // not installed anywhere

  // billing sorts first (severity), before clean providers
  expect(rows[0].id).toBe("codex");
});

it("treats exhausted with a past resets_at as usable again", () => {
  const rows = aggregateProviders(
    [{ name: "n", harnesses: [{ id: "grok", installed: true, auth_status: "ready", quota: { state: "exhausted", resets_at: "2026-11-10T00:00:00Z" } }] }],
    [], [], Date.parse("2026-11-15T13:20:00Z"));
  expect(rows[0].ready).toBe(1);
  expect(rows[0].exhausted).toBe(1);          // still declared exhausted, but allowed
  expect(rows[0].resets_at).toBeNull();        // reset is past → nothing upcoming
});

it("parses reset times from provider error text", async () => {
  const { parseResetAt } = await import("../src/provider-health.js");
  const now = Date.parse("2026-11-15T20:00:00Z");
  expect(parseResetAt("resets 2026-11-16T16:46:00Z", now)).toBe("2026-11-16T16:46:00.000Z");
  expect(parseResetAt("resets in 3 hours", now)).toBe("2026-11-15T23:00:00.000Z");
  expect(parseResetAt("resets in 45 minutes", now)).toBe("2026-11-15T20:45:00.000Z");
  // clock-time "resets HH:MMpm": next occurrence, capped at +12h
  const clocked = parseResetAt("resets 8:50am (America/New_York)", now)!;
  expect(clocked).toBeTruthy();
  expect(Date.parse(clocked)).toBeGreaterThan(now);
  expect(Date.parse(clocked)).toBeLessThanOrEqual(now + 12 * 3600_000);
  const tod = parseResetAt("resets 11:59pm", now)!;
  expect(tod).toBeTruthy();
  expect(Date.parse(tod)).toBeGreaterThan(now);
  expect(Date.parse(tod)).toBeLessThanOrEqual(now + 12 * 3600_000);
  expect(parseResetAt("no reset info", now)).toBeNull();
  expect(parseResetAt(null, now)).toBeNull();
});

describe("gh-288 config-failure visibility", () => {
  it("classifies unattended tool-permission refusals as config, not auth/other", () => {
    expect(classifyFailure("Claude requested permissions to write to /x/file.ts, but you haven't granted it yet.")).toBe("config");
    expect(classifyFailure("This command requires approval")).toBe("config");
    expect(classifyFailure("HTTP 401 unauthorized")).toBe("auth");
  });

  it("surfaces attestation smoke failures as issues and excludes them from ready", () => {
    const rows = aggregateProviders([
      { name: "a", harnesses: [{ id: "claude", installed: true, auth_status: "ready", smoke: { ok: false, at: "2026-11-29T01:00:00Z", kind: "config", detail: "tool use blocked" } }] },
      { name: "b", harnesses: [{ id: "claude", installed: true, auth_status: "ready", smoke: { ok: true, at: "2026-11-29T01:00:00Z" } }] },
      { name: "c", harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] },
    ], [], []);
    const claude = rows.find((r) => r.id === "claude")!;
    expect(claude).toMatchObject({ nodes: 3, ready: 2, proven: 1, smoke_failed: 1 });
    expect(claude.issues[0]).toMatchObject({ kind: "config", count: 1 });
    expect(claude.issues[0].last_msg).toContain("smoke failed on a");
  });
});
