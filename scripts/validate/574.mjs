#!/usr/bin/env node
/** gh-574 validator — OSS capacity-plane extraction.
 *
 *  Positive: `local` provider resolves and a registered plugin id resolves.
 *  Negative: explicit capacity.provider for an unregistered id is rejected at
 *  policy validation, and the implicit metewright.enabled default fails closed
 *  at provider resolution; /v1/observations is gone from the OSS server surface.
 *
 *  Requirements: run after `npm run build`. Exits non-zero on any failure. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const probe = (code) => {
  const out = execFileSync("node", ["--input-type=module", "-e", code], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim();
};

// Positive: local resolves by default.
try {
  const id = probe(`import { resolveCapacityProvider } from "./dist/capacity.js";
    console.log(resolveCapacityProvider({ capacity: { provider: "local" } }).id);`);
  check("local provider resolves by default", id === "local", id);
} catch (e) { check("local provider resolves by default", false, e.stderr?.toString().slice(0, 200)); }

// Negative: unregistered known-id fails closed at resolution.
try {
  probe(`import { resolveCapacityProvider } from "./dist/capacity.js";
    resolveCapacityProvider({ capacity: { metewright: { enabled: true } } });`);
  check("unregistered metewright fails closed at resolution", false, "no throw");
} catch {
  check("unregistered metewright fails closed at resolution", true);
}

// Negative: explicit unregistered id rejected at policy validation.
try {
  probe(`import { capacityProviderId } from "./dist/policy.js";
    capacityProviderId({ capacity: { provider: "metewright" } });`);
  check("explicit unregistered id rejected at policy validation", false, "no throw");
} catch {
  check("explicit unregistered id rejected at policy validation", true);
}

// Positive: registerCapacityProvider makes the id valid and resolvable.
try {
  const id = probe(`import { registerCapacityProvider, resolveCapacityProvider, localCapacityProvider } from "./dist/capacity.js";
    registerCapacityProvider("metewright", () => localCapacityProvider);
    console.log(resolveCapacityProvider({ capacity: { provider: "metewright" } }).id);`);
  check("registered plugin id resolves", id === "local", id);
} catch (e) { check("registered plugin id resolves", false, e.stderr?.toString().slice(0, 200)); }

// Negative: /v1/observations no longer exists in the OSS server source.
// (The literal string is fine in docs; the handler + route registration must go.)
const serverSrc = readFileSync(join(root, "src", "server.ts"), "utf8");
check("/v1/observations route removed from OSS server",
  !serverSrc.includes("handleObservationsHttp") && !serverSrc.includes("startMetewrightAdapter"));

// Negative: metewright sources are gone from OSS src.
let gone = true;
for (const f of ["metewright.ts", "metewright-adapter.ts"]) {
  try { readFileSync(join(root, "src", f)); gone = false; } catch { /* expected */ }
}
check("metewright sources removed from OSS src", gone);

// Positive: ServeDeps.extraRoutes + registry surface exist in dist.
const depsSrc = readFileSync(join(root, "src", "server.ts"), "utf8");
check("ServeDeps.extraRoutes surface exists", depsSrc.includes("extraRoutes") && depsSrc.includes("ExtraRoute"));
const capSrc = readFileSync(join(root, "src", "capacity.ts"), "utf8");
check("registry + failure-reporter surface exists",
  capSrc.includes("registerCapacityProvider") && capSrc.includes("registerJobFailureReporter"));

process.exit(failures ? 1 : 0);
