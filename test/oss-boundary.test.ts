import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

it("declares only the reviewed OSS public entrypoints", () => {
  expect(pkg.exports).toEqual({
    ".": { types: "./dist/server.d.ts", import: "./dist/server.js" },
    "./istore": { types: "./dist/istore.d.ts", import: "./dist/istore.js" },
    "./schema": { types: "./dist/schema.d.ts", import: "./dist/schema.js" },
    // gh-279: the daemon entrypoint + injected-updater types — the pro seam
    // for remote node update. Interface only; no updater ships in OSS.
    "./node": { types: "./dist/node-run.d.ts", import: "./dist/node-run.js" },
    // gh-574: the CapacityProvider seam pro registers through
    "./capacity": { types: "./dist/capacity.d.ts", import: "./dist/capacity.js" },
    "./seats": { types: "./dist/seats.d.ts", import: "./dist/seats.js" },
  });
});

it("does not bundle Pro packages or premium implementation modules", () => {
  expect(pkg.license).toBe("Apache-2.0");
  expect(Object.keys(pkg.dependencies)).not.toContain("underwright-pro");
  const files = readdirSync(new URL("src/", root));
  // gh-785: ha/serve-ha converged onto main per decision 27768 (single-branch model);
  // the remaining patterns stay premium-only.
  expect(files.filter(name => /^(?:license|entitlement|sso|rbac|tenant|org-analytics)(?:[.-]|$)/i.test(name))).toEqual([]);
  for (const file of files.filter(name => name.endsWith(".ts"))) {
    const source = readFileSync(new URL(`src/${file}`, root), "utf8");
    expect(source, file).not.toMatch(/(?:from\s*|import\s*\(|require\s*\()\s*["']underwright-pro(?:[/'"])/);
  }
});
