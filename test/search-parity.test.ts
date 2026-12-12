// task-de5cabc4: search_context contract, run identically against SqliteStore
// and PgStore. Each backend gets the same seed (helpers, artifacts, evidence)
// and every query must return the same logical entity set on both.
//
// Postgres runs when UNDERWRIGHT_TEST_DATABASE_URL points at a disposable test
// database (gh-28 CI job). The PG database is shared with other suites, so the
// seed is tagged per run and results are compared on seeded rows only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import type { IStore } from "../src/istore.js";
import { parseSearchQuery, toFts5Match, toTsQuery } from "../src/search-query.js";

// letters only: a single token on both engines, never stemmed into something else
const TAG = "zq" + Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");

type Seeded = { ids: Map<string, string>; cleanup: () => Promise<void> };

async function seed(s: IStore): Promise<Seeded> {
  const ids = new Map<string, string>(); // backend id -> logical key
  const t = await s.createTask({ title: `search parity ${TAG}`, created_by: "parity" } as any);
  const h = async (key: string, a: any) => { const r = await s.registerHelper({ agent_id: "parity", kind: "util", ...a }); ids.set(r.id, key); return r.id; };
  await h("hLog", { path: `src/utils/log-${TAG}.ts`, symbol: "structuredLog", summary: `structured logger for node-safety checks ${TAG}`,
    content: `// ${TAG}\nexport const structuredLog = (msg: string) => console.error(msg);\n` });
  await h("hKill", { path: `src/utils/kill-${TAG}.ts`, symbol: "killTree", summary: `kill a TERM-resistant child process group ${TAG}`,
    usage: "killTree(pid)", content: `// ${TAG}\nexport function killTree(pid: number) { process.kill(-pid, "SIGKILL"); }\n` });
  const dep = await h("hDep", { path: `src/utils/oldlog-${TAG}.ts`, symbol: "oldLog", summary: `legacy logger ${TAG}`,
    content: `// ${TAG} legacy\nexport const oldLog = console.log;\n` });
  await s.curateHelper({ id: dep, status: "deprecated", agent_id: "parity", reason: "superseded" } as any);
  const a1 = await s.postArtifact({ task_id: t.id, agent_id: "parity", kind: "spec", title: "Node safety spec",
    content: `The node-safety gate rejects TERM-resistant child processes. ${TAG}` });
  ids.set(a1.id, "aSpec");
  const a2 = await s.postArtifact({ task_id: t.id, agent_id: "parity", kind: "note", content: `Decided on logger rotation. ${TAG}` });
  ids.set(a2.id, "aNote");
  const e1 = await s.reportEvidence({ task_id: t.id, agent_id: "parity", kind: "test_run", command: "npm test",
    output: `resistance suite: 12 passed; logger ok ${TAG}` } as any);
  ids.set(e1.id, "eRun");
  const cleanup = async () => {
    const sql = (s as any).sql;
    if (!sql) return;
    const all = [...ids.keys()];
    await sql`DELETE FROM evidence WHERE id = ANY(${all})`;
    await sql`DELETE FROM artifacts WHERE id = ANY(${all})`;
    await sql`DELETE FROM helpers WHERE id = ANY(${all})`;
  };
  return { ids, cleanup };
}

/** query, kinds, expected logical keys */
const CASES: [string, string[] | undefined, string[]][] = [
  ["logger", undefined, ["aNote", "eRun", "hLog"]],                     // default kinds incl. evidence; deprecated hidden
  ["node-safety", undefined, ["aSpec", "hLog"]],                         // hyphenated
  ["TERM-resistant child", undefined, ["aSpec", "hKill"]],               // multi-word + hyphen, AND semantics
  ["resist*", undefined, ["aSpec", "eRun", "hKill"]],                    // prefix
  ["logger", ["artifact"], ["aNote"]],                                   // kinds filter
  ["logger", ["evidence", "helper"], ["eRun", "hLog"]],                  // multi-kind filter
  ["killTree", undefined, ["hKill"]],                                    // helper usage/source are searchable
  [TAG, undefined, ["aNote", "aSpec", "eRun", "hKill", "hLog"]],         // every live seed
  [TAG, ["helper"], ["hKill", "hLog"]],
  [`"${TAG}`, undefined, ["aNote", "aSpec", "eRun", "hKill", "hLog"]],   // stray engine syntax is inert
  [`${TAG} helper`, undefined, []],                                      // entity_type is not content
  [`${TAG} parity`, undefined, []],                                      // agent_id is not content
  [`${TAG} legacy`, undefined, []],                                      // deprecated helper never surfaces
  ["  ", undefined, []],
  ["--", undefined, []],
];

