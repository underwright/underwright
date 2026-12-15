// gh-28: derive the Postgres-gated test suites instead of hardcoding them, so
// a new suite that gates on a DB URL is picked up by `npm run test:pg` (and
// enforced by check-pg-ran) without anyone remembering to list it.
//
// A suite is pg-gated when it both reads a test database URL from the env
// (process.env.DATABASE_URL or process.env.UNDERWRIGHT_TEST_DATABASE_URL) and
// opens a real PgStore (PgStore.connect / connectFreshPg). Suites that only
// mention DATABASE_URL to clear it, or that construct PgStore over a mocked sql
// client, run in the ordinary build-test job and are excluded.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const READS_URL = /process\.env\.(?:UNDERWRIGHT_TEST_)?DATABASE_URL\b|process\.env\[["'](?:UNDERWRIGHT_TEST_)?DATABASE_URL["']\]|const PG_URL = process\.env/;
const OPENS_PG = /PgStore\.connect\(|connectFreshPg\(/;

/** True when the suite source opens a real Postgres store from an env URL. */
export function isPgGated(source) {
  return OPENS_PG.test(source) && READS_URL.test(source);
}

/** Repo-relative paths (test/<name>.test.ts) of every pg-gated suite, sorted. */
export function discoverPgTestFiles(root = ROOT) {
  const dir = join(root, "test");
  return readdirSync(dir)
    .filter((n) => n.endsWith(".test.ts"))
    .filter((n) => isPgGated(readFileSync(join(dir, n), "utf8")))
    .sort()
    .map((n) => `test/${n}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) console.log(discoverPgTestFiles().join("\n"));
