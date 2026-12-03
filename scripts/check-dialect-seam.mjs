#!/usr/bin/env node
// gh-206 AC1 validation: no inline dialect constructs remain in src/pstore.ts
// outside src/dialects/. Exits non-zero on failure.
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const file = "src/pstore.ts";
const text = readFileSync(file, "utf8");
const lines = text.split("\n");
const checks = [
  [/\bFOR UPDATE\b/, "FOR UPDATE"],
  [/\bSKIP LOCKED\b/, "SKIP LOCKED"],
  [/\bRETURNING\b/, "RETURNING"],
  [/\bON CONFLICT\b/, "ON CONFLICT"],
  [/::(int|text|timestamptz|interval|bigint|jsonb|boolean)\b/, "::cast"],
  [/\bmake_interval\b/, "make_interval"],
  [/\binterval\s+'[0-9]+ (hours|minutes)'/i, "interval literal"],
  [/\bread\s*=\s*false\b/, "read=false boolean literal"],
  [/\bTIMESTAMPTZ\b/, "TIMESTAMPTZ DDL"],
  [/\bBOOLEAN\b/, "BOOLEAN DDL"],
  [/\bBIGINT\b/, "BIGINT DDL"],
  [/\bJSONB\b/, "JSONB DDL"],
];
const hits = [];
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  const s = l.trim();
  if (s.startsWith("//") || s.startsWith("*") || s.startsWith("/*")) continue;
  for (const [pat, name] of checks) {
    if (pat.test(l)) hits.push({ line: i + 1, name, text: l.trim().slice(0, 160) });
  }
}
if (hits.length) {
  console.error(`FAIL: ${hits.length} inline dialect construct(s) in ${file}`);
  for (const h of hits) console.error(`  ${h.line}\t${h.name}\t${h.text}`);
  process.exit(1);
}
console.log(`PASS: no inline dialect constructs in ${file}`);

// Optional: run PG-backed tests when DATABASE_URL is provided.
const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (url) {
  console.log("Running PG-backed tests...");
  try {
    execSync("npx vitest run test/store.test.ts test/node-postgres.test.ts", { stdio: "inherit", env: process.env });
    console.log("PASS: PG-backed tests");
  } catch {
    console.error("FAIL: PG-backed tests");
    process.exit(1);
  }
} else {
  console.log("SKIP: UNDERWRIGHT_TEST_DATABASE_URL not set; PG-backed tests not run");
}
