#!/usr/bin/env bash
# gh-723 validation: install-agents.sh browserless/device authentication mode.
# Positive cases use temporary stub vendor CLIs and assert the exact argv/env
# the script uses in --device-auth mode. Negative cases prove browser-first
# argv are not used and that API-key-only Command Code fails clearly without
# pretending device auth exists. No vendor network access or real credentials.
set -uo pipefail
unset BROWSER NO_OPEN_BROWSER COMMAND_CODE_API_KEY PERPLEXITY_API_KEY META_API_KEY DATABRICKS_TOKEN DATABRICKS_CLIENT_SECRET DATABRICKS_HOST

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/install-agents.sh"
TMP="$(mktemp -d /tmp/uw-validate-723-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
check() { # name ok detail
  if [[ "$2" == 0 ]]; then PASS=$((PASS+1)); echo "PASS $1"
  else FAIL=$((FAIL+1)); echo "FAIL $1 — $3"; fi
}

[[ -f "$SCRIPT" ]] || { echo "INCONCLUSIVE: $SCRIPT missing"; exit 2; }
HELP_OUT="$TMP/help.out"
bash "$SCRIPT" help >"$HELP_OUT" 2>&1 </dev/null
grep -Fq -- '--device-auth' "$HELP_OUT" && grep -Fq -- '--headless-auth' "$HELP_OUT" && grep -Fq -- '--browser-auth' "$HELP_OUT"
check "help advertises device/headless/browser auth flags" $? "$(cat "$HELP_OUT")"

STUB="$TMP/bin"; HOME_OK="$TMP/home"; mkdir -p "$STUB" "$HOME_OK"
LOG="$TMP/auth.log"; : > "$LOG"
export UW_STUB_LOG="$LOG"

make_stub() {
  local name=$1
  cat > "$STUB/$name" <<'STUB'
#!/usr/bin/env bash
{
  printf '%s' "$(basename "$0")"
  for a in "$@"; do printf ' [%s]' "$a"; done
  printf ' env BROWSER=%s NO_OPEN_BROWSER=%s\n' "${BROWSER-}" "${NO_OPEN_BROWSER-}"
} >> "${UW_STUB_LOG:?}"
exit 0
STUB
  chmod +x "$STUB/$name"
}
for bin in codex claude agy kimi grok agent kilo copilot muse command-code cmd cmdc cline opencode perplexity pplx genie databricks; do
  make_stub "$bin"
done
PATH_UNDER_TEST="$STUB:/usr/bin:/bin"

OUT="$TMP/device.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$LOG" \
  bash "$SCRIPT" auth --device-auth --agents codex,claude,antigravity,kimi,grok,cursor,kilo,copilot,muse,genie >"$OUT" 2>&1 </dev/null
rc=$?
check "device-auth direct vendor flows exit successfully" "$rc" "$(cat "$OUT")"

has_line() { grep -Fq "$1" "$LOG"; }
has_line 'codex [login] [--device-auth] env BROWSER= NO_OPEN_BROWSER='
check "codex uses RFC device auth flag" $? "$(cat "$LOG")"
has_line 'claude [auth] [login] env BROWSER=true NO_OPEN_BROWSER='
check "claude uses browserless paste-code flow with browser opener suppressed" $? "$(cat "$LOG")"
has_line 'agy [login] [--no-browser] env BROWSER= NO_OPEN_BROWSER='
check "antigravity uses documented --no-browser login" $? "$(cat "$LOG")"
grep -Fq 'SSH_CONNECTION' "$OUT"
check "antigravity device flow warns about daemon token-storage selection" $? "$(cat "$OUT")"
has_line 'kimi [login] env BROWSER= NO_OPEN_BROWSER='
check "kimi uses native device-code login subcommand" $? "$(cat "$LOG")"
has_line 'grok [login] [--device-auth] env BROWSER= NO_OPEN_BROWSER='
check "grok uses RFC device auth flag" $? "$(cat "$LOG")"
has_line 'agent [login] env BROWSER= NO_OPEN_BROWSER=1'
check "cursor agent suppresses browser open" $? "$(cat "$LOG")"
has_line 'kilo [account] [login] [--device] env BROWSER= NO_OPEN_BROWSER='
check "kilo uses account device-code login" $? "$(cat "$LOG")"
has_line 'copilot [login] [--device-code] env BROWSER= NO_OPEN_BROWSER='
check "copilot uses forced device-code login" $? "$(cat "$LOG")"
has_line 'muse [login] env BROWSER= NO_OPEN_BROWSER='
check "muse uses Meta code-approval login in device-auth mode" $? "$(cat "$LOG")"
has_line 'databricks [auth] [login] [--use-device-code] env BROWSER= NO_OPEN_BROWSER='
check "genie uses Databricks device-code login" $? "$(cat "$LOG")"

