#!/usr/bin/env node
// gh-59 post-deploy validation: SMS notifier (Twilio) on the outbox.
// Run from a checkout after `npm run build`:
//
//   node scripts/validate-gh-59.mjs            # self-contained: scratch SQLite + local fake Twilio
//   node scripts/validate-gh-59.mjs --deployed # also check the deployed policy + env (no SMS sent)
//   node scripts/validate-gh-59.mjs --live     # also send ONE real test SMS with the deployed env
//
// Requirements: Node 18+, built dist/. The self-contained cases need no
// credentials; fixtures (temp DB, local HTTP server) are created and torn
// down here. --deployed/--live read underwright.policy.json (or
// UNDERWRIGHT_POLICY) and the env vars it names. --live costs one SMS.
// Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../dist/store.js";
import { loadPolicy } from "../dist/policy.js";
import {
  createSmsNotifier, getSmsConfig, resolveSmsCredentials, runSmsDelivery, sendSmsMessage,
} from "../dist/notify.js";

let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};

const ENV = {
  TWILIO_ACCOUNT_SID: "ACvalidate000", TWILIO_AUTH_TOKEN: "validate-secret-token",
  UNDERWRIGHT_SMS_FROM: "+15550000001", UNDERWRIGHT_SMS_TO: "+15550009999",
};
const policy = (sms) => ({ dod: {}, enforcement: "observe", sms });

// Fake Twilio: records form bodies, answers 201 like the real API.
const received = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    received.push({ url: req.url, auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(body)) });
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ sid: `SM${received.length}` }));
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const dir = mkdtempSync(join(tmpdir(), "uw-gh59-"));
const dbPath = join(dir, "uw.db");
const store = new SqliteStore(dbPath);

try {
  const noon = () => new Date("2026-12-06T12:00:00Z");
  const run = (sms, now = noon) => runSmsDelivery(store, policy(sms), { env: ENV, baseUrl, now });

  await run({ enabled: true });                                  // cursor at head
  const task = store.createTask({ title: "gh-59 validation" });
  store.postArtifact({ task_id: task.id, agent_id: "validator", kind: "blocked", content: "need a human" });
  const r1 = await run({ enabled: true });
  const msg = received.at(-1);
  report(r1?.sent === 1 && msg?.form.To === ENV.UNDERWRIGHT_SMS_TO && /BLOCKED/.test(msg?.form.Body ?? ""),
    "positive: blocked artifact sends one SMS via Twilio API", msg ? `body="${msg.form.Body}"` : "no request");
  report(msg?.url === `/2010-04-01/Accounts/${ENV.TWILIO_ACCOUNT_SID}/Messages.json` && msg?.auth?.startsWith("Basic "),
    "positive: Twilio Messages endpoint with basic auth");

  store.postArtifact({ task_id: task.id, agent_id: "validator", kind: "note", content: "fyi" });
  const before = received.length;
  const r2 = await run({ enabled: true });
  report(r2?.sent === 0 && received.length === before, "negative: non-blocked artifact sends nothing");

  store.log("task", task.id, "completed", "validator", {});
  const quiet = { enabled: true, quiet_hours: { start: "22:00", end: "07:00", timezone: "UTC" } };
  const r3 = await run(quiet, () => new Date("2026-12-06T23:00:00Z"));
  report(r3?.held === "quiet_hours" && received.length === before, "negative: quiet hours hold the completion SMS");
  const r4 = await run(quiet, () => new Date("2026-12-07T07:05:00Z"));
  report(r4?.sent === 1 && /Done:/.test(received.at(-1)?.form.Body ?? ""), "positive: held completion is delivered after quiet hours");

  const cfg1 = getSmsConfig(policy({ enabled: true, max_per_hour: 1 }));
  const n = createSmsNotifier(cfg1, { env: ENV, baseUrl }).notifier;
  const later = new Date("2026-12-08T12:00:00Z");
  const a = await sendSmsMessage(store, cfg1, n, { kind: "digest", text: "d1" }, later);
  const b = await sendSmsMessage(store, cfg1, n, { kind: "digest", text: "d2" }, later);
  report(a.sent && !b.sent && b.reason === "rate_limit", "negative: rate limit refuses the message over max_per_hour");

  const lit = getSmsConfig(policy({ enabled: true, auth_token: "literal-token" }));
  report(!lit.enabled && createSmsNotifier(lit, { env: ENV }).notifier === null && !lit.problems.join().includes("literal-token"),
    "negative: literal credential in policy is refused (notifier off, value not echoed)");
  report((await runSmsDelivery(store, policy({ enabled: true }), { env: {}, baseUrl })) === null,
    "negative: missing env credentials → no notifier, nothing sent");

  store.close?.();
  const dbBytes = ["", "-wal"].map(s => { try { return readFileSync(dbPath + s, "latin1"); } catch { return ""; } }).join("");
  report(!dbBytes.includes(ENV.TWILIO_AUTH_TOKEN) && !dbBytes.includes(ENV.TWILIO_ACCOUNT_SID),
    "negative: credentials are never persisted to the store");

  // --- deployed configuration ------------------------------------------------
  if (process.argv.includes("--deployed") || process.argv.includes("--live")) {
    const cfg = getSmsConfig(loadPolicy());
    report(cfg.problems.length === 0 ? (cfg.enabled ? true : null) : false, "deployed: policy sms block valid and enabled",
      cfg.problems.length ? cfg.problems.join("; ") : cfg.enabled ? `events=${cfg.events.join(",")} max/h=${cfg.max_per_hour}` : "sms not enabled in policy");
    const { missing } = resolveSmsCredentials(cfg);
    report(cfg.enabled ? missing.length === 0 : null, "deployed: credential env vars present", missing.length ? `missing ${missing.join(", ")}` : "");
    if (process.argv.includes("--live") && cfg.enabled && !missing.length) {
      const { notifier } = createSmsNotifier(cfg);
      const res = await notifier.send({ kind: "summary", text: "[underwright] gh-59 validation test message" });
      report(res.ok, "live: one test SMS accepted by provider", res.ok ? `status ${res.status}` : res.error);
    }
  }
} catch (e) {
  report(false, "unexpected error", String(e?.stack ?? e));
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
