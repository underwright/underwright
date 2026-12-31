#!/usr/bin/env node
// gh-754 post-deploy validation: /board velocity panel + ?velocity_weeks windowing.
// Positive: authed /board renders #velocity panel; ?velocity_weeks=N echoes data-velocity-weeks="N".
// Negative: no token -> 401/redirect, no panel HTML.
// Usage: node scripts/validate/velocity-panel.mjs <boardBaseUrl> <token>
//   e.g. node scripts/validate/velocity-panel.mjs http://localhost:8741 "$UNDERWRIGHT_TOKEN"
import { strict as assert } from "node:assert";

const [base, token] = process.argv.slice(2);
if (!base || !token) {
  console.error("usage: velocity-panel.mjs <boardBaseUrl> <token>");
  process.exit(2);
}
let failures = 0;
const check = (name, fn) => fn().then(() => console.log(`PASS ${name}`)).catch((e) => { failures++; console.log(`FAIL ${name}: ${e.message}`); });
const get = async (url) => {
  const res = await fetch(url, { redirect: "manual" });
  return { status: res.status, body: await res.text() };
};

await check("positive: /board renders velocity panel with data", async () => {
  const { status, body } = await get(`${base}/board?token=${encodeURIComponent(token)}`);
  assert.equal(status, 200, `status ${status}`);
  assert.ok(body.includes('id="velocity"'), "no #velocity section");
  assert.ok(/data-velocity-state="(data|empty|unavailable)"/.test(body), "no velocity state attr");
});

await check("positive: ?velocity_weeks=4 windows the panel", async () => {
  const { body } = await get(`${base}/board?token=${encodeURIComponent(token)}&velocity_weeks=4`);
  assert.ok(body.includes('data-velocity-weeks="4"'), "weeks=4 not reflected");
});

await check("positive: window switcher links present (12w/26w)", async () => {
  const { body } = await get(`${base}/board?token=${encodeURIComponent(token)}`);
  assert.ok(body.includes("velocity_weeks=12") || body.includes("velocity_weeks=26"), "no window links");
});

await check("negative: unauthenticated /board is refused", async () => {
  const { status, body } = await get(`${base}/board`);
  assert.ok(status === 401 || status === 403 || status === 303, `expected refusal, got ${status}`);
  assert.ok(!body.includes('id="velocity"'), "panel leaked without auth");
});

console.log(failures ? `velocity-panel: ${failures} FAIL` : "velocity-panel: all PASS");
process.exit(failures ? 1 : 0);
