import { describe, expect, it } from "vitest";
import { PgStore } from "../src/pstore.js";

/** board() must not degrade linearly with task count on network Postgres. */
describe("PgStore board dependency projection", () => {
  it("batches dependency reads instead of querying once per task", async () => {
    const taskCount = 20;
    const tasks = Array.from({ length: taskCount }, (_, i) => ({
      id: `t-${i}`, title: `task ${i}`, status: "open", priority: 2,
      claimed_by: null, lease_expires: null, blocked_artifacts: 0, undelivered: 0,
    }));
    let dependencyQueries = 0;
    const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(" ");
      if (text.includes("task_dependencies")) dependencyQueries++;
      if (text.includes("FROM tasks t LEFT JOIN claims")) return Promise.resolve(tasks);
      if (text.includes("FROM helpers")) return Promise.resolve([{ n: 0 }]);
      return Promise.resolve([]);
    };
    sql.unsafe = (query: string) => Promise.resolve([]);
    sql.json = (value: unknown) => value;

    const store = new (PgStore as any)(sql);
    const board = await store.board();

    expect(board.tasks).toHaveLength(taskCount);
    expect(dependencyQueries).toBeLessThanOrEqual(2);
  });
});
