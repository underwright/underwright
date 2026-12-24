import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs helper without type declarations
import { lintUpptime } from "../scripts/validate/upptime-lint.mjs";

// gh-188: status.underwright.dev runs on Upptime; the shipped config must probe
// only the open /health surface and never carry a credential.
const cfgPath = fileURLToPath(new URL("../docs/status-page/.upptimerc.yml", import.meta.url));

describe("status page Upptime config (gh-188)", () => {
  it("ships a config that probes /health for 200 under status.underwright.dev", () => {
    expect(lintUpptime(readFileSync(cfgPath, "utf8"))).toEqual([]);
  });

  it("rejects a config that carries a credential", () => {
    const cfg = readFileSync(cfgPath, "utf8");
    for (const leak of ['headers:\n      - "Authorization: Bearer abc"', "token: uw_node_abc", "url: https://cp/board?token=x"]) {
      expect(lintUpptime(cfg + "\n" + leak)).toContain("config carries a credential");
    }
  });

  it("rejects a config that probes an authenticated surface", () => {
    const cfg = readFileSync(cfgPath, "utf8").replace(/(url:\s*\S*)\/health/, "$1/mcp");
    expect(lintUpptime(cfg)).toEqual(expect.arrayContaining(["no site probes /health", "config probes an authenticated surface"]));
  });

  it("rejects a config missing the 200 expectation or the cname", () => {
    expect(lintUpptime("sites:\n  - url: https://x/health\n")).toEqual(
      expect.arrayContaining(["no expectedStatusCodes 200", "cname is not status.underwright.dev"]),
    );
  });

  it("ignores commented-out lines", () => {
    const cfg = readFileSync(cfgPath, "utf8") + "\n# Authorization: Bearer never-live\n";
    expect(lintUpptime(cfg)).toEqual([]);
  });
});
