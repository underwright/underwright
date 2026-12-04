import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import { acTextMissing, parseAcMap } from "../src/actext.js";
import { rmSync } from "node:fs";

// gh-444: mirrored/copied tasks must carry criterion text per ac_id (or a
// host-resolvable reference); bare ac_ids get detectably marked.

const DB = "/tmp/uw-test-actext.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

const eventsFor = (id: string, action: string) =>
  store.auditLog(500).filter(e => e.entity_id === id && e.action === action);

describe("acTextMissing", () => {
  it("covers an id via ac_map text", () => {
    expect(acTextMissing(["a1"], { a1: "g4 threshold is 42" }, "")).toEqual([]);
  });

  it("covers an id via a resolvable reference in ac_map", () => {
    expect(acTextMissing(["a1"], { a1: "see /srv/kraftina/specs/g4.md" }, "")).toEqual([]);
  });

  it("covers an id carried by a description checklist line", () => {
    const desc = "## Acceptance criteria\n- [ ] `a1`: the threshold must read 42\n- [ ] `a2`: regression test exists";
    expect(acTextMissing(["a1", "a2"], {}, desc)).toEqual([]);
  });

  it("flags a bare ac_id with no text anywhere", () => {
    expect(acTextMissing(["a1"], {}, "")).toEqual(["a1"]);
    expect(acTextMissing(["a1"], null, "title mentions nothing")).toEqual(["a1"]);
    // id on the line but no criterion text still counts as missing
    expect(acTextMissing(["a1"], {}, "- [ ] `a1`")).toEqual(["a1"]);
  });
});

describe("ac_map on tasks", () => {
  it("stores ac_map and reports full coverage (post-fix mirror)", () => {
    const t = store.createTask({
      title: "mirror", spec_ref: "uw-mirror:kraftina:task-9",
      ac_ids: ["g4-threshold"],
      ac_map: { "g4-threshold": "g4 passes when coverage >= 0.42" },
      description: "work happens on the source board",
    });
    expect(t.ac_map["g4-threshold"]).toContain("0.42");
    expect(t.ac_text_missing).toEqual([]);
    expect(eventsFor(t.id, "ac_text_missing")).toHaveLength(0);
  });

  it("marks a bare-ac_ids mirror with an ac_text_missing audit event", () => {
    const t = store.createTask({
      title: "old mirror", spec_ref: "uw-mirror:kraftina:task-4b3e6166",
      ac_ids: ["g4-threshold"],
      description: "work happens on the source board",
    });
    expect(t.ac_text_missing).toEqual(["g4-threshold"]);
    const ev = eventsFor(t.id, "ac_text_missing");
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0].data).missing).toEqual(["g4-threshold"]);
  });

  it("grooming via update_task clears the mark and logs ac_text_groomed", () => {
    const t = store.createTask({ title: "m", ac_ids: ["a1"] });
    expect(t.ac_text_missing).toEqual(["a1"]);
    const u = store.updateTask(t.id, { ac_map: { a1: "criterion text here" } }, "groomer");
    expect(u.ac_text_missing).toEqual([]);
    expect(eventsFor(t.id, "ac_text_groomed")).toHaveLength(1);
  });

  it("re-marks when an update still leaves bare ac_ids", () => {
    const t = store.createTask({
      title: "m", ac_ids: ["a1", "a2"], ac_map: { a1: "text for a1" },
    });
    expect(t.ac_text_missing).toEqual(["a2"]);
    const u = store.updateTask(t.id, { description: "work happens on the source board" }, "triage");
    expect(u.ac_text_missing).toEqual(["a2"]);
    expect(eventsFor(t.id, "ac_text_missing").length).toBeGreaterThanOrEqual(2);
  });
});

describe("parseAcMap", () => {
  it("parses json text and objects, rejects non-strings", () => {
    expect(parseAcMap('{"a":"x"}')).toEqual({ a: "x" });
    expect(parseAcMap({ a: "x" })).toEqual({ a: "x" });
    expect(parseAcMap("not json")).toEqual({});
    expect(parseAcMap(["a"])).toEqual({});
    expect(parseAcMap({ a: 5 })).toEqual({});
    expect(parseAcMap(undefined)).toEqual({});
  });
});
