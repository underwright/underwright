/** gh-270 validation: HA leader-election build-vs-adopt decision record.
 *  Deliverable is a decision artifact (ADR-0018), so the validator checks the
 *  record itself — no deployed surface, no store, no network.
 *
 *  Positive: ADR-0018 exists, is indexed, covers every candidate named in
 *    #270 (advisory locks, pg-boss, graphile-worker, etcd, Consul/BUSL) and
 *    every decision criterion, and states a decision + revisit triggers.
 *  Negative: Consul/Serf (BUSL) is recorded as rejected, never adopted; the
 *    checker itself rejects a doc missing a candidate (guards against a
 *    vacuous pass).
 *  Run: node scripts/validate-gh-270.mjs   (exit 0 = all PASS) */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const adrPath = join(root, "docs/adr/0018-ha-leader-election-build-vs-adopt.md");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

const CANDIDATES = [/advisory lock/i, /pg-boss/i, /graphile-worker/i, /etcd/i, /consul/i];
const CRITERIA = [/store fit/i, /fencing/i, /no new infrastructure/i, /license/i, /maintainer health/i];
const missing = (doc, pats) => pats.filter((p) => !p.test(doc)).map(String);

check("positive: ADR-0018 exists", existsSync(adrPath));
const doc = existsSync(adrPath) ? readFileSync(adrPath, "utf8") : "";
const index = readFileSync(join(root, "docs/adr/README.md"), "utf8");
check("positive: ADR index links ADR-0018", index.includes("0018-ha-leader-election-build-vs-adopt.md"));
check("positive: every #270 candidate evaluated", missing(doc, CANDIDATES).length === 0, missing(doc, CANDIDATES).join(","));
check("positive: every decision criterion stated", missing(doc, CRITERIA).length === 0, missing(doc, CRITERIA).join(","));
check("positive: decision + revisit triggers recorded", /^## Decision/m.test(doc) && /revisit triggers/i.test(doc));
check("positive: implementation target is underwright-pro (gh-266)", /underwright-pro/.test(doc) && /gh-266/.test(doc));

const consulRow = doc.split("\n").find((l) => /^\|\s*HashiCorp Consul/i.test(l)) ?? "";
check("negative: Consul/Serf rejected on BUSL license", /BUSL/.test(consulRow) && /reject/i.test(consulRow), consulRow.trim());
check("negative: no BUSL candidate marked adopt", !doc.split("\n").some((l) => /BUSL/.test(l) && /\*\*adopt/i.test(l)));
const stripped = doc.replace(/graphile-worker/gi, "");
check("negative: checker flags a doc missing a candidate", missing(stripped, CANDIDATES).length === 1);

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