function contract(name: string, open: () => Promise<IStore>, close: (s: IStore) => Promise<void>) {
  describe(`search_context contract: ${name}`, () => {
    let s: IStore;
    let seeded: Seeded;
    const keys = (rows: any[]) => [...new Set(rows.map((r) => seeded.ids.get(r.entity_id)).filter(Boolean))].sort();
    beforeAll(async () => { s = await open(); seeded = await seed(s); });
    afterAll(async () => { await seeded?.cleanup(); if (s) await close(s); });

    for (const [q, kinds, want] of CASES) {
      it(`${JSON.stringify(q.replace(TAG, "<tag>"))} kinds=${kinds?.join("+") ?? "default"} → [${want.join(",")}]`, async () => {
        const rows = await s.searchContext(q, kinds);
        expect(keys(rows)).toEqual(want);
        if (kinds) expect(rows.every((r: any) => kinds.includes(r.entity_type))).toBe(true);
      });
    }

    it("row shape: helpers carry status + module, snippets highlight with >>>…<<<", async () => {
      const rows = await s.searchContext(`node-safety ${TAG}`);
      const helper = rows.find((r: any) => seeded.ids.get(r.entity_id) === "hLog");
      expect(helper).toMatchObject({ entity_type: "helper", title: "structuredLog", status: "candidate", module: `underwright:helper/${helper.entity_id}` });
      const art = rows.find((r: any) => seeded.ids.get(r.entity_id) === "aSpec");
      expect(art).toMatchObject({ entity_type: "artifact", title: "Node safety spec" });
      expect(art.snippet).toMatch(/>>>node<<</i);
      const ev = (await s.searchContext(`resist* ${TAG}`, ["evidence"]))[0];
      expect(ev).toMatchObject({ entity_type: "evidence", title: "test_run" });
      expect(ev.snippet).toMatch(/>>>resistance<<</i);
    });

    it("kinds=[symbol] searches the code index only", async () => {
      const rows = await s.searchContext(TAG, ["symbol"]);
      expect(rows.every((r: any) => r.entity_type === "symbol")).toBe(true);
    });
  });
}

const sqliteDirs: string[] = [];
contract("sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-search-parity-"));
  sqliteDirs.push(dir);
  return new SqliteStore(join(dir, "store.db"));
}, async (s) => { await s.close(); for (const d of sqliteDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
describe.skipIf(!PG_URL)("postgres", () => {
  contract("postgres", async () => {
    const { PgStore } = await import("../src/pstore.js");
    return PgStore.connect(PG_URL!) as Promise<IStore>;
  }, async (s) => { await s.close(); });
});

describe("search-query normaliser", () => {
  it("splits hyphens, keeps prefixes, drops engine syntax", () => {
    expect(parseSearchQuery(` TERM-resistant  child "x resist* `)).toEqual([
      { word: "term", prefix: false }, { word: "resistant", prefix: false }, { word: "child", prefix: false },
      { word: "x", prefix: false }, { word: "resist", prefix: true },
    ]);
    expect(parseSearchQuery("gh-28*")).toEqual([{ word: "gh", prefix: false }, { word: "28", prefix: true }]);
    expect(parseSearchQuery(`" - * OR( `)).toEqual([{ word: "or", prefix: false }]);
  });

  it("renders the same terms for FTS5 and tsquery", () => {
    const t = parseSearchQuery("node-safety resist*");
    expect(toFts5Match(t)).toBe(`{title content} : ("node" AND "safety" AND "resist"*)`);
    expect(toTsQuery(t)).toBe("node & safety & resist:*");
  });

  it("indexes a SQLite symbol hit under kinds=[symbol] and default kinds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-search-sym-"));
    const s = new SqliteStore(join(dir, "store.db"));
    try {
      s.upsertCodeFile("a.ts", "h", [{ name: "parseConfig", kind: "function", line: 1, end_line: 3, exported: true }], [], "t");
      expect(s.searchContext("parseConfig", ["symbol"])).toEqual([
        expect.objectContaining({ entity_type: "symbol", entity_id: "a.ts:1", title: "parseConfig" }),
      ]);
      expect(s.searchContext("parseConfig").some((r: any) => r.entity_type === "symbol")).toBe(true);
      expect(s.searchContext("parseConfig", ["helper"])).toEqual([]);
    } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("backfills evidence reported before search indexing (v15 migration)", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-search-mig-"));
    const path = join(dir, "store.db");
    let s: any = new SqliteStore(path);
    const t = s.createTask({ title: "x" });
    const e = s.reportEvidence({ task_id: t.id, agent_id: "a", kind: "test_run", output: "quokka suite green" });
    s.db.exec("DELETE FROM search_idx WHERE entity_type='evidence'; PRAGMA user_version = 14;");
    expect(s.searchContext("quokka")).toEqual([]);
    s.close();
    s = new SqliteStore(path);
    try {
      expect(s.searchContext("quokka").map((r: any) => r.entity_id)).toEqual([e.id]);
    } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
