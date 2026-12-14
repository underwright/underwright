#!/usr/bin/env bash
# gh-491 post-deploy validation: GitHub Copilot CLI as a worker harness.
#   1 positive: `node config init` on a PATH with a copilot stub detects the harness.
#   2 negative: the same init on a PATH without copilot leaves it out.
#   3 negative: a hand-written copilot entry missing --allow-all-tools makes
#               `node config validate` print the UNATTENDED warning.
#   4 positive: prepareLaunchDir writes .copilot/mcp-config.json exposing the
#               task-scoped underwright server (tools:["*"]) and git-excludes it.
#   5 pos+neg: install-agents.sh verify --agents copilot exits 0 with a stub
#              binary + credential file, nonzero when the binary is absent.
# Requirements: `npm run build` first (uses dist/). Prints PASS/FAIL per case
# and exits non-zero on any failure.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CLI="$ROOT/dist/cli.js"
NODE="$(command -v node)"
[[ -f "$CLI" ]] || { echo "INCONCLUSIVE: dist/cli.js missing — run npm run build first"; exit 2; }
[[ -f "$ROOT/dist/node-executors.js" ]] || { echo "INCONCLUSIVE: dist/node-executors.js missing — run npm run build first"; exit 2; }

TMP="$(mktemp -d /tmp/uw-validate-491-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
check() { # name ok detail
  if [[ "$2" == 0 ]]; then PASS=$((PASS+1)); echo "PASS $1"
  else FAIL=$((FAIL+1)); echo "FAIL $1 — $3"; fi
}

# --- stub bin dir: copilot present (or absent) without touching the host ------
STUB="$TMP/bin"; mkdir -p "$STUB"
printf '#!/usr/bin/env bash\necho copilot-stub 0.0.0\n' > "$STUB/copilot"
chmod +x "$STUB/copilot"
# minimal PATH keeps node/git/npm reachable for the script itself
BASEPATH="$(dirname "$NODE"):/usr/bin:/bin"
STUBPATH="$STUB:$BASEPATH"
# a PATH that provably lacks copilot AND omni — the real copilot binary sits in
# nvm's bin dir next to node, so node alone is symlinked into a private dir
MINBIN="$TMP/minbin"; mkdir -p "$MINBIN"; ln -s "$NODE" "$MINBIN/node"
MINPATH="$MINBIN:/usr/bin:/bin"

# --- case 1 (positive): probe detects copilot --------------------------------
CFG1="$TMP/cfg-present.json"
PATH="$STUBPATH" "$NODE" "$CLI" node config init --config "$CFG1" >/dev/null 2>&1
grep -q '"copilot"' "$CFG1" 2>/dev/null
check "config init detects copilot on PATH" $? "$(cat "$CFG1" 2>/dev/null | head -5)"
grep -q '\--allow-all-tools' "$CFG1" 2>/dev/null
check "probed copilot entry carries the unattended flag" $? "$(grep -A3 copilot "$CFG1" 2>/dev/null)"
"$NODE" --input-type=module - "$CFG1" "$ROOT" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { smokeHarness, SMOKE_FILE, SMOKE_MARKER, SMOKE_PROMPT } = await import(`${process.argv[3]}/dist/node-config.js`);
const h = JSON.parse(readFileSync(process.argv[2], 'utf8')).harnesses.copilot;
const result = await smokeHarness(h, { run: async (plan) => {
  if (plan.args[plan.args.indexOf('-p') + 1] !== SMOKE_PROMPT) return { status: 'failed', result: 'prompt must immediately follow -p' };
  writeFileSync(join(plan.cwd, SMOKE_FILE), SMOKE_MARKER);
  return { status: 'done', result: SMOKE_MARKER };
} });
process.exitCode = result.ok ? 0 : 1;
JS
check "probed copilot argv puts prompt directly after -p" $?

# --- case 2 (negative): absent from a PATH without it ------------------------
CFG2="$TMP/cfg-absent.json"
PATH="$MINPATH" "$NODE" "$CLI" node config init --config "$CFG2" >/dev/null 2>&1
if grep -q '"copilot"' "$CFG2" 2>/dev/null; then
  check "config init omits copilot when binary absent" 1 "copilot still present"
else
  check "config init omits copilot when binary absent" 0
fi

# --- case 3 (negative): missing bypass flag → UNATTENDED warning -------------
CFG3="$TMP/cfg-manual.json"
printf '{"workspaces":{},"harnesses":{"copilot":{"executable":"%s","args":["-p"]}}}\n' "$STUB/copilot" > "$CFG3"
OUT="$("$NODE" "$CLI" node config validate --config "$CFG3" 2>&1)"
echo "$OUT" | grep -qi 'allow-all-tools'
check "validate warns on copilot entry missing --allow-all-tools" $? "$OUT"
# and the correct entry must not warn
printf '{"workspaces":{},"harnesses":{"copilot":{"executable":"%s","args":["--allow-all-tools","-p"]}}}\n' "$STUB/copilot" > "$CFG3"
OUT="$("$NODE" "$CLI" node config validate --config "$CFG3" 2>&1)"
if echo "$OUT" | grep -qi 'allow-all-tools'; then
  check "validate quiet on compliant copilot entry" 1 "$OUT"
