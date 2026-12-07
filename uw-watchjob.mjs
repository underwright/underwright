import postgres from "postgres";
import fs from "node:fs";
const jobId = process.argv[2];
const env = {};
for (const line of fs.readFileSync("/home/alan/code/underwright/.uw/control-plane/state/controller.env", "utf8").split("\n")) {
  const m = line.match(/^([A-Za-z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
const u = new URL(env.DATABASE_URL);
u.username = "uw_cp_underwright_yoga";
u.password = env.UNDERWRIGHT_HA_PASSWORD;
const sql = postgres(u.toString(), { max: 1 });
let last = "";
for (;;) {
  const [j] = await sql`SELECT status, attempt_id, lease_expires::text AS lease, coalesce(finished_at, started_at, created_at)::text AS upd, left(coalesce(result,''),300) AS result, left(coalesce(outcome_reason,''),200) AS reason FROM jobs WHERE id=${jobId}`;
  const line = `${j.status} ${j.upd}`;
  if (line !== last) {
    console.log(`[${new Date().toISOString()}] ${j.status} lease=${j.lease}${j.reason ? " reason=" + j.reason.replace(/\n/g, " ") : ""}`);
    last = line;
  }
  if (["done", "failed", "cancelled", "canceled"].includes(j.status)) {
    if (j.result) console.log("result:", j.result.replace(/\n/g, " "));
    break;
  }
  await new Promise((r) => setTimeout(r, 20000));
}
await sql.end();
