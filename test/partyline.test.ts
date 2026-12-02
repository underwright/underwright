import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  issueFromSpecRef, issueResource, partylineAgentId, partylineHolder, partylineClause, partylineGate,
  probePartyline, syncPartylineClaims, startPartylineSync, isPartylineShared, PARTYLINE_FEATURE,
  type PartylineClaim,
} from "../src/partyline.js";
import { getDispatchPolicy } from "../src/policy.js";

// gh-165: Partyline bridge — dispatch claim skip, prompt claim protocol,
// partyline_shared workspace flag, node preflight.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
const POLICY = {
  dod: {}, enforcement: "observe",
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright", "covasant/Aura": "aura" },
    harness_order: ["claude"],
    partyline_shared: ["aura"],
    partyline: { profile: "dev-eastus2", max_age_seconds: 300 },
  },
  model_routing: { enabled: false },
};
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-pl-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "policy.json"), JSON.stringify(POLICY));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-pl-store-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return store;
}
async function node(store: any, name = "minipc", features: string[] = ["launch-model-flag", PARTYLINE_FEATURE]) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright", "aura"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  const r = await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"], features,
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  expect(r.error).toBeUndefined();
  return { ...issued, session };
}
const AURA = (n: number) => ({ title: `aura #${n}`, estimate: "M", ac_ids: ["ac-1"], spec_ref: `https://github.com/covasant/Aura/issues/${n}` });
const held = (n: number, agent = "alan_aura_7", expires = new Date(Date.now() + 600_000).toISOString()): PartylineClaim =>
  ({ agent_id: agent, repo: "covasant/Aura", resource_path: `issue:covasant/aura#${n}`, resource_type: "issue", expires_at: expires });
const poll = (store: any, n: any) => store.pollNodeJob(n.token, n.session.session_id, 0);

describe("pure helpers", () => {
  it("derives issue resources, line ids and holders", () => {
    expect(issueFromSpecRef("https://github.com/covasant/Aura/issues/5765")).toEqual({ repo: "covasant/Aura", number: 5765 });
    expect(issueFromSpecRef("gh-12")).toBeNull();
    expect(issueResource("covasant/Aura", 5765)).toBe("issue:covasant/Aura#5765");
    expect(partylineAgentId("Alan-Desktop.local")).toBe("uw_alan_desktop_local");
    const snap = { fetched_at: new Date().toISOString(), claims: [held(1), held(2, "uw_minipc"), held(3, "x", "2000-01-01T00:00:00Z")] };
    // case-insensitive: the line lower-cases resource paths
    expect(partylineHolder(snap, "issue:covasant/Aura#1", Date.now())?.agent_id).toBe("alan_aura_7");
    expect(partylineHolder(snap, "issue:covasant/Aura#2", Date.now(), "uw_minipc")).toBeUndefined(); // our own node
    expect(partylineHolder(snap, "issue:covasant/Aura#3", Date.now())).toBeUndefined();               // expired
  });

  it("partyline_shared is a workspace flag parsed from dispatch policy", () => {
    const d = getDispatchPolicy();
    expect(d.partyline_shared).toEqual(["aura"]);
    expect(d.partyline.profile).toBe("dev-eastus2");
    expect(isPartylineShared(d, "aura")).toBe(true);
    expect(isPartylineShared(d, "underwright")).toBe(false);
    expect(isPartylineShared({ partyline_shared: ["*"] }, "anything")).toBe(true);
    expect(getDispatchPolicy({ dispatch: { enabled: true } } as any).partyline_shared).toEqual([]);
  });

  it("gate fails closed on a stale or missing snapshot and a node without the client", () => {
    const base = { workspace: "aura", specRef: AURA(9).spec_ref, dispatch: getDispatchPolicy(), capabilitiesJson: JSON.stringify({ features: [PARTYLINE_FEATURE] }), nodeName: "minipc", now: Date.now() };
    expect(partylineGate({ ...base, snapshot: undefined })?.skip).toBe("pl-stale");
    expect(partylineGate({ ...base, snapshot: { claims: [], fetched_at: new Date(Date.now() - 3600_000).toISOString() } })?.skip).toBe("pl-stale");
    expect(partylineGate({ ...base, capabilitiesJson: "{}", snapshot: { claims: [], fetched_at: new Date().toISOString() } })?.skip).toBe("pl-missing");
    expect(partylineGate({ ...base, snapshot: { claims: [], fetched_at: new Date().toISOString() } })).toBeUndefined();
    expect(partylineGate({ ...base, workspace: "underwright", snapshot: undefined })).toBeUndefined(); // not shared
  });

  it("prompt clause carries the full register → claim-issue src: → broadcast → release protocol", () => {
    const c = partylineClause({ specRef: AURA(5765).spec_ref, node: "minipc", taskId: "gh-5765", harness: "claude" });
    expect(c).toContain("partyline --profile dev-eastus2 register uw_minipc");
    expect(c).toContain("claim-issue uw_minipc covasant/Aura issue:covasant/Aura#5765 --path src:covasant/Aura/");
    expect(c).toContain("clone-independent");
    expect(c).toMatch(/--type status.*--type done.*--type blocked/);
    expect(c).toContain("release uw_minipc covasant/Aura issue:covasant/Aura#5765");
    expect(c).toContain("release_resource");
  });
});

