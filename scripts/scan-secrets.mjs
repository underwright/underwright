#!/usr/bin/env node
// Fails when a tracked file contains an Underwright scoped credential
// (`uw_worker_…` / `uw_node_…` + 64 hex). Run in CI after `npm run build`
// (imports the compiled scanner). Findings print paths and line numbers only —
// never the token value.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { findScopedTokens, isAllowlisted } from '../dist/scoped-tokens.js';

const MAX_BYTES = 2 * 1024 * 1024;
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean);

const findings = [];
let skipped = 0;
for (const path of files) {
  let buf;
  try {
    if (statSync(resolve(root, path)).size > MAX_BYTES) { skipped++; continue; }
    buf = readFileSync(resolve(root, path));
  } catch {
    continue; // broken symlink or unreadable file
  }
  if (buf.subarray(0, 8000).includes(0)) { skipped++; continue; } // binary
  const text = buf.toString('utf8');
  if (isAllowlisted(path, text)) continue;
  for (const hit of findScopedTokens(text)) findings.push(`${path}:${hit.line} ${hit.kind} token`);
}

if (skipped > 0) console.error(`note: skipped ${skipped} file(s) that are binary or larger than ${MAX_BYTES / (1024 * 1024)} MiB`);

if (findings.length > 0) {
  console.error(`scoped credential pattern found in ${findings.length} location(s):`);
  for (const f of findings) console.error(`  ${f}`);
  console.error('These are per-job/per-node secrets. Remove them from history and revoke the backing job/session or node token (docs/security.md).');
  process.exit(1);
}
console.log(`no scoped credentials in ${files.length} tracked files`);