OUT_LIST="$TMP/list.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" bash "$SCRIPT" list >"$OUT_LIST" 2>&1 </dev/null
grep -Eq '^muse[[:space:]]+Muse Code' "$OUT_LIST"
check "list advertises the muse agent id" $? "$(cat "$OUT_LIST")"
grep -Eq '^genie[[:space:]]+Genie Code CLI' "$OUT_LIST"
check "list advertises the genie agent id" $? "$(cat "$OUT_LIST")"

ALIAS_LOG="$TMP/alias.log"; : > "$ALIAS_LOG"
OUT_ALIAS="$TMP/alias.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$ALIAS_LOG" \
  bash "$SCRIPT" auth --headless-auth --agents codex >"$OUT_ALIAS" 2>&1 </dev/null
rc=$?
grep -Fq 'codex [login] [--device-auth] env' "$ALIAS_LOG"
alias_shape=$?
if [[ $rc -eq 0 && $alias_shape -eq 0 ]]; then
  check "--headless-auth alias selects the device-auth path" 0
else
  check "--headless-auth alias selects the device-auth path" 1 "rc=$rc shape=$alias_shape output=$(cat "$OUT_ALIAS") log=$(cat "$ALIAS_LOG")"
fi

if grep -Eq '^codex \[login\] env ' "$LOG"; then
  check "codex browser-first bare login is not used" 1 "$(cat "$LOG")"
else
  check "codex browser-first bare login is not used" 0
fi
if grep -Eq '^grok \[login\] env ' "$LOG"; then
  check "grok browser-first bare login is not used" 1 "$(cat "$LOG")"
else
  check "grok browser-first bare login is not used" 0
fi
if grep -Eq '^copilot \[login\] env ' "$LOG"; then
  check "copilot browser-default bare login is not used" 1 "$(cat "$LOG")"
else
  check "copilot browser-default bare login is not used" 0
fi

# Command Code has no vendor device-code flow. Without its API-key env var the
# script must fail clearly rather than launching a browser flow or pretending.
CMDLOG="$TMP/command-code.log"; : > "$CMDLOG"
OUT_CMD="$TMP/command-code.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$CMDLOG" env -u COMMAND_CODE_API_KEY \
  bash "$SCRIPT" auth --device-auth --agents command-code >"$OUT_CMD" 2>&1 </dev/null
rc=$?
if [[ $rc -ne 0 ]]; then check "command-code without COMMAND_CODE_API_KEY fails clearly" 0; else check "command-code without COMMAND_CODE_API_KEY fails clearly" 1 "unexpected exit 0: $(cat "$OUT_CMD")"; fi
grep -Fq 'COMMAND_CODE_API_KEY' "$OUT_CMD"
check "command-code failure names the API-key environment variable" $? "$(cat "$OUT_CMD")"
if [[ -s $CMDLOG ]]; then
  check "command-code browser login is not launched in device-auth mode" 1 "$(cat "$CMDLOG")"
else
  check "command-code browser login is not launched in device-auth mode" 0
fi

# With the documented env var present, the script may accept that auth surface,
# but it must never echo the secret value.
OUT_CMD_ENV="$TMP/command-code-env.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$CMDLOG" COMMAND_CODE_API_KEY='validator-secret-should-not-print' \
  bash "$SCRIPT" auth --device-auth --agents command-code >"$OUT_CMD_ENV" 2>&1 </dev/null
rc=$?
check "command-code accepts documented env-var auth without launching login" "$rc" "$(cat "$OUT_CMD_ENV")"
if [[ -s $CMDLOG ]]; then
  check "command-code env-var path does not launch login" 1 "$(cat "$CMDLOG")"
else
  check "command-code env-var path does not launch login" 0
fi
if grep -Fq 'validator-secret-should-not-print' "$OUT_CMD_ENV"; then
  check "command-code API key value is never printed" 1 "$(cat "$OUT_CMD_ENV")"
else
  check "command-code API key value is never printed" 0
fi

# Muse with META_API_KEY set must accept that env auth surface (it takes
# priority over account login) without launching `muse login` or echoing it.
MUSELOG="$TMP/muse.log"; : > "$MUSELOG"
OUT_MUSE_ENV="$TMP/muse-env.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$MUSELOG" META_API_KEY='validator-secret-should-not-print' \
  bash "$SCRIPT" auth --device-auth --agents muse >"$OUT_MUSE_ENV" 2>&1 </dev/null
rc=$?
check "muse accepts documented META_API_KEY env auth without launching login" "$rc" "$(cat "$OUT_MUSE_ENV")"
if [[ -s $MUSELOG ]]; then
  check "muse env-var path does not launch login" 1 "$(cat "$MUSELOG")"
