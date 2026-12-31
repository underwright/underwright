import { expect, it } from "vitest";
import {
  anotherNodeCanRun, countSignatureRepeats, nextFailureCount, normalizeErrorSignature,
  planSignatureDispatch, rotateSeatEnv, scrubErrorLine, signatureBreaks, signatureRowOpen,
  smokeClearsSignature, SIGNATURE_TRIP, SIGNATURE_WINDOW_MS, type SignatureRow,
} from "../src/error-signature.js";

const HOME_A = "/home/alan/.codex-seat-gmail";
const HOME_B = "/home/alan/.codex-seat-covasant";
const miss = (home: string) =>
  `could not create PATH aliases: CODEX_HOME points to "${home}", but that path does not exist`;

it("scrubs paths and ids so the same env fault hashes together", () => {
  const a = normalizeErrorSignature("codex", miss(HOME_A));
  const b = normalizeErrorSignature("codex", `${miss(HOME_B)}\nUW-RESULT branch=x`);
  expect(a).not.toBeNull();
  expect(a!.hash).toBe(b!.hash);
  expect(a!.text).toContain('"<path>"');
  expect(a!.text).not.toContain("gmail");
  expect(a!.text.startsWith("codex|")).toBe(true);
  expect(normalizeErrorSignature("claude", miss(HOME_A))!.hash).not.toBe(a!.hash);
  expect(scrubErrorLine("boom gh-800 attempt-deadbeef 12345678")).not.toMatch(/gh-800|deadbeef|12345678/);
});

it("environment signatures break; work failures and empty tails do not", () => {
  expect(signatureBreaks(miss(HOME_A))).toBe(true);
  expect(signatureBreaks("Error: permission denied while writing the tool call")).toBe(true);
  expect(signatureBreaks("AssertionError: expected 1 to equal 2")).toBe(false);
  expect(signatureBreaks("")).toBe(false);
  expect(normalizeErrorSignature("codex", "")).toBeNull();
});

it("the rolling window resets the count and a passing smoke must be newer than the failure", () => {
  const now = Date.now();
  expect(nextFailureCount(null, now)).toEqual({ failures: 1, rolled: true });
  expect(nextFailureCount({ failures: 1, last_at: new Date(now - 1000).toISOString() }, now).failures).toBe(2);
  expect(nextFailureCount({ failures: 4, last_at: new Date(now - SIGNATURE_WINDOW_MS - 1000).toISOString() }, now)).toEqual({ failures: 1, rolled: true });
  const last = new Date(now).toISOString();
  expect(smokeClearsSignature({ ok: true, at: last }, last)).toBe(true);
  expect(smokeClearsSignature({ ok: true, at: new Date(now - 60_000).toISOString() }, last)).toBe(false);
  expect(smokeClearsSignature({ ok: false, at: last }, last)).toBe(false);
  expect(smokeClearsSignature({ ok: true }, last)).toBe(false);
});

it("two identical signatures trip the pair; a different harness or another node stays eligible", () => {
  const now = Date.now();
  const row = (over: Partial<SignatureRow>): SignatureRow => ({
    node_id: "n1", harness: "codex", signature: "abc", signature_text: "codex|CODEX_HOME points to \"<path>\"",
    failures: SIGNATURE_TRIP, last_at: new Date(now).toISOString(), tripped: 1, ...over,
  });
  expect(signatureRowOpen(row({}), now)).toBe(true);
  expect(signatureRowOpen(row({ last_at: new Date(now - SIGNATURE_WINDOW_MS - 1).toISOString() }), now)).toBe(false);
  const open = [row({})];
  const tripped = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex", "claude"], backoffAvoid: new Set(), open,
    prior: null, policy: {}, otherNodeCanRun: false, nowMs: now,
  });
  expect(tripped.avoid).toEqual(["codex"]);
  expect(tripped.defer).toBeNull();
  expect(tripped.decisions[0].decision).toBe("skip_pair");
  expect(tripped.decisions[0].reason).toContain("error_signature:");
  expect(tripped.decisions[0].reason).toContain("CODEX_HOME");
  const stuck = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex"], backoffAvoid: new Set(), open,
    prior: null, policy: {}, otherNodeCanRun: false, nowMs: now,
  });
  expect(stuck.defer?.reason).toContain("CODEX_HOME");
  const elsewhere = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex"], backoffAvoid: new Set(), open,
    prior: null, policy: {}, otherNodeCanRun: true, nowMs: now,
  });
  expect(elsewhere.defer).toBeNull();
});

it("a same-task retry rotates seat, else harness, else defers with the signature", () => {
  const now = Date.now();
  const prior = { node_id: "n1", harness: "codex", seat: null, signature_text: "codex|CODEX_HOME points to \"<path>\"" };
  const policy = { watch: { codex_seats: [HOME_A, HOME_B] } };
  const rotated = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex"], backoffAvoid: new Set(), open: [],
    prior, policy, otherNodeCanRun: false, nowMs: now,
  });
  expect(rotated.avoid).toEqual([]);
  expect(rotated.seatEnv?.env.CODEX_HOME).toBe(HOME_B);
  expect(rotated.seatEnv?.env.UW_SEAT).toBe("covasant");
  expect(rotated.defer).toBeNull();
  expect(rotateSeatEnv("codex", "covasant", policy)?.CODEX_HOME).toBe(HOME_A);
  expect(rotateSeatEnv("codex", null, {})).toBeNull();

  const changed = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex", "claude"], backoffAvoid: new Set(), open: [],
    prior, policy: {}, otherNodeCanRun: false, nowMs: now,
  });
  expect(changed.avoid).toEqual(["codex"]);
  expect(changed.decisions[0].decision).toBe("retry_must_change");
  expect(changed.defer).toBeNull();

  const deferred = planSignatureDispatch({
    nodeId: "n1", launchable: ["codex"], backoffAvoid: new Set(), open: [],
    prior, policy: {}, otherNodeCanRun: false, nowMs: now,
  });
  expect(deferred.defer?.reason).toContain("error_signature:codex|");
  expect(anotherNodeCanRun({
    selfId: "n1",
    nodes: [{ id: "n2", capabilities_json: JSON.stringify({ harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }), seen_at: new Date(now).toISOString() }],
    openByNode: new Map(), harnessOrder: ["claude"], nowMs: now,
  })).toBe(true);
});

it("counts signature repeats and names the worst offender", () => {
  const jobs = [HOME_A, HOME_B, HOME_A].map(home => ({
    node_id: "yoga", harness: "codex", result: miss(home), finished_at: new Date().toISOString(),
  }));
  jobs.push({ node_id: "yoga", harness: "codex", result: "AssertionError: expected 1 to equal 2", finished_at: new Date().toISOString() });
  const counts = countSignatureRepeats(jobs);
  expect(counts).toHaveLength(1);
  expect(counts[0].label).toBe("CODEX_HOME");
  expect(counts[0].count).toBe(3);
  expect(counts[0].count > SIGNATURE_TRIP).toBe(true);
});
