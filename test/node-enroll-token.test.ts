// gh-657: admin-minted per-node enrollment tokens — mint → enroll (pending) →
// approve (→ credential → poll) → revoke, on SQLite and (when configured) Postgres.
import { afterEach, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleDashboardRequest, renderFleetPage, workerInstallCommands, dashboardAuth, sessionCookie, SESSION_COOKIE } from "../src/dashboard.js";
import { parseEnrollString, enrollInsecureAllowed } from "../src/node-client.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const f of cleanup.splice(0).reverse()) await f(); });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const policy = { allowed_task_types: ["launch-agent" as const], workspace_ids: [], repository_ids: [], allow_remote_config: false };

function sqlite() {
  const dir = mkdtempSync(join(tmpdir(), "uw-657-"));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return store;
}
const enroll = (store: any, enroll_token?: string, name = "box") => {
  const secret = randomBytes(32).toString("hex");
  return Promise.resolve(store.createNodeEnrollment({ version: 1, name, platform: "linux", arch: "x64", device_secret_hash: hash(secret), insecure_transport: true, ...(enroll_token ? { enroll_token } : {}) }))
    .then((e: any) => ({ e, secret }));
};

async function roundTrip(store: any) {
  const minted = await store.mintNodeEnrollToken({ label: "build-box-1", policy }, "admin");
  expect(minted.token).toMatch(/^uw_enroll_[a-f0-9]{64}$/);
  expect((await store.listNodeEnrollTokens()).find((t: any) => t.id === minted.id)).toMatchObject({ state: "unused", label: "build-box-1" });

  // Enroll with the token → pending, visible against the token.
  const { e, secret } = await enroll(store, minted.token);
  expect(e.error).toBeUndefined();
  expect(e.label).toBe("build-box-1");
  expect(await store.exchangeNodeEnrollment(e.id, secret)).toMatchObject({ status: "pending" });
  expect((await store.listNodeEnrollTokens()).find((t: any) => t.id === minted.id)).toMatchObject({ state: "pending", enrollment_id: e.id });

  // Approve without a device code: the token stands in for it.
  const approved = await store.approveNodeEnrollment(e.id, "", policy, "admin");
  expect(approved.node_id).toBeTruthy();
  const cred = await store.exchangeNodeEnrollment(e.id, secret);
  expect(cred.token).toMatch(/^uw_node_/);
  const session = await store.startNodeSession(cred.token);
  expect(session.session_id).toBeTruthy();
  const poll = await store.pollNodeJob(cred.token, session.session_id, 0);
  expect(poll.error).toBeUndefined();
  const listed = (await store.listNodeEnrollTokens()).find((t: any) => t.id === minted.id);
  expect(listed.state).toBe("polling");
  expect((await store.listNodes()).find((n: any) => n.id === approved.node_id).name).toBe("build-box-1");

  // Token is spent: a second node cannot reuse it.
  expect((await enroll(store, minted.token)).e.status_code).toBe(401);

  // Revoking the token revokes the node — polling stops.
  expect(await store.revokeNodeEnrollToken(minted.id, "admin")).toMatchObject({ state: "revoked", node_id: approved.node_id });
  expect((await store.startNodeSession(cred.token)).error).toBeTruthy();
  expect((await store.pollNodeJob(cred.token, session.session_id, 0)).error).toBeTruthy();
  expect((await store.listNodeEnrollTokens()).find((t: any) => t.id === minted.id).state).toBe("node-revoked");

  // Secrets never land in the audit log or listings.
  const audit = JSON.stringify(await store.auditLog(1000));
  const listing = JSON.stringify(await store.listNodeEnrollTokens()) + JSON.stringify(await store.listNodeEnrollments());
  for (const s of [minted.token, hash(minted.token), cred.token, secret]) { expect(audit).not.toContain(s); expect(listing).not.toContain(s); }
  return approved.node_id;
}

it("mint → enroll → approve → poll → revoke round-trip (SQLite)", async () => { await roundTrip(sqlite()); });

it("refuses revoked, expired and unknown tokens; unapproved enrollments cannot lease", async () => {
  const store = sqlite();
  const revoked = await store.mintNodeEnrollToken({ label: "r" }, "admin");
  await store.revokeNodeEnrollToken(revoked.id, "admin");
  expect((await enroll(store, revoked.token)).e).toMatchObject({ status_code: 401 });
  expect((await enroll(store, "uw_enroll_" + "0".repeat(64))).e).toMatchObject({ status_code: 401 });

  const pending = await store.mintNodeEnrollToken({ label: "p" }, "admin");
  const { e, secret } = await enroll(store, pending.token);
  // No credential until approval; a forged node bearer is refused.
  expect(await store.exchangeNodeEnrollment(e.id, secret)).toMatchObject({ status: "pending" });
  expect((await store.startNodeSession("uw_node_" + "a".repeat(64))).error).toBeTruthy();
  // Revoking while pending rejects the enrollment — it can never exchange.
  await store.revokeNodeEnrollToken(pending.id, "admin");
  expect((await store.exchangeNodeEnrollment(e.id, secret)).error).toBeTruthy();
  expect((await store.approveNodeEnrollment(e.id, "", policy, "admin")).error).toBeTruthy();

  vi.useFakeTimers();
  const short = await store.mintNodeEnrollToken({ label: "s", ttl_seconds: 300 }, "admin");
  vi.setSystemTime(Date.now() + 301_000);
  expect((await enroll(store, short.token)).e).toMatchObject({ status_code: 401 });
  expect((await store.listNodeEnrollTokens()).find((t: any) => t.id === short.id).state).toBe("expired");
});

