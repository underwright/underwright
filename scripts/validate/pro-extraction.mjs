#!/usr/bin/env node
/** gh-574 validator — Pro extraction of the Metewright capacity plane.
 *
 *  Runs the static/resolution checks in ./574.mjs, then exercises the live
 *  HTTP surface of the built OSS server:
 *   Positive: a stub provider registered via registerCapacityProvider resolves;
 *             a route supplied through ServeDeps.extraRoutes is served.
 *   Negative: capacity.provider=metewright fails closed when unregistered;
 *             POST /v1/observations 404s without extraRoutes.
 *
 *  Requirements: run after `npm run build`. Exits non-zero on any failure. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// Static + resolution checks (registry, fail-closed, sources removed).
try {
  process.stdout.write(execFileSync("node", [join(here, "574.mjs")], { cwd: root, encoding: "utf8" }));
  check("574.mjs registry/fail-closed checks", true);
} catch (e) {
  process.stdout.write(e.stdout?.toString() ?? "");
  check("574.mjs registry/fail-closed checks", false);
}

const dir = mkdtempSync(join(tmpdir(), "uw-pro-extraction-"));
const policy = join(dir, "policy.json");
writeFileSync(policy, JSON.stringify({ dod: {}, capacity: { provider: "local" } }));
process.env.UNDERWRIGHT_POLICY = policy;
delete process.env.DATABASE_URL;

const { serveHttp } = await import(join(root, "dist", "server.js"));
const listen = async (deps) => {
  const http = await serveHttp(join(dir, `store-${Math.random().toString(36).slice(2)}.db`), "127.0.0.1", 0, undefined, deps);
  return { http, base: `http://127.0.0.1:${http.address().port}` };
};
const close = (http) => new Promise((r) => { http.close(() => r()); http.closeAllConnections(); });

try {
  // Negative: no extraRoutes → /v1/observations is not an OSS route.
  {
    const { http, base } = await listen({});
    const res = await fetch(`${base}/v1/observations`, { method: "POST", body: "{}" });
    check("/v1/observations 404s without extraRoutes", res.status === 404, `status ${res.status}`);
    await close(http);
  }
  // Positive: extraRoutes registration serves the route.
  {
    const { http, base } = await listen({ extraRoutes: [{
      path: "/v1/observations",
      handler: (_store, _req, res) => { res.writeHead(202, { "content-type": "application/json" }).end('{"accepted":true}'); },
    }] });
    const res = await fetch(`${base}/v1/observations`, { method: "POST", body: "{}" });
    check("/v1/observations served when registered via extraRoutes", res.status === 202, `status ${res.status}`);
    await close(http);
  }
} catch (e) {
  check("HTTP surface checks", false, String(e?.message ?? e).slice(0, 200));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

process.exit(failures ? 1 : 0);
