import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { createExecutorRegistry, type NodeTask } from "../src/node-executors.js";
import {
  extractOmnigentSessionMarker, latestForkSession, sessionChain, withForkArgs, withOmnigentSession, FORK_SESSION_ID,
} from "../src/omnigent-session.js";

// gh-116: capture omnigent session ids on jobs, surface task → job → session,
// and fork the prior session on re-dispatch.

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uw-omni-")); dirs.push(d); return d; };

describe("extraction helpers", () => {
  it("takes the last explicit marker and trims trailing punctuation", () => {
    expect(extractOmnigentSessionMarker("x\nomnigent session: one\nOmnigent session: two.\n")).toBe("two");
    expect(extractOmnigentSessionMarker("Omnigent session: abc-123")).toBe("abc-123");
  });
  it("negative: no marker (bare omni URL, empty, null) captures nothing", () => {
    expect(extractOmnigentSessionMarker("see https://omni.example/t/1")).toBeNull();
    expect(extractOmnigentSessionMarker("")).toBeNull();
    expect(extractOmnigentSessionMarker(null)).toBeNull();
  });
  it("withOmnigentSession merges without clobbering an explicit value", () => {
    expect(withOmnigentSession({ exit_code: 0 }, "omnigent session: s1")).toEqual({ exit_code: 0, omnigent_session: "s1" });
    expect(withOmnigentSession(undefined, "omnigent session: s1")).toEqual({ omnigent_session: "s1" });
    const explicit = { omnigent_session: "stamped" };
    expect(withOmnigentSession(explicit, "omnigent session: other")).toBe(explicit);
    const none = { a: 1 };
    expect(withOmnigentSession(none, "no marker")).toBe(none);
  });
  it("fork ids are argv-safe: flag-like or shell-y ids are refused", () => {
    expect(FORK_SESSION_ID.test("sess_01J9-abc.def:2")).toBe(true);
    for (const bad of ["-rf", "--fork", "a b", "x;rm", "https://omni/x", ""]) expect(FORK_SESSION_ID.test(bad)).toBe(false);
    expect(latestForkSession([{ result_metadata: '{"omnigent_session":"--evil"}' }, { result_metadata: '{"omnigent_session":"older"}' }])).toBeNull();
    expect(latestForkSession([{ result_metadata: null }, { result_metadata: { omnigent_session: "s2" } }, { result_metadata: '{"omnigent_session":"s1"}' }])).toBe("s2");
    expect(latestForkSession([])).toBeNull();
  });
  it("withForkArgs splices after the run subcommand", () => {
    expect(withForkArgs(["run", "--harness", "codex", "-p"], "s1")).toEqual(["run", "--fork", "s1", "--harness", "codex", "-p"]);
    expect(withForkArgs(["-p"], "s1")).toEqual(["--fork", "s1", "-p"]);
  });
  it("sessionChain derives harness and forked_from, skipping jobs without a session", () => {
    const chain = sessionChain([
      { id: "j1", agent_id: "codex@n", status: "failed", node_spec: { payload: { harness: "codex" } }, result_metadata: '{"omnigent_session":"s1"}' },
      { id: "j2", agent_id: "claude@n", status: "done", node_spec: '{"payload":{"harness":"claude","fork_session":"s1"}}', result_metadata: '{"omnigent_session":"s2"}', retry_of: "j1" },
      { id: "j3", agent_id: "claude@n", status: "done", result_metadata: '{"exit_code":0}' },
    ]);
    expect(chain.map(c => [c.job_id, c.harness, c.omnigent_session, c.forked_from])).toEqual([
      ["j1", "codex", "s1", null], ["j2", "claude", "s2", "s1"],
    ]);
  });
});

describe("node executor (launch-agent)", () => {
  // A fake `omni` that echoes its argv and prints a session marker.
  function fakeHarness(name: string) {
    const dir = tmp();
    const exe = join(dir, name);
    writeFileSync(exe, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\nconsole.log("omnigent session: new-sess-42");\n`);
    chmodSync(exe, 0o755);
    return exe;
  }
  const policy = { allowed_task_types: ["launch-agent"] as any, workspace_ids: ["w1"], repository_ids: [] as string[] };
  const task = (params: any): NodeTask => ({ id: "t1", type: "launch-agent", params });
  const argvOf = (r: { result: string }) => JSON.parse(r.result.trim().split("\n")[0]);

  it("omni harness: appends --fork <id> and stamps the new session into metadata", async () => {
    const cfg = { workspaces: { w1: tmp() }, harnesses: { codex: { executable: fakeHarness("omni"), args: ["run", "--harness", "codex", "-p"] } } };
    const r = await createExecutorRegistry(policy, cfg).execute(task({ workspace_id: "w1", harness: "codex", prompt: "go", fork_session: "old-sess-1" }));
    expect(r.status).toBe("done");
    expect(argvOf(r)).toEqual(["run", "--fork", "old-sess-1", "--harness", "codex", "-p", "go"]);
    expect(r.metadata?.omnigent_session).toBe("new-sess-42");
  });

  it("negative: a native (non-omni) harness ignores fork_session", async () => {
    const cfg = { workspaces: { w1: tmp() }, harnesses: { claude: { executable: fakeHarness("claude"), args: ["-p"] } } };
    const r = await createExecutorRegistry(policy, cfg).execute(task({ workspace_id: "w1", harness: "claude", prompt: "go", fork_session: "old-sess-1" }));
    expect(r.status).toBe("done");
    expect(argvOf(r)).toEqual(["-p", "go"]);
  });

  it("negative: a flag-like fork_session is rejected before spawn", async () => {
    const cfg = { workspaces: { w1: tmp() }, harnesses: { codex: { executable: fakeHarness("omni"), args: ["run", "-p"] } } };
    const r = await createExecutorRegistry(policy, cfg).execute(task({ workspace_id: "w1", harness: "codex", prompt: "go", fork_session: "--dangerously" }));
    expect(r.status).toBe("failed");
    expect(r.result).toBe("invalid task parameters");
  });
});

describe("store capture (SQLite)", () => {
  function store() {
    const dir = tmp();
    process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
    const s: any = new SqliteStore(join(dir, "store.db"));
    dirs.push(dir);
    return s;
  }

  it("finishJob stores result_metadata.omnigent_session and get_task surfaces the chain", () => {
    const s = store();
    try {
      const t = s.createTask({ title: "x" });
      const j = s.submitJob({ agent_id: "a", type: "agent", task_id: t.id,
        agent: { harness: "codex", executable: "codex", args: [], prompt: "x", backend: "omnigent" } } as any);
      const started = s.nextJob("runner");
      s.finishJob(j.id, "done", "work...\nomnigent session: local-s1\n", "runner", started.lease_token);
      expect(JSON.parse(s.getJob(j.id).result_metadata)).toEqual({ omnigent_session: "local-s1" });
      const sessions = s.getTask(t.id).sessions;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ job_id: j.id, harness: "codex", omnigent_session: "local-s1", status: "done" });
    } finally { s.close(); }
  });

  it("negative: finishJob without a marker leaves result_metadata null and the chain empty", () => {
    const s = store();
    try {
      const t = s.createTask({ title: "x" });
      const j = s.submitJob({ agent_id: "a", type: "test", command: "echo", task_id: t.id } as any);
      const started = s.nextJob("runner");
      s.finishJob(j.id, "done", "plain output https://omni.example/t/1", "runner", started.lease_token);
      expect(s.getJob(j.id).result_metadata).toBeNull();
      expect(s.getTask(t.id).sessions).toEqual([]);
    } finally { s.close(); }
  });
});
