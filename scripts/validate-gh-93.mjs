#!/usr/bin/env node
// gh-93 validation: update_task must accept `priority` over MCP, persist it,
// reorder the board, and reject out-of-range values.
//
//   npm run build && node scripts/validate-gh-93.mjs
//
// Requirements: a built checkout (dist/) and installed node_modules. Runs the
// real MCP server (createServer) over an in-memory transport against a fresh
// :memory: SQLite store. No fixtures, no shared state, nothing to tear down.
// The store layer already whitelists priority. The MCP zod schema decides
// whether the field reaches it, so this goes through the tool surface, not Store.
//
// Each case prints PASS/FAIL. Exit code is non-zero on any FAIL.
// Before the fix (main @ f2d8b94) all three cases FAIL. After PR #173 they PASS.
import { createServer } from "../dist/server.js";
import { SqliteStore } from "../dist/store.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const store = new SqliteStore(":memory:");
const { server } = createServer(store, false);
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "validate-gh-93", version: "1" });
await client.connect(clientT);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, text: r.content?.[0]?.text };
};
const json = async (name, args) => JSON.parse((await call(name, args)).text);
let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

const a = await json("create_task", { title: "gh-93 validator a" });
const b = await json("create_task", { title: "gh-93 validator b" });

// positive: reprioritize b (default 2) to 0 via the update_task tool
await call("update_task", { task_id: b.id, actor: "validate-gh-93", priority: 0 });
const gotB = await json("get_task", { task_id: b.id });
report(gotB.priority === 0, "update_task priority=0 persists", `priority=${gotB.priority}`);

// positive: reprioritized task now sorts ahead of the older default-priority task
const list = await json("list_tasks", {});
report(list[0]?.id === b.id, "reprioritized task sorts first on the board", `order=${list.map(t => t.id).join(",")}`);

// negative: out-of-range priority is rejected by the schema and not persisted
const bad = await call("update_task", { task_id: a.id, actor: "validate-gh-93", priority: 9 });
const gotA = await json("get_task", { task_id: a.id });
report(bad.isError && gotA.priority === 2, "update_task priority=9 rejected, value unchanged", `isError=${bad.isError} priority=${gotA.priority}`);

await client.close();
process.exit(failed ? 1 : 0);
