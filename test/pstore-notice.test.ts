import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// gh: CLI stdout must stay clean JSON — postgres.js defaults onnotice to
// console.log (stdout), so every pg-backed CLI command spews DDL NOTICE
// objects before its real output and breaks JSON.parse consumers (the watch
// timer's github mirror failed on this every 10 minutes).

const captured: { url: string; opts: Record<string, unknown> }[] = [];

vi.mock("postgres", () => ({
  default: (url: string, opts: Record<string, unknown>) => {
    captured.push({ url, opts });
    const sql = (..._args: unknown[]) => Promise.resolve([]);
    sql.unsafe = () => Promise.resolve([]);
    sql.end = () => Promise.resolve();
    return sql;
  },
}));

const { PgStore } = await import("../src/pstore.js");

describe("PgStore.connect notice handling", () => {
  beforeEach(() => {
    captured.length = 0;
    delete process.env.UW_PG_TOKEN_CMD;
  });

  afterEach(() => vi.restoreAllMocks());

  it("passes an onnotice handler that keeps notices off stdout", async () => {
    await PgStore.connect("postgres://example.invalid/db");
    expect(captured.length).toBe(1);
    const onnotice = captured[0].opts.onnotice;
    expect(typeof onnotice).toBe("function");

    // Whatever the handler does, stdout must stay clean for JSON consumers.
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    (onnotice as (n: unknown) => void)({ severity: "NOTICE", message: 'relation "tasks" already exists, skipping' });
    spy.mockRestore();
    expect(writes).toEqual([]);
  });

  // gh-785 follow-up (yoga cutover 2026-12-31): PgStore.connect must route
  // through pgClient, which attaches the UW_PG_TOKEN_CMD bridge only for
  // passwordless URLs. Attaching it unconditionally both breaks startup when
  // the bridge credential has expired and silently shadows member-role auth
  // (postgres.js prefers the password option over URL userinfo).
  it("does not attach the token bridge when the URL already carries a password", async () => {
    process.env.UW_PG_TOKEN_CMD = "false"; // would fail if ever executed
    await PgStore.connect("postgres://uw_cp_underwright_yoga:rolepw@example.invalid/db?sslmode=require");
    expect(captured.length).toBe(1);
    expect(captured[0].opts.password).toBeUndefined();
  });

  it("attaches the token bridge for passwordless URLs", async () => {
    process.env.UW_PG_TOKEN_CMD = "echo tok";
    await PgStore.connect("postgres://admin@example.invalid/db?sslmode=require");
    expect(captured.length).toBe(1);
    expect(typeof captured[0].opts.password).toBe("function");
  });
});
