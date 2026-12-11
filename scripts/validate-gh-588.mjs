/** gh-588 post-deploy validation: groom-producer scheduling root cause.
 *  The groom lane never fired because no deployed policy had a `schedule`
 *  array — `sdlc.grooming.{enabled,every_minutes}` was dead cadence config.
 *
 *  Positive: policy enabling grooming with NO schedule → synthesized
 *    `groom-cadence` entry fires on tick; groom-* task created and linked
 *    as the subject's blocker; schedule_firings records the slot.
 *  Positive: an explicit `schedule` groom entry fires on interval
 *    (pre-existing behaviour, now reachable + unmasked).
 *  Negative: `sdlc.grooming.enabled:false` → no synthesis; a policy whose
 *    cadence blocks can't fire (sdlc.retro — no retro action exists)
 *    produces a `dead_config` warning + audit event.
 *
 *  Hermetic — drives createScheduler/startScheduler from dist/ against an
 *  in-memory SqliteStore. No live board, no network.
 *  Run: node scripts/validate-gh-588.mjs  (after npm run build). */
const { SqliteStore } = await import("../dist/store.js");
const { createScheduler, startScheduler, SYNTHESIZED_GROOM_NAME } = await import("../dist/scheduler.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const quiet = () => {};
const at = (iso) => Date.parse(iso);
const base = (extra, schedule) => ({ dod: {}, enforcement: "observe", schedule, ...extra });

// ---- positive 1: sdlc.grooming synthesizes a real firing --------------------
{
  const store = new SqliteStore(":memory:");
  store.createTask({ id: "t-raw", title: "untriaged idea", created_by: "h" });
  const sched = createScheduler(store, {
    policy: base({ sdlc: { grooming: { enabled: true, every_minutes: 30 } } }),
    onError: quiet,
  });
  check("positive: groom entry synthesized from sdlc.grooming",
    sched.entries.length === 1 && sched.entries[0].name === SYNTHESIZED_GROOM_NAME && sched.entries[0].interval_seconds === 1800,
    JSON.stringify(sched.entries.map(e => [e.name, e.interval_seconds])));

  const fired = await sched.tick(at("2026-12-01T09:00:10Z"));
  check("positive: synthesized groom fires on tick", fired.length === 1 && fired[0].name === SYNTHESIZED_GROOM_NAME);

  const firing = store.lastScheduleFiring(SYNTHESIZED_GROOM_NAME);
  check("positive: schedule_firings records done slot", firing?.status === "done");

  const subject = await store.getTask("t-raw");
  const groomId = (subject?.unfinished_blockers ?? []).find(b => b.startsWith("groom-"));
  check("positive: groom-* task created and blocks the subject", Boolean(groomId), groomId ?? "none");

  const groom = groomId ? await store.getTask(groomId) : null;
  check("positive: groom task is self-dispatchable (estimate+ac_ids)",
    groom?.estimate === "S" && Array.isArray(groom?.ac_ids) && groom.ac_ids.length > 0);
  store.close();
}

// ---- positive 2: explicit schedule entry fires -------------------------------
{
  const store = new SqliteStore(":memory:");
  store.createTask({ id: "t-raw", title: "untriaged idea", created_by: "h" });
  const sched = createScheduler(store, {
    policy: base({}, [{ name: "groom", interval: "1h", action: { type: "groom" } }]),
    onError: quiet,
  });
  const fired = await sched.tick(at("2026-12-01T09:00:10Z"));
  check("positive: explicit groom schedule entry fires", fired.length === 1 && fired[0].name === "groom");
  check("positive: explicit entry suppresses synthesis", sched.entries.length === 1);
  store.close();
}

// ---- negative: disabled grooming → no synthesis ------------------------------
{
  const sched = createScheduler(new SqliteStore(":memory:"), {
    policy: base({ sdlc: { grooming: { enabled: false } } }), onError: quiet,
  });
  check("negative: enabled:false produces no synthesized entry", sched.entries.length === 0);
}

// ---- negative: dead config is surfaced, not silent ----------------------------
{
  const store = new SqliteStore(":memory:");
  const sched = createScheduler(store, {
    policy: base({ sdlc: { retro: { enabled: true, every_days: 7 } } }), onError: quiet,
  });
  check("negative: sdlc.retro dead config warns", sched.warnings.some(w => /sdlc\.retro/.test(w)),
    sched.warnings.join(" | ") || "none");

  const stderr = [];
  const origErr = console.error;
  console.error = (...a) => stderr.push(a.join(" "));
  const stop = startScheduler(store, {
    policy: base({ sdlc: { retro: { enabled: true, every_days: 7 } } }),
    tickMs: 60_000, onError: quiet, now: () => at("2026-12-01T09:00:10Z"),
  });
  await new Promise(r => setTimeout(r, 30));
  await stop();
  console.error = origErr;
  const events = store.auditLog(500).filter(e => e.entity_type === "policy" && e.action === "dead_config");
  check("negative: dead_config audit event names the block", events.length === 1 && /sdlc\.retro/.test(events[0].data));
  check("negative: startup console warning emitted", stderr.some(l => /dead policy config: sdlc\.retro/.test(l)));
  store.close();
}

// ---- negative: grooming configured-but-not-enabled warns ---------------------
{
  const sched = createScheduler(new SqliteStore(":memory:"), {
    policy: base({ sdlc: { grooming: { every_minutes: 60 } } }), onError: quiet,
  });
  check("negative: thresholds-only grooming warns instead of silently doing nothing",
    sched.entries.length === 0 && sched.warnings.some(w => /grooming is configured/.test(w)),
    sched.warnings.join(" | ") || "none");
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
