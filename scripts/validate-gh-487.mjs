#!/usr/bin/env node
// gh-487 post-deploy validation: seat.* outbox events from Metewright ship
// ingest. Two modes:
//
//   node scripts/validate-gh-487.mjs                 # self-contained: spins a
//                                                    # temp SqliteStore + the
//                                                    # real HTTP handlers
//   node scripts/validate-gh-487.mjs --base URL      # live plane (needs
//     --token TOKEN                                  #   UNDERWRIGHT_TOKEN)
//
// Cases: (1) ready→exhausted transition emits exactly one seat.exhausted
// event, visible via GET /events?types=seat.exhausted; (2) steady-state
// re-ship produces zero new events (negative); (3) a subscriber filtered on
// unrelated types does not match seat.* (negative, via the shipped
// matchesEventFilter when available, else the /events types filter).
import { createServer } from "node:http";
import { rmSync } from "node:fs";

const args = process.argv.slice(2);
const base = args.includes("--base") ? args[args.indexOf("--base") + 1] : null;
const token = args.includes("--token") ? args[args.indexOf("--token") + 1] : process.env.UNDERWRIGHT_TOKEN;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
const post = async (url, body) => (await fetch(url, { method: "POST", headers, body: JSON.stringify(body) }));
const get = async (url) => (await fetch(url, { headers }));

const seatObs = (state, key) => ({
  schema_version: "metewright.observation.v1",
  idempotency_key: key,
  observed_at: new Date().toISOString(),
  identity: { provider: "validate-gh487", account: "acct", seat: "s1", observer: { node: "validator" } },
  signal: { type: "seat_state", facts: { state } },
});
const batch = (...obs) => ({ schema_version: "metewright.observation-batch.v1", node: "validator", observations: obs });

let srv = null, obsUrl, eventsUrl, cleanup = () => {};
if (base) {
  obsUrl = `${base}/v1/observations`;
  eventsUrl = `${base}/events`;
} else {
  const { SqliteStore } = await import("../dist/store.js");
  const { handleObservationsHttp, handleEventsHttp } = await import("../dist/server.js");
  const db = `/tmp/uw-validate-487-${process.pid}.db`;
  for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
  const store = new SqliteStore(db);
  cleanup = () => { try { store.close?.(); } catch {} for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true }); };
  srv = createServer((req, res) => {
    if (req.url === "/v1/observations") return void handleObservationsHttp(store, req, res, token);
    if (req.url === "/events" || req.url?.startsWith("/events?")) return void handleEventsHttp(store, req, res, token);
    res.writeHead(404).end();
  });
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  obsUrl = `http://127.0.0.1:${port}/v1/observations`;
  eventsUrl = `http://127.0.0.1:${port}/events`;
}

try {
  // Case 1: baseline available (silent), then exhausted → exactly one event.
  await post(obsUrl, batch(seatObs("available", "v487-a")));
  const r2 = await post(obsUrl, batch(seatObs("exhausted", "v487-b")));
  const r2body = await r2.json();
  check("ingest batch accepted", r2.status === 200 && r2body.status === "ok", JSON.stringify(r2body));
  const page = await (await get(`${eventsUrl}?types=seat.exhausted&limit=50`)).json();
  const mine = (page.events ?? []).filter(e => e.entity_id === "validate-gh487:acct:s1:validator");
  check("seat.exhausted event on GET /events", mine.length === 1, `found ${mine.length}`);
  check("event payload carries transition", mine[0]?.payload?.from_state === "available" && mine[0]?.payload?.to_state === "exhausted",
    JSON.stringify(mine[0]?.payload ?? {}));

  // Case 2 (negative): steady-state re-ship — no duplicate event.
  const r3 = await post(obsUrl, batch(seatObs("exhausted", "v487-c")));
  await post(obsUrl, batch(seatObs("exhausted", "v487-b"))); // literal retry, same key
  const page2 = await (await get(`${eventsUrl}?types=seat.exhausted&limit=50`)).json();
  const mine2 = (page2.events ?? []).filter(e => e.entity_id === "validate-gh487:acct:s1:validator");
  check("steady state + retry emit nothing new", mine2.length === 1, `found ${mine2.length}`);

  // Case 3 (negative): unrelated type filter never surfaces seat events.
  const page3 = await (await get(`${eventsUrl}?types=task.blocked&limit=200`)).json();
  check("types=task.blocked excludes seat.*", !(page3.events ?? []).some(e => e.type?.startsWith("seat.")));

  // Case 4: recovery emits seat.recovered once.
  await post(obsUrl, batch(seatObs("available", "v487-d")));
  const page4 = await (await get(`${eventsUrl}?types=seat.recovered&limit=50`)).json();
  const mine4 = (page4.events ?? []).filter(e => e.entity_id === "validate-gh487:acct:s1:validator");
  check("seat.recovered on return to available", mine4.length === 1, `found ${mine4.length}`);
} finally {
  srv?.close(); cleanup();
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
