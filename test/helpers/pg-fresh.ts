import { PgStore } from "../../src/pstore.js";

/**
 * gh-28: the pg-gated suites share one database, while the sqlite suites get
 * a fresh temp DB per test. connectFreshPg restores that isolation for pg —
 * every call truncates all public tables before handing over the store, so a
 * suite never sees another suite's (or a previous test's) fixtures.
 */
export async function connectFreshPg(url: string): Promise<PgStore> {
  const store = await PgStore.connect(url);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = (store as any).sql;
  const tables: { tablename: string }[] = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  if (tables.length) {
    const list = tables.map((t) => `"${t.tablename.replaceAll('"', "")}"`).join(", ");
    await sql.unsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
  }
  return store;
}
