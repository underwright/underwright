import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHttp, type ExtraRoute } from "../src/server.js";

// gh-574: ServeDeps.extraRoutes is the plugin seam pro uses to mount
// /v1/observations. Served when registered, absent (404) when not.

const cleanup: (() => unknown)[] = [];
const saved = process.env.UNDERWRIGHT_POLICY;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "uw-gh574-routes-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv("DATABASE_URL", "");
  const policy = join(dir, "policy.json");
  writeFileSync(policy, JSON.stringify({ dod: {} }));
  process.env.UNDERWRIGHT_POLICY = policy;
});
afterEach(async () => {
  if (saved === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = saved;
  vi.unstubAllEnvs();
  for (const f of cleanup.splice(0).reverse()) await f();
});

const start = async (extraRoutes?: ExtraRoute[]) => {
  const http = await serveHttp(join(dir, "store.db"), "127.0.0.1", 0, undefined, extraRoutes ? { extraRoutes } : {});
  cleanup.push(() => new Promise<void>(r => { http.close(() => r()); http.closeAllConnections(); }));
  return `http://127.0.0.1:${(http.address() as any).port}`;
};

it("serves a registered extra route (exact path, query ignored) with the store and token", async () => {
  const seen: { url?: string; hasStore: boolean }[] = [];
  const base = await start([{
    path: "/v1/observations",
    handler: (store, req, res) => {
      seen.push({ url: req.url, hasStore: typeof store.board === "function" });
      res.writeHead(202, { "content-type": "application/json" }).end('{"accepted":true}');
    },
  }]);
  const res = await fetch(`${base}/v1/observations?x=1`, { method: "POST", body: "{}" });
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ accepted: true });
  expect(seen).toEqual([{ url: "/v1/observations?x=1", hasStore: true }]);
  // Prefix/sibling paths do not match.
  expect((await fetch(`${base}/v1/observations/extra`, { method: "POST" })).status).toBe(404);
});

it("without extraRoutes, /v1/observations is not served by OSS (404)", async () => {
  const base = await start();
  const res = await fetch(`${base}/v1/observations`, { method: "POST", body: "{}" });
  expect(res.status).toBe(404);
});
