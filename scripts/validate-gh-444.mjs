#!/usr/bin/env node
// gh-444 post-deploy validation: mirrored/copied tasks must carry AC text.
// Run from a checkout with `npm run build` done, against the deployed
// control-plane store:
//
//   DATABASE_URL=postgres://...  node scripts/validate-gh-444.mjs
//   UNDERWRIGHT_DB=/path/underwright.db node scripts/validate-gh-444.mjs
//
// Positive: a freshly created mirror-style task with ac_map carries
//   non-empty text for every ac_id and is NOT marked ac_text_missing.
// Negative: a bare-ac_ids mirror (the pre-fix shape) is detectably marked —
//   ac_text_missing field on getTask plus an ac_text_missing audit event —
//   so dispatch/grooming can find it.
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { openStore } from "../dist/store.js";
import { acTextMissing, parseAcMap } from "../dist/actext.js";

let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};

// --- offline (code-level) cases --------------------------------------------
report(acTextMissing(["a1"], { a1: "criterion text" }, "").length === 0,
  "positive: ac_map text covers an ac_id");
report(acTextMissing(["a1"], {}, "- [ ] `a1`: the gate must read 42").length === 0,
  "positive: description checklist line with text covers an ac_id");
report(acTextMissing(["a1"], {}, "- [ ] `a1`").length === 1 &&
  acTextMissing(["a1"], {}, "").length === 1,
  "negative: bare ac_id (with or without a textless checklist line) is missing");
report(parseAcMap('{"a":"x"}').a === "x" && parseAcMap("bad")["a"] === undefined,
  "code: ac_map column parses as an id→text object");

// --- deployed store cases ----------------------------------------------------
const store = await openStore(process.env.UNDERWRIGHT_DB ?? "underwright.db");
const suffix = Date.now().toString(36);
try {
  // Positive: post-fix mirror shape — ac_map populated per ac_id.
  const good = await store.createTask({
    title: `validate-gh-444-positive-${suffix}`,
    spec_ref: `uw-mirror:kraftina:task-${suffix}`,
    description: "work happens on the source board",
    ac_ids: ["v-pos-ac"],
    ac_map: { "v-pos-ac": "validation: every ac_id carries non-empty text" },
    created_by: "validate-gh-444",
  });
  report(Boolean(good?.id) && Array.isArray(good.ac_text_missing) && good.ac_text_missing.length === 0
    && typeof good.ac_map?.["v-pos-ac"] === "string" && good.ac_map["v-pos-ac"].length > 0,
    "positive: mirror task created with ac_map carries non-empty text for every ac_id",
    good?.error ?? "");

  // Negative: pre-fix mirror shape — bare ac_ids — is detectably marked.
  const bare = await store.createTask({
    title: `validate-gh-444-negative-${suffix}`,
    spec_ref: `uw-mirror:kraftina:task-bare-${suffix}`,
    description: "work happens on the source board",
    ac_ids: ["v-neg-ac"],
    created_by: "validate-gh-444",
  });
  report(Boolean(bare?.id) && Array.isArray(bare.ac_text_missing) && bare.ac_text_missing.includes("v-neg-ac"),
    "negative: bare-ac_ids mirror is marked via task.ac_text_missing",
    bare?.error ?? "");
  const events = await store.nodeQuery(
    `SELECT action, data FROM events WHERE entity_type='task' AND entity_id=? AND action='ac_text_missing'`,
    [bare.id],
  );
  const marked = events.some(e => {
    const d = typeof e.data === "string" ? JSON.parse(e.data || "{}") : (e.data ?? {});
    return Array.isArray(d.missing) && d.missing.includes("v-neg-ac");
  });
  report(marked, "negative: bare-ac_ids mirror emits an ac_text_missing audit event naming the ids");

  // Negative→positive: grooming the bare task clears the mark.
  const groomed = await store.updateTask(bare.id,
    { ac_map: { "v-neg-ac": "groomed criterion text" } }, "validate-gh-444");
  report(Boolean(groomed?.id) && groomed.ac_text_missing.length === 0,
    "positive: update_task ac_map grooms a marked mirror (ac_text_missing clears)",
    groomed?.error ?? "");
  const groomEvents = await store.nodeQuery(
    `SELECT action FROM events WHERE entity_type='task' AND entity_id=? AND action='ac_text_groomed'`,
    [bare.id],
  );
  report(groomEvents.length >= 1, "positive: grooming emits an ac_text_groomed audit event");
} finally {
  await store.close?.();
}

process.exit(failed ? 1 : 0);