else
  check "muse env-var path does not launch login" 0
fi
if grep -Fq 'validator-secret-should-not-print' "$OUT_MUSE_ENV"; then
  check "muse META_API_KEY value is never printed" 1 "$(cat "$OUT_MUSE_ENV")"
else
  check "muse META_API_KEY value is never printed" 0
fi

# Genie device-auth calls the Databricks CLI. A token sitting in the environment
# must never be printed, and it must not be passed as an argument.
GENIELOG="$TMP/genie.log"; : > "$GENIELOG"
OUT_GENIE="$TMP/genie-secret.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$GENIELOG" \
  DATABRICKS_TOKEN='validator-secret-should-not-print' DATABRICKS_CLIENT_SECRET='validator-secret-should-not-print' \
  bash "$SCRIPT" auth --device-auth --agents genie >"$OUT_GENIE" 2>&1 </dev/null
rc=$?
check "genie device-auth still runs when a Databricks secret is set" "$rc" "$(cat "$OUT_GENIE")"
grep -Fq 'databricks [auth] [login] [--use-device-code] env' "$GENIELOG"
check "genie device-auth argv is databricks auth login --use-device-code" $? "$(cat "$GENIELOG")"
if grep -Fq 'validator-secret-should-not-print' "$OUT_GENIE" "$GENIELOG"; then
  check "genie Databricks secret value is never printed" 1 "out=$(cat "$OUT_GENIE") log=$(cat "$GENIELOG")"
else
  check "genie Databricks secret value is never printed" 0
fi

# The mode is explicit: without --device-auth legacy invocations remain legacy.
LOG2="$TMP/default.log"; : > "$LOG2"
OUT_DEFAULT="$TMP/default.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$LOG2" \
  bash "$SCRIPT" auth --agents codex,grok,copilot >"$OUT_DEFAULT" 2>&1 </dev/null
rc=$?
check "default auth mode remains operational without device flags" "$rc" "$(cat "$OUT_DEFAULT")"
grep -Fq 'codex [login] env' "$LOG2" && grep -Fq 'grok [login] env' "$LOG2" && grep -Fq 'copilot [login] env' "$LOG2"
check "default auth mode preserves legacy bare login argv" $? "$(cat "$LOG2")"

LOG3="$TMP/browser-auth.log"; : > "$LOG3"
OUT_BROWSER="$TMP/browser-auth.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$LOG3" \
  bash "$SCRIPT" auth --browser-auth --agents codex >"$OUT_BROWSER" 2>&1 </dev/null
rc=$?
grep -Fq 'codex [login] env' "$LOG3"
browser_shape=$?
if [[ $rc -eq 0 && $browser_shape -eq 0 ]]; then
  check "--browser-auth explicitly preserves legacy browser-first argv" 0
else
  check "--browser-auth explicitly preserves legacy browser-first argv" 1 "rc=$rc shape=$browser_shape output=$(cat "$OUT_BROWSER") log=$(cat "$LOG3")"
fi

for manual_agent in opencode cline perplexity perplexity-agent; do
  MANUAL_LOG="$TMP/manual-$manual_agent.log"; : > "$MANUAL_LOG"
  OUT_MANUAL="$TMP/manual-$manual_agent.out"
  HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$MANUAL_LOG" env -u PERPLEXITY_API_KEY \
    bash "$SCRIPT" auth --device-auth --agents "$manual_agent" >"$OUT_MANUAL" 2>&1 </dev/null
  rc=$?
  if [[ $rc -ne 0 && ! -s $MANUAL_LOG ]]; then
    check "$manual_agent manual/provider-dependent path fails closed without a TTY" 0
  else
    check "$manual_agent manual/provider-dependent path fails closed without a TTY" 1 "rc=$rc output=$(cat "$OUT_MANUAL") log=$(cat "$MANUAL_LOG")"
  fi
done

OUT_UNKNOWN="$TMP/unknown.out"
HOME="$HOME_OK" PATH="$PATH_UNDER_TEST" UW_STUB_LOG="$LOG" \
  bash "$SCRIPT" auth --device-auth --agents not-a-real-agent >"$OUT_UNKNOWN" 2>&1 </dev/null
rc=$?
if [[ $rc -ne 0 ]] && grep -Eiq 'unknown agent|unsupported|not-a-real-agent' "$OUT_UNKNOWN"; then
  check "unknown agent selection fails clearly" 0
else
  check "unknown agent selection fails clearly" 1 "rc=$rc output=$(cat "$OUT_UNKNOWN")"
fi

echo
if (( FAIL > 0 )); then echo "$FAIL case(s) failed"; exit 1; fi
echo "All cases passed"; exit 0
