import { describe, expect, it } from "vitest";
import {
  ghJsonWithOptionalHead,
  isUnknownJsonFieldError,
  resolvePrHeadSha,
  runnerLacksHeadRefOid,
} from "../src/gh-compat.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const oldGhError = (cmd: string) => new Error(`Command failed: gh ${cmd}\nUnknown JSON field: "headRefOid"`);

function oldGh(handlers: Record<string, () => any> = {}) {
  const cmds: string[] = [];
  const runner = (cmd: string) => {
    cmds.push(cmd);
    if (/--json \S*headRefOid/.test(cmd)) throw oldGhError(cmd);
    for (const [prefix, fn] of Object.entries(handlers)) if (cmd.startsWith(prefix)) return fn();
    return [{ number: 1 }];
  };
  return { runner, cmds };
}

describe("gh-727 gh-compat", () => {
  it("recognises the old-gh Unknown JSON field error", () => {
    expect(isUnknownJsonFieldError(oldGhError("pr list"), "headRefOid")).toBe(true);
    expect(isUnknownJsonFieldError(new Error("HTTP 502"), "headRefOid")).toBe(false);
  });

  it("retries without headRefOid on old gh and remembers it per runner", async () => {
    const { runner, cmds } = oldGh();
    const a = await ghJsonWithOptionalHead(runner, "pr list --repo o/r", ["number", "headRefOid"]);
    expect(a).toEqual({ result: [{ number: 1 }], headRefOidSupported: false });
    expect(runnerLacksHeadRefOid(runner)).toBe(true);
    await ghJsonWithOptionalHead(runner, "pr list --repo o/r", ["number", "headRefOid"]);
    expect(cmds).toEqual([
      "pr list --repo o/r --json number,headRefOid",
      "pr list --repo o/r --json number",
      "pr list --repo o/r --json number",
    ]);
  });

  it("keeps a single call on new gh and propagates unrelated errors", async () => {
    const cmds: string[] = [];
    const ok = (cmd: string) => { cmds.push(cmd); return [{ number: 1, headRefOid: SHA }]; };
    const r = await ghJsonWithOptionalHead(ok, "pr list", ["number", "headRefOid"]);
    expect(r.headRefOidSupported).toBe(true);
    expect(cmds).toEqual(["pr list --json number,headRefOid"]);
    const bad = () => { throw new Error("HTTP 401"); };
    await expect(ghJsonWithOptionalHead(bad, "pr list", ["number", "headRefOid"])).rejects.toThrow("HTTP 401");
  });

  it("resolves the head via the REST API, then commits, else null", async () => {
    const api = oldGh({ "api repos/o/r/pulls/7": () => `${SHA}\n` });
    expect(await resolvePrHeadSha(api.runner, "o/r", 7)).toMatchObject({ sha: SHA, source: "api-pulls-head" });

    const commits = oldGh({
      "api repos/": () => { throw new Error("HTTP 502"); },
      "pr view 7 --repo o/r --json commits": () => ({ commits: [{ oid: "f".repeat(40) }, { oid: SHA }] }),
    });
    expect(await resolvePrHeadSha(commits.runner, "o/r", 7)).toMatchObject({ sha: SHA, source: "pr-view-commits" });

    const none = oldGh({ "api repos/": () => "abc123", "pr view 7 --repo o/r --json commits": () => ({ commits: [] }) });
    const r = await resolvePrHeadSha(none.runner, "o/r", 7);
    expect(r.sha).toBeNull();
    expect(r.errors.length).toBeGreaterThanOrEqual(2);
  });
});
