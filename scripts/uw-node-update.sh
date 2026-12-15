#!/usr/bin/env bash
# underwright node self-update (gh-539): ff-only pull, rebuild on change, and
# restart the managed daemon iff the dist it actually execs has changed.
#
# Usage: uw-node-update.sh [REPO] [UNIT] [--user|--system]
#
# The restart decision is made from the *effective* dist — the directory the
# unit's ExecStart runs (global lib/node_modules/underwright/dist for
# underwright-node.service, the checkout's dist for the *wright daemons) — not
# from whether the checkout moved. Two triggers, either restarts:
#   1. the dist stamp (build-info.json + cli.js fingerprint) differs before vs
#      after this run's update step;
#   2. the dist stamp is newer than the running service's start time — catches
#      a dist refreshed out-of-band (npm i -g, another timer) under a daemon
#      that kept its in-memory build.
# A run with no dist delta and a service started after the current dist does
# not restart (heartbeat churn protection).
#
# gh-333: the restart is drain-aware. KillMode=control-group SIGTERMs every
# in-flight launch-agent child, so while `node status` reports live attempts
# (active_attempts > 0) the restart is deferred — until the deferral exceeds
# UW_UPDATE_MAX_DEFER_HOURS (default 6), after which starvation wins and the
# restart is forced. The first-deferral timestamp persists in
# $REPO/.uw-node-update-deferred so a timer that runs more often than the max
# still forces eventually.
#
# Every run that inspects the service logs exactly one decision line to stdout
# (journald under the timer unit) and syslog tag uw-node-update:
#   restart-decision: updated+restarted | updated+restart-failed | deferred | no-change
#
# Env overrides (validators, non-standard hosts):
#   UW_DEPLOY_BRANCH         remote branch to track (default deploy/2026-12-05)
#   UW_BUILD_CMD             rebuild command (default: npm ci --silent && npm run build --silent)
#   UW_DIST                  effective dist dir (default: derived from unit ExecStart)
#   UW_NODE_STATUS_CMD       command printing `node status` JSON
#                            (default: node "$DIST/cli.js" node status)
#   UW_NODE_STATUS_DIR       --dir passed to node status (default: the daemon's
#                            standard state dir, i.e. no --dir flag)
#   UW_UPDATE_MAX_DEFER_HOURS  drain patience in hours (default 6)
#   UW_DEFER_STATE           deferral stamp file (default $REPO/.uw-node-update-deferred)
#   SYSTEMCTL                systemctl binary (default: systemctl)
#   UW_NO_LOGGER=1           skip `logger` (stdout only)
set -u
REPO="${1:-$HOME/code/underwright}"
UNIT="${2:-underwright-node.service}"
SCOPE="${3:---user}"   # --user or --system
BRANCH="${UW_DEPLOY_BRANCH:-deploy/2026-12-05}"
BUILD_CMD="${UW_BUILD_CMD:-npm ci --silent && npm run build --silent}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"

log() {
  echo "$*"
  [ "${UW_NO_LOGGER:-}" = 1 ] || logger -t uw-node-update -- "$UNIT: $*" 2>/dev/null || true
}

