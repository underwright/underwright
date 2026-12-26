import { describe, expect, it } from "vitest";
import { PgStore } from "../src/pstore.js";

function mockPg() {
  const rows = new Map<string, any>();
  const calls: string[] = [];
  let begins = 0;
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ? ");
    calls.push(text);
    if (text.includes("FROM autonomy_state WHERE scope=")) {
      const row = rows.get(String(values[0]));
      return Promise.resolve(row ? [row] : []);
    }
    if (text.includes("FROM autonomy_state ORDER BY scope ASC")) {
      return Promise.resolve([...rows.values()].sort((a, b) => a.scope.localeCompare(b.scope)));
    }
    if (text.includes("INSERT INTO autonomy_state")) {
      const [scope, value, updated_by, updated_at] = values as [string, any, string, string];
      rows.set(scope, { scope, value_json: value, updated_by, updated_at });
      return Promise.resolve([]);
    }
    if (text.includes("INSERT INTO events")) return Promise.resolve([]);
    return Promise.resolve([]);
  };
  sql.json = (value: unknown) => value;
  sql.begin = async (work: (tx: any) => Promise<unknown>) => {
    begins++;
    return work(sql);
  };
  return { sql, rows, calls, begins: () => begins };
}

describe("PgStore autonomy state", () => {
  it("sets, reads, lists, and resumes pause scopes transactionally", async () => {
    const pg = mockPg();
    const store = new (PgStore as any)(pg.sql);

    expect(await store.getAutonomyState("fleet")).toBeNull();
    const paused = await store.setAutonomyState("underwright/underwright", true, "tester", "freeze");
    expect(paused).toMatchObject({ scope: "underwright/underwright", paused: true, reason: "freeze", updated_by: "tester" });
    expect((await store.getAutonomyState("underwright/underwright")).paused).toBe(true);
    expect((await store.listAutonomyStates()).map((s: any) => s.scope)).toEqual(["underwright/underwright"]);

    const resumed = await store.setAutonomyState("underwright/underwright", false, "tester");
    expect(resumed.paused).toBe(false);
    expect(pg.begins()).toBe(2);
    for (const [index, text] of pg.calls.entries()) {
      if (!text.includes("INSERT INTO autonomy_state")) continue;
      expect(pg.calls[index + 1]).toContain("INSERT INTO events");
    }
  });
});
