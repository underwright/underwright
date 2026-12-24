/** gh-272 post-deploy validation: node-route store-error handling.
 *  Positive: a healthy session call returns 200; a transient store fault
 *  (deadlock/serialization/lock/shutdown/connection/busy SQLSTATEs) maps to
 *  503 + retry_after and logs `node request store error` with the SQLSTATE.
 *  Negative: a non-transient store fault stays a generic 500 with no internal
 *  detail in the body; schema rejections stay 400.
 *  Hermetic — drives handleNodeHttp from dist/ with a stub store, no server,
 *  no database. Run: node scripts/validate-gh-272.mjs  (after npm run build).
 *  Optional live probe: UW_VALIDATE_URL=http://host:8741 also POSTs a real
 *  /nodes/v1/session with a bogus token and expects 401 (endpoint alive). */
const { handleNodeHttp } = await import("../dist/node-http.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

function fakeReq(url, body, token) {
  const payload = Buffer.from(JSON.stringify(body));
  return {
    method: "POST", url,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() { yield payload; },
    destroy() {},
  };
}
function fakeRes() {
  const res = {
    destroyed: false, headersSent: false, writableEnded: false,
    status: 0, headers: {}, body: "",
    writeHead(s, h) { res.status = s; Object.assign(res.headers, h ?? {}); res.headersSent = true; return res; },
    end(d) { if (d) res.body += d; res.writableEnded = true; return res; },
    once() { return res; }, off() { return res; }, on() { return res; },
  };
  return res;
}
const token = "uw_node_" + "0".repeat(64);
const session = async (store) => {
  const res = fakeRes();
  await handleNodeHttp(store, fakeReq("/nodes/v1/session", { version: 1 }, token), res, true);
  return res;
};

// ---- positive: healthy call -----------------------------------------------
{
  const res = await session({ startNodeSession: async () => ({ node_id: "n", session_id: "s", expires_at: "e", policy: {} }) });
  check("positive: healthy /nodes/v1/session returns 200", res.status === 200 && JSON.parse(res.body).session_id === "s");
}

// ---- positive: transient store fault → 503 + retry_after + logged SQLSTATE -
{
  const warnings = [];
  const warn = console.warn; console.warn = (...a) => warnings.push(a.join(" "));
  let res;
  try {
    res = await session({ startNodeSession: async () => { throw Object.assign(new Error("deadlock detected"), { code: "40P01" }); } });
  } finally { console.warn = warn; }
  check("positive: transient store fault maps to 503", res.status === 503, `status=${res.status}`);
  check("positive: 503 carries retry_after", (JSON.parse(res.body || "{}").retry_after ?? 0) > 0);
  check("positive: store error logged with SQLSTATE", warnings.some(w => w.includes("node request store error") && w.includes("code=40P01")), warnings.join(" | ").slice(0, 120));
}

// ---- negative: non-transient fault → generic 500, no internals leak -------
{
  const res = await session({ startNodeSession: async () => { throw Object.assign(new Error('relation "nodes" does not exist'), { code: "42P01" }); } });
  check("negative: non-transient store fault stays 500", res.status === 500, `status=${res.status}`);
  check("negative: 500 body leaks no internals", res.body === '{"error":"node request failed"}', res.body.slice(0, 100));
}

// ---- negative: schema rejection stays 400 ---------------------------------
{
  const res = await session({ startNodeSession: async () => { const e = new Error("bad"); e.name = "ZodError"; e.issues = []; e.constructor = { name: "ZodError" }; throw e; } });
  // A plain Error named ZodError is not instanceof z.ZodError — expect 500;
  // the real schema path is exercised by the 400 below via a bad body.
  check("negative: non-schema non-store error stays 500", res.status === 500);
  const bad = fakeRes();
  await handleNodeHttp({}, fakeReq("/nodes/v1/session", { version: 2 }, token), bad, true);
  check("negative: schema rejection stays 400", bad.status === 400, `status=${bad.status}`);
}

// ---- optional live probe ---------------------------------------------------
if (process.env.UW_VALIDATE_URL) {
  const res = await fetch(process.env.UW_VALIDATE_URL.replace(/\/$/, "") + "/nodes/v1/session", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ version: 1 }),
  });
  check("live: node session endpoint answers (401 for bogus token, not 500)", res.status === 401, `status=${res.status}`);
}

process.exit(failures ? 1 : 0);