describe("node preflight probe", () => {
  function host(opts: { bin?: boolean; profile?: string | null }) {
    const dir = mkdtempSync(join(tmpdir(), "uw-pl-host-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "bin"));
    if (opts.bin !== false) { writeFileSync(join(dir, "bin", "partyline"), "#!/bin/sh\n"); chmodSync(join(dir, "bin", "partyline"), 0o755); }
    if (opts.profile !== null) writeFileSync(join(dir, ".databrickscfg"), `[DEFAULT]\n\n[${opts.profile ?? "dev-eastus2"}]\nhost = https://example.azuredatabricks.net\nauth_type = databricks-cli\n\n[other]\nhost = x\n`);
    return { pathEnv: join(dir, "bin"), home: dir, cfgFile: join(dir, ".databrickscfg") };
  }
  it("ready with client + dev-eastus2 profile", () => {
    expect(probePartyline({ ...host({}), profile: "dev-eastus2" }).status).toBe("ready");
  });
  it("missing without the client, the config, or the profile", () => {
    expect(probePartyline({ ...host({ bin: false }), profile: "dev-eastus2" })).toMatchObject({ status: "missing", detail: expect.stringContaining("PATH") });
    expect(probePartyline({ ...host({ profile: null }), profile: "dev-eastus2" })).toMatchObject({ status: "missing", detail: expect.stringContaining("no Databricks config") });
    expect(probePartyline({ ...host({ profile: "dev" }), profile: "dev-eastus2" })).toMatchObject({ status: "missing", detail: expect.stringContaining("[dev-eastus2]") });
  });
});

describe("dispatch claim check (SQLite store)", () => {
  it("skips an issue held on the line and logs pl-claimed; dispatches it once released", async () => {
    const store = fixture();
    const n = await node(store);
    const t = await store.createTask(AURA(5765));
    await syncPartylineClaims(store, { profile: "dev-eastus2", fetcher: async () => [held(5765)] });

    const res = await poll(store, n);
    expect(res.empty).toBe(true);
    expect(res.match.skipped["pl-claimed"]).toBe(1);
    const audit = (await store.auditLog(50)).filter((e: any) => e.action === "pl-claimed");
    expect(audit).toHaveLength(1);
    expect(audit[0].entity_id).toBe(t.id);
    expect(JSON.parse(audit[0].data)).toMatchObject({ resource: "issue:covasant/Aura#5765", holder: "alan_aura_7" });
    await poll(store, n); // re-evaluated next tick — audit is deduped
    expect((await store.auditLog(50)).filter((e: any) => e.action === "pl-claimed")).toHaveLength(1);

    // holder releases on the line → next sync clears it → dispatch proceeds
    const r = await syncPartylineClaims(store, { profile: "dev-eastus2", fetcher: async () => [] });
    expect(r.claims).toBe(0);
    const leased = await poll(store, n);
    expect(leased.task_id).toBe(t.id);
    expect(leased.node_spec.workspace_id).toBe("aura");
    expect(leased.node_spec.payload.prompt).toContain("claim-issue uw_minipc covasant/Aura issue:covasant/Aura#5765 --path src:covasant/Aura/");
    const synced = (await store.auditLog(50)).filter((e: any) => e.action === "synced");
    expect(JSON.parse(synced[0].data).released).toEqual(["issue:covasant/aura#5765@alan_aura_7"]);
  });

  it("fails closed (pl-stale) with no snapshot and (pl-missing) on a node without the client", async () => {
    const store = fixture();
    await store.createTask(AURA(1));
    const bare = await node(store, "bare", ["launch-model-flag"]);
    const nosnap = await poll(store, bare);
    expect(nosnap.match.skipped["pl-missing"]).toBe(1);
    const ready = await node(store, "ready");
    expect((await poll(store, ready)).match.skipped["pl-stale"]).toBe(1);
  });

  it("does not skip our own node's line claim, and leaves non-shared workspaces alone", async () => {
    const store = fixture();
    const n = await node(store);
    const own = await store.createTask(AURA(42));
    await store.setPartylineSnapshot([held(42, "uw_minipc")], "test");
    expect((await poll(store, n)).task_id).toBe(own.id);

    const store2 = fixture();
    const n2 = await node(store2, "minipc", ["launch-model-flag"]); // no client, no snapshot
    const uw = await store2.createTask({ ...AURA(1), spec_ref: "https://github.com/underwright/underwright/issues/1" });
    const leased = await poll(store2, n2);
    expect(leased.task_id).toBe(uw.id);
    expect(leased.node_spec.payload.prompt).not.toContain("PARTYLINE");
  });

  it("periodic sync refreshes the snapshot off the poll path and keeps the old one on failure", async () => {
    const store = fixture();
    let calls = 0;
    const stop = startPartylineSync(store, { profile: "p", intervalMs: 60_000, fetcher: async (profile) => { calls++; expect(profile).toBe("p"); return [held(7)]; } });
    await stop();
    expect(calls).toBe(1);
    const snap = await store.getPartylineSnapshot();
    expect(snap.claims).toHaveLength(1);
    const errors: unknown[] = [];
    await startPartylineSync(store, { profile: "p", intervalMs: 60_000, fetcher: async () => { throw new Error("line down"); }, onError: e => errors.push(e) })();
    expect(errors).toHaveLength(1);
    expect((await store.getPartylineSnapshot()).fetched_at).toBe(snap.fetched_at);
  });
});
