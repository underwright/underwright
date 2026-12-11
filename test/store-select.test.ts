import { describe, expect, it } from "vitest";
import { redactUrl, resolveStoreSelection, verifyMigrationCounts } from "../src/store-select.js";
import { openStore } from "../src/store.js";

const PG = "postgres://user:secret@lakebase.example:5432/uw?sslmode=require";

describe("resolveStoreSelection (gh-274)", () => {
  it("declared postgres selects Postgres and redacts credentials", () => {
    const sel = resolveStoreSelection({ UNDERWRIGHT_STORE: "postgres", DATABASE_URL: PG }, "x.db");
    expect(sel).toMatchObject({ ok: true, backend: "postgres", declared: true });
    if (sel.ok) {
      expect(sel.location).not.toContain("secret");
      expect(sel.location).not.toContain("user");
    }
  });
  it("lakebase is an alias for postgres", () => {
    expect(resolveStoreSelection({ UNDERWRIGHT_STORE: "Lakebase", DATABASE_URL: PG }, "x.db")).toMatchObject({ ok: true, backend: "postgres" });
  });
  it("declared postgres without DATABASE_URL refuses — never silently falls back to SQLite", () => {
    const sel = resolveStoreSelection({ UNDERWRIGHT_STORE: "postgres" }, "x.db");
    expect(sel.ok).toBe(false);
  });
  it("declared sqlite with DATABASE_URL set is a split-brain and refuses", () => {
    const sel = resolveStoreSelection({ UNDERWRIGHT_STORE: "sqlite", DATABASE_URL: PG }, "x.db");
    expect(sel.ok).toBe(false);
  });
  it("unknown value refuses", () => {
    expect(resolveStoreSelection({ UNDERWRIGHT_STORE: "mysql" }, "x.db").ok).toBe(false);
  });
  it("undeclared keeps legacy inference but reports declared=false", () => {
    expect(resolveStoreSelection({ DATABASE_URL: PG }, "x.db")).toMatchObject({ ok: true, backend: "postgres", declared: false });
    expect(resolveStoreSelection({}, "x.db")).toMatchObject({ ok: true, backend: "sqlite", declared: false, location: "x.db" });
  });
  it("redactUrl strips password and query", () => {
    expect(redactUrl(PG)).toBe("postgres://***@lakebase.example:5432/uw");
    expect(redactUrl("not a url")).toBe("<unparseable DATABASE_URL>");
  });
  it("openStore refuses a contradictory declaration instead of opening SQLite", async () => {
    const prev = { s: process.env.UNDERWRIGHT_STORE, u: process.env.DATABASE_URL };
    process.env.UNDERWRIGHT_STORE = "postgres";
    delete process.env.DATABASE_URL;
    try {
      await expect(openStore(":memory:")).rejects.toThrow(/refusing to fall back to SQLite/);
    } finally {
      if (prev.s === undefined) delete process.env.UNDERWRIGHT_STORE; else process.env.UNDERWRIGHT_STORE = prev.s;
      if (prev.u !== undefined) process.env.DATABASE_URL = prev.u;
    }
  });
});

describe("verifyMigrationCounts (gh-274)", () => {
  it("passes when target equals or is ahead of source with full key coverage", () => {
    const r = verifyMigrationCounts([
      { table: "tasks", source: 10, target: 10, missing_keys: 0 },
      { table: "events", source: 100, target: 120 },
    ]);
    expect(r.pass).toBe(true);
    expect(r.tables[1].reason).toBe("target ahead by 20");
  });
  it("fails when target is behind", () => {
    const r = verifyMigrationCounts([{ table: "tasks", source: 10, target: 9 }]);
    expect(r.pass).toBe(false);
    expect(r.tables[0].reason).toMatch(/behind/);
  });
  it("fails on missing keys even when counts match (rows replaced, not copied)", () => {
    const r = verifyMigrationCounts([{ table: "node_tokens", source: 5, target: 5, missing_keys: 2 }]);
    expect(r.pass).toBe(false);
  });
});