else
  check "validate quiet on compliant copilot entry" 0
fi

# --- case 4 (positive): launch-dir worker MCP config -------------------------
WS="$TMP/ws"; mkdir -p "$WS"
git -C "$WS" init -q 2>/dev/null && git -C "$WS" -c user.email=v@v -c user.name=v commit -qm init --allow-empty 2>/dev/null
MCP_OUT="$("$NODE" --input-type=module -e "
import { prepareLaunchDir } from '$ROOT/dist/node-executors.js';
const r = prepareLaunchDir('$WS', { id: 'job-v491', type: 'launch-agent', worker: { UNDERWRIGHT_MCP_URL: 'http://127.0.0.1:8741/mcp', UNDERWRIGHT_TOKEN: 'scoped-tok', UNDERWRIGHT_TASK_ID: 'task-v491' } }, '');
console.log(r.cwd);
" 2>&1)"
LAUNCH="$(dirname "$MCP_OUT")"  # cwd may be the dir itself or a subdir
[[ -f "$LAUNCH/.copilot/mcp-config.json" ]] || LAUNCH="$MCP_OUT"
[[ -f "$LAUNCH/.copilot/mcp-config.json" ]]
check "launch dir gets .copilot/mcp-config.json" $? "cwd=$MCP_OUT"
if [[ -f "$LAUNCH/.copilot/mcp-config.json" ]]; then
  "$NODE" -e "const c=require('$LAUNCH/.copilot/mcp-config.json');const s=c.mcpServers&&c.mcpServers.underwright;process.exit(s&&s.url==='http://127.0.0.1:8741/mcp'&&s.headers.Authorization==='Bearer scoped-tok'&&JSON.stringify(s.tools)==='[\"*\"]'?0:1)"
  check "copilot MCP config carries scoped token + tools:[*]" $?
else
  check "copilot MCP config carries scoped token + tools:[*]" 1 "file missing"
fi
grep -q '^\.copilot/$' "$WS/.git/info/exclude" 2>/dev/null
check ".copilot/ is git-excluded in the launch dir" $? "$(cat "$WS/.git/info/exclude" 2>/dev/null)"

# --- case 5 (pos+neg): install-agents.sh verify ------------------------------
FAKEHOME="$TMP/home-ok"; mkdir -p "$FAKEHOME/.copilot"
printf '{"logged_in":true}\n' > "$FAKEHOME/.copilot/config.json"
HOME="$FAKEHOME" PATH="$STUBPATH" bash "$ROOT/scripts/install-agents.sh" verify --agents copilot --no-open >/dev/null 2>&1
check "verify --agents copilot passes when provisioned" $?
EMPTYHOME="$TMP/home-empty"; mkdir -p "$EMPTYHOME"
# verify treats a missing binary as "not installed; skipping" (rc 0) — its
# observable unprovisioned signal is the message, so assert the text, and
# separately assert no credential file makes the auth check report absence.
OUT="$(HOME="$EMPTYHOME" PATH="$MINPATH" bash "$ROOT/scripts/install-agents.sh" verify --agents copilot --no-open 2>&1)"
echo "$OUT" | grep -qi "not installed"
check "verify --agents copilot reports not-installed when unprovisioned" $? "$OUT"
OUT="$(HOME="$EMPTYHOME" PATH="$STUBPATH" bash "$ROOT/scripts/install-agents.sh" verify --agents copilot --no-open 2>&1)"
echo "$OUT" | grep -q "Copilot config found"
if [[ $? -ne 0 ]]; then check "verify reports no credential file when unprovisioned" 0
else check "verify reports no credential file when unprovisioned" 1 "$OUT"; fi

CFG4="$TMP/cfg-missing-smoke.json"
printf '{"workspaces":{},"harnesses":{"copilot":{"executable":"%s/missing-copilot","args":["--allow-all-tools","-p"]}}}\n' "$TMP" > "$CFG4"
OUT="$(PATH="$MINPATH" "$NODE" "$CLI" node config attest --smoke --harness copilot --config "$CFG4" 2>&1)"
RC=$?
[[ "$RC" -ne 0 && "$OUT" == *FAILED* && "$OUT" == *not-installed* ]]
check "explicit copilot smoke fails when executable is not installed" $? "$OUT (exit $RC)"
OUT="$(PATH="$MINPATH" "$NODE" "$CLI" node config attest --smoke --harness copilot --config "$CFG2" 2>&1)"
RC=$?
[[ "$RC" -ne 0 && "$OUT" == *FAILED* && "$OUT" == *not-installed* ]]
check "explicit copilot smoke fails when harness is not configured" $? "$OUT (exit $RC)"

echo
if (( FAIL > 0 )); then echo "$FAIL case(s) failed"; exit 1; fi
echo "All cases passed"; exit 0
