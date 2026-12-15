// gh-28: the pg-gated suite list is derived so new suites can't silently miss
// the postgres CI job.
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs script without type declarations
import { discoverPgTestFiles, isPgGated } from "../scripts/pg-test-files.mjs";
// @ts-expect-error — plain .mjs script without type declarations
import { PG_TEST_FILES, checkReport } from "../scripts/check-pg-ran.mjs";

// Fixture snippets are concatenated so this file doesn't match the detector.
const ENV = "process" + ".env.";
const CONNECT = "PgStore" + ".connect(";
const FRESH = "connectFreshPg" + "(";

describe("pg-gated suite discovery", () => {
  it("selects suites that open a real PgStore from an env URL", () => {
    expect(isPgGated(`const s = await ${CONNECT}${ENV}DATABASE_URL!);`)).toBe(true);
    expect(isPgGated(`const PG_URL = ${ENV}UNDERWRIGHT_TEST_DATABASE_URL;\nawait ${FRESH}PG_URL);`)).toBe(true);
  });

  it("ignores suites that only clear DATABASE_URL or mock the sql client", () => {
    expect(isPgGated(`vi.stubEnv("DATABASE_URL", "");`)).toBe(false);
    expect(isPgGated(`const store = new (PgStore as any)(sql);`)).toBe(false);
  });

  it("covers the known pg suites and feeds check-pg-ran", () => {
    const files: string[] = discoverPgTestFiles();
    for (const f of ["test/store.test.ts", "test/node-postgres.test.ts", "test/reset-deferral.test.ts", "test/billing-caps.test.ts"]) {
      expect(files).toContain(f);
    }
    expect(files).not.toContain("test/pg-test-files.test.ts");
    expect(files).not.toContain("test/pstore-poll-lock.test.ts");
    expect(PG_TEST_FILES).toEqual(files);
  });

  it("check-pg-ran fails a report where a discovered suite is missing", () => {
    const results: { name: string; pass: boolean }[] = checkReport({ testResults: [] }, ["test/store.test.ts"]);
    expect(results.find((r) => r.name === "test/store.test.ts ran")?.pass).toBe(false);
  });
});