# Resolve the dist directory the unit execs: first ExecStart argument that is
# a .js file under a dist/ directory. Falls back to the checkout's dist.
effective_dist() {
  if [ -n "${UW_DIST:-}" ]; then echo "$UW_DIST"; return; fi
  local exec arg
  exec=$("$SYSTEMCTL" $SCOPE show -p ExecStart --value "$UNIT" 2>/dev/null)
  for arg in $exec; do
    arg="${arg#path=}"; arg="${arg%;}"; arg="${arg//\"/}"
    case "$arg" in
      */dist/*.js) echo "${arg%/dist/*}/dist"; return ;;
    esac
  done
  # `underwright` bin shim (global install): resolve symlink to the package.
  for arg in $exec; do
    arg="${arg#path=}"; arg="${arg%;}"; arg="${arg//\"/}"
    case "$arg" in
      */underwright)
        local real; real=$(readlink -f "$arg" 2>/dev/null) || continue
        case "$real" in */dist/*.js) echo "${real%/dist/*}/dist"; return ;; esac ;;
    esac
  done
  echo "$REPO/dist"
}

# Stamp = build-info.json content + cli.js size/mtime. Empty dist → "absent".
dist_stamp() {
  local d="$1" s=""
  [ -f "$d/build-info.json" ] && s="$(cat "$d/build-info.json")"
  [ -f "$d/cli.js" ] && s="$s|$(stat -c '%s:%Y' "$d/cli.js")"
  echo "${s:-absent}"
}

# Newest mtime (epoch seconds) of the stamp files; 0 if none.
dist_mtime() {
  local d="$1" m=0 t f
  for f in "$d/build-info.json" "$d/cli.js"; do
    [ -f "$f" ] || continue
    t=$(stat -c '%Y' "$f"); [ "$t" -gt "$m" ] && m=$t
  done
  echo "$m"
}

# Service start time in epoch seconds; empty if not active/unknown.
service_start() {
  local ts
  ts=$("$SYSTEMCTL" $SCOPE show -p ActiveEnterTimestamp --value "$UNIT" 2>/dev/null)
  [ -n "$ts" ] && [ "$ts" != "n/a" ] || return 0
  date -d "$ts" +%s 2>/dev/null || true
}

cd "$REPO" || { log "repo $REPO missing"; exit 1; }
DIST=$(effective_dist)
BEFORE=$(dist_stamp "$DIST")

UPDATE_RC=0
if ! git fetch -q origin "$BRANCH" 2>/dev/null; then
  log "fetch failed"; UPDATE_RC=1
else
  LOCAL=$(git rev-parse HEAD); REMOTE=$(git rev-parse "origin/$BRANCH")
  if [ "$LOCAL" != "$REMOTE" ]; then
    if ! { git diff --quiet && git diff --cached --quiet; }; then
      log "dirty checkout — skipping pull ($LOCAL)"
    elif ! git merge --ff-only "$REMOTE" -q; then
      log "non-ff divergence — skipping pull"
    else
      log "updated $LOCAL -> $REMOTE"
      if ! sh -c "$BUILD_CMD"; then log "build failed"; UPDATE_RC=1; fi
    fi
  fi
fi

# A failed build may leave a half-written dist; never restart onto it.
if [ "$UPDATE_RC" -ne 0 ] && [ "$(dist_stamp "$DIST")" != "$BEFORE" ]; then
  log "restart-decision: no-change (update failed, dist $DIST modified — not restarting onto a partial build)"
  exit "$UPDATE_RC"
fi

AFTER=$(dist_stamp "$DIST")
START=$(service_start)
MTIME=$(dist_mtime "$DIST")
REASON=""
if [ "$AFTER" != "$BEFORE" ]; then
  REASON="dist stamp changed"
elif [ -n "$START" ] && [ "$AFTER" != absent ] && [ "$MTIME" -gt "$START" ]; then
  REASON="dist newer than running service (dist $MTIME > start $START)"
fi

if [ -z "$REASON" ]; then
  rm -f "${UW_DEFER_STATE:-$REPO/.uw-node-update-deferred}" 2>/dev/null || true
  log "restart-decision: no-change ($DIST)"
  exit "$UPDATE_RC"
fi

# gh-333 drain check: count live attempts via `node status`. -1 means the
# count is unavailable (no credential, older cli) — restart as before.
active_attempts() {
  local cmd="${UW_NODE_STATUS_CMD:-}" out
  if [ -z "$cmd" ]; then
    cmd="node \"$DIST/cli.js\" node status"
    [ -n "${UW_NODE_STATUS_DIR:-}" ] && cmd="$cmd --dir \"$UW_NODE_STATUS_DIR\""
  fi
  out=$(sh -c "$cmd" 2>/dev/null) || { echo -1; return; }
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const n=JSON.parse(s).active_attempts;console.log(Number.isInteger(n)?n:-1)}catch{console.log(-1)}})' <<<"$out" 2>/dev/null || echo -1
}

DEFER_STATE="${UW_DEFER_STATE:-$REPO/.uw-node-update-deferred}"
ACTIVE=$(active_attempts)
if [ "$ACTIVE" -gt 0 ]; then
  NOW=$(date +%s)
  FIRST=$(cat "$DEFER_STATE" 2>/dev/null || true)
  case "$FIRST" in ''|*[!0-9]*) FIRST=$NOW ;; esac
  echo "$FIRST" > "$DEFER_STATE" 2>/dev/null || true
  MAX_DEFER=$(( ${UW_UPDATE_MAX_DEFER_HOURS:-6} * 3600 ))
  if [ $(( NOW - FIRST )) -lt "$MAX_DEFER" ]; then
    log "restart-decision: deferred $UNIT — $REASON but active_attempts=$ACTIVE (deferred since $(date -d "@$FIRST" '+%FT%TZ' 2>/dev/null || echo "$FIRST"), max ${UW_UPDATE_MAX_DEFER_HOURS:-6}h)"
    exit "$UPDATE_RC"
  fi
  REASON="$REASON; forced after ${UW_UPDATE_MAX_DEFER_HOURS:-6}h max deferral (active_attempts=$ACTIVE)"
elif [ "$ACTIVE" -lt 0 ]; then
  REASON="$REASON; active_attempts unknown (node status unavailable)"
fi
rm -f "$DEFER_STATE" 2>/dev/null || true

if "$SYSTEMCTL" $SCOPE restart "$UNIT" 2>/dev/null; then
  log "restart-decision: updated+restarted $UNIT — $REASON ($DIST)"
else
  log "restart-decision: updated+restart-failed $UNIT — $REASON ($DIST)"
  exit 1
fi
exit "$UPDATE_RC"