it("a restarted worker re-enrolls on a still-pending token; open enrollment still needs the code", async () => {
  const store = sqlite();
  const t = await store.mintNodeEnrollToken({ label: "c" }, "admin");
  const first = await enroll(store, t.token);
  const second = await enroll(store, t.token);
  expect(second.e.id).not.toBe(first.e.id);
  expect((await store.exchangeNodeEnrollment(first.e.id, first.secret)).error).toBeTruthy();
  expect((await store.approveNodeEnrollment(second.e.id, "", policy, "admin")).node_id).toBeTruthy();
  const open = await enroll(store);
  expect((await store.approveNodeEnrollment(open.e.id, "", policy, "admin")).error).toBeTruthy();
  expect((await store.approveNodeEnrollment(open.e.id, open.e.code, policy, "admin")).node_id).toBeTruthy();
});

it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)("mint → enroll → approve → poll → revoke round-trip (Postgres)", async () => {
  const store: any = await PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!);
  cleanup.push(() => store.close());
  await roundTrip(store);
});

it("fleet pane mints, approves and revokes without ever rendering the admin token", async () => {
  const store = sqlite();
  const ADMIN = "admin-secret-" + "z".repeat(40);
  const ctx = { origin: "https://plane.example", adminConfigured: true };
  const post = (path: string, form: Record<string, string | string[]> = {}) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
    return handleDashboardRequest(store, "POST", new URL("http://x" + path), body, ADMIN, undefined, ctx);
  };
  const minted = await post("/fleet/tokens", { label: "gpu-1", task_type: ["launch-agent", "run-script"], ttl_hours: "24" });
  expect(minted.html).toMatch(/uw_enroll_[a-f0-9]{64}/);
  expect(minted.html).toContain("underwright node enroll https://plane.example uw_enroll_");
  expect(minted.html).toContain("UW_ENROLL=&#39;https://plane.example#uw_enroll_");
  expect(minted.html).toContain("underwright-worker.service");
  expect(minted.html).not.toContain(ADMIN);
  const token = minted.html!.match(/uw_enroll_[a-f0-9]{64}/)![0];
  const [row] = await store.listNodeEnrollTokens();
  expect(row.policy.allowed_task_types).toEqual(["launch-agent", "run-script"]);
  const { e } = await enroll(store, token);
  const page = await handleDashboardRequest(store, "GET", new URL("http://x/fleet?token=" + ADMIN), new URLSearchParams(), ADMIN, undefined, ctx);
  expect(page.html).toContain(`/fleet/enrollments/${e.id}/approve`);
  expect(page.html).not.toContain(ADMIN);
  expect(page.html).not.toMatch(/uw_enroll_[a-f0-9]{64}/); // shown once, at mint only
  expect(await post(`/fleet/enrollments/${e.id}/approve`)).toEqual({ redirect: "/fleet" });
  expect((await store.listNodeEnrollTokens())[0].state).toBe("approved");
  expect(await post(`/fleet/tokens/${row.id}/revoke`)).toEqual({ redirect: "/fleet" });
  expect((await store.listNodeEnrollTokens())[0].state).toBe("node-revoked");
  // Without a server-side admin token the pane refuses mutations.
  const off = await handleDashboardRequest(store, "POST", new URL("http://x/fleet/tokens"), new URLSearchParams({ label: "x" }), undefined, undefined, { adminConfigured: false });
  expect(off.status).toBe(503);
});

it("session cookie never carries the raw admin token", () => {
  const ADMIN = "admin-secret-xyz";
  const cookie = sessionCookie(ADMIN, true);
  expect(cookie).not.toContain(ADMIN);
  const value = decodeURIComponent(cookie.split(";")[0].split("=")[1]);
  expect(dashboardAuth(ADMIN, { cookie: `${SESSION_COOKIE}=${value}` }, new URL("http://x/board"))).toMatchObject({ ok: true, via: "cookie" });
  // The raw token as a cookie is no longer accepted.
  expect(dashboardAuth(ADMIN, { cookie: `${SESSION_COOKIE}=${ADMIN}` }, new URL("http://x/board")).ok).toBe(false);
});

it("parses UW_ENROLL strings and gates plain http to loopback", () => {
  const tok = "uw_enroll_" + "b".repeat(64);
  expect(parseEnrollString(`https://p.example#${tok}`)).toEqual({ url: "https://p.example", token: tok });
  expect(parseEnrollString(`https://p.example ${tok}`)).toEqual({ url: "https://p.example", token: tok });
  expect(() => parseEnrollString("https://p.example#nope")).toThrow(/UW_ENROLL/);
  expect(() => parseEnrollString("uw_node_" + "a".repeat(64))).toThrow();
  expect(enrollInsecureAllowed("http://127.0.0.1:8741", false)).toBe(true);
  expect(enrollInsecureAllowed("http://plane.lan:8741", false)).toBe(false);
  expect(enrollInsecureAllowed("http://plane.lan:8741", true)).toBe(true);
  expect(workerInstallCommands("http://plane.lan", tok, "x").docker).toContain("UW_ALLOW_INSECURE=1");
  expect(renderFleetPage({ tokens: [], nodes: [], enrollments: [] }, { adminConfigured: false })).toContain("Node enrollment is disabled");
});
