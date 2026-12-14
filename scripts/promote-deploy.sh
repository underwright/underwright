#!/usr/bin/env bash
# gh-618: promote main -> the deploy branch without hand surgery.
#
# The leader runs from a deploy/* branch that deliberately diverges from main
# (gh-266 HA layer, in-tree Metewright, pgClient() Lakebase bridge — see
# docs/deploy-promotion.md). This script does the mechanical part of a
# promotion: pick the main commits the deploy branch lacks, cherry-pick them
# non-interactively in a throwaway worktree, refuse conflict-marker residue
# and raw postgres() pools, build, test, and (with --apply) fast-forward the
# deploy checkout to the verified result. It never restarts the leader and
# never pushes — those stay operator steps in the runbook.
#
# Usage: scripts/promote-deploy.sh [options]
#   --dry-run            (default) verify only; no ref outside the temp worktree moves
#   --apply              fast-forward the local deploy branch (in --repo) to the result
#   --repo DIR           deploy checkout (default: current git toplevel)
#   --deploy BRANCH      deploy branch (default: the branch checked out in --repo
#                        when it is deploy/*, else the newest origin/deploy/*)
#   --main REF           source ref (default: <remote>/main)
#   --remote NAME        remote (default: origin)
#   --commits "SHA..."   promote exactly these commits (oldest first) instead of
#                        auto-detecting
#   --skip "SHA..."      also treat these main commits as deliberately not promoted
#                        (ad-hoc; the durable list is .deploy-skip on the deploy branch)
#   --no-fetch           skip `git fetch`
#   --skip-build         skip `npm run build` in the temp worktree
#   --skip-test          skip `npm test` in the temp worktree (when it fails, the
#                        suite also runs on the untouched deploy tree; only
#                        failures new to the promoted tree block)
#   --keep               keep the temp worktree (prints its path)
#
# Exit codes: 0 ok (or nothing to promote), 1 usage/env error,
#   2 cherry-pick conflict, 3 guard failure (residue / raw pool), 4 build/test failure.
set -euo pipefail

mode=dry-run skip_extra="" repo="" deploy="" main="" remote=origin commits="" fetch=1 build=1 test=1 keep=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) mode=dry-run ;;
    --apply) mode=apply ;;
    --repo) repo="$2"; shift ;;
    --deploy) deploy="$2"; shift ;;
    --main) main="$2"; shift ;;
    --remote) remote="$2"; shift ;;
    --commits) commits="$2"; shift ;;
    --skip) skip_extra="$2"; shift ;;
    --no-fetch) fetch=0 ;;
    --skip-build) build=0 ;;
    --skip-test) test=0 ;;
    --keep) keep=1 ;;
    -h|--help) sed -n '2,33p' "$0"; exit 0 ;;
    *) echo "promote-deploy: unknown option $1" >&2; exit 1 ;;
  esac
  shift
done

log() { echo "[promote-deploy] $*"; }
die() { echo "[promote-deploy] ERROR: $*" >&2; exit "${2:-1}"; }

repo="${repo:-$(git rev-parse --show-toplevel 2>/dev/null)}" || die "not in a git repo; pass --repo"
[ -d "$repo" ] || die "--repo $repo does not exist"
repo="$(cd "$repo" && pwd)"
g() { git -C "$repo" "$@"; }

[ "$fetch" = 1 ] && { log "fetching $remote"; g fetch --quiet "$remote"; }
main="${main:-$remote/main}"
g rev-parse --verify --quiet "$main^{commit}" >/dev/null || die "main ref $main not found"

if [ -z "$deploy" ]; then
  cur="$(g symbolic-ref --quiet --short HEAD || true)"
  case "$cur" in
    deploy/*) deploy="$cur" ;;
    *) deploy="$(g for-each-ref --sort=-committerdate --format='%(refname:lstrip=3)' "refs/remotes/$remote/deploy/" | head -1)" ;;
  esac
fi
[ -n "$deploy" ] || die "no deploy branch found; pass --deploy"
# Prefer the local branch (what the leader runs); fall back to the remote one.
if g rev-parse --verify --quiet "refs/heads/$deploy" >/dev/null; then deploy_ref="refs/heads/$deploy"
elif g rev-parse --verify --quiet "refs/remotes/$remote/$deploy" >/dev/null; then deploy_ref="refs/remotes/$remote/$deploy"
else die "deploy branch $deploy not found locally or on $remote"; fi
deploy_sha="$(g rev-parse "$deploy_ref")"
log "mode=$mode deploy=$deploy ($deploy_ref @ ${deploy_sha:0:9}) main=$main @ $(g rev-parse --short "$main")"

if g merge-base --is-ancestor "$main" "$deploy_sha"; then
  log "deploy already contains $main — nothing to promote (converged)"
  exit 0
fi

# ---- candidate selection ---------------------------------------------------
# A main commit is already on deploy when any of:
#   - git cherry finds a patch-identical commit (=),
#   - a deploy commit carries `(cherry picked from commit <sha>)` (this script uses -x),
#   - a deploy-only commit subject carries the same PR number `(#N)`,
#   - a deploy-only commit subject is `gh-N (deploy port) ...` for the same gh-N,
#   - the sha (prefix) is listed in .deploy-skip on the deploy branch
#     (deliberate non-promotions, e.g. gh-574 — one sha per line, # comments).
deploy_only_subjects="$(g log --format=%s "$main..$deploy_sha")"
deploy_only_bodies="$(g log --format=%B "$main..$deploy_sha")"
skiplist="$(g show "$deploy_sha:.deploy-skip" 2>/dev/null | sed 's/#.*//' | awk 'NF{print $1}' || true) $skip_extra"

is_ported() {
  local sha="$1" subj pr gh
  subj="$(g log -1 --format=%s "$sha")"
  grep -q "cherry picked from commit $sha" <<<"$deploy_only_bodies" && { echo "trailer"; return 0; }
  pr="$(grep -oE '\(#[0-9]+\)$' <<<"$subj" || true)"
  [ -n "$pr" ] && grep -qF "$pr" <<<"$deploy_only_subjects" && { echo "pr ${pr}"; return 0; }
  gh="$(grep -oE '^gh-[0-9]+' <<<"$subj" || true)"
  [ -n "$gh" ] && grep -qE "^$gh \(deploy port\)" <<<"$deploy_only_subjects" && { echo "deploy-port $gh"; return 0; }
  local s; for s in $skiplist; do case "$sha" in "$s"*) echo "skip list"; return 0 ;; esac; done
  return 1
}

picks=()
if [ -n "$commits" ]; then
  for c in $commits; do picks+=("$(g rev-parse --verify "$c^{commit}")"); done
else
  while read -r mark sha; do
    [ "$mark" = "+" ] || continue
    [ "$(g rev-list --parents -n1 "$sha" | wc -w)" -gt 2 ] && { log "skip $(g log -1 --format='%h %s' "$sha") — merge commit"; continue; }
    if why="$(is_ported "$sha")"; then log "skip $(g log -1 --format='%h %s' "$sha") — already ported ($why)"; continue; fi
    picks+=("$sha")
  done < <(g cherry "$deploy_sha" "$main")
fi

if [ "${#picks[@]}" -eq 0 ]; then
  log "nothing to promote: every main commit is on $deploy (ported or skipped)"
  exit 0
fi
log "${#picks[@]} commit(s) to promote:"
for c in "${picks[@]}"; do log "  $(g log -1 --format='%h %s' "$c")"; done

# ---- cherry-pick in a throwaway worktree -----------------------------------
tmp="$(mktemp -d "${TMPDIR:-/tmp}/promote-deploy.XXXXXX")"
wt="$tmp/wt" base="$tmp/base"
cleanup() {
  if [ "$keep" = 1 ]; then log "kept worktree $wt"; return; fi
  git -C "$wt" cherry-pick --abort >/dev/null 2>&1 || true
  g worktree remove --force "$wt" >/dev/null 2>&1 || true
  g worktree remove --force "$base" >/dev/null 2>&1 || true
  g worktree prune >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
g worktree add --quiet --detach "$wt" "$deploy_sha"
w() { git -C "$wt" -c core.editor=true -c user.name="${GIT_AUTHOR_NAME:-$(g config user.name || echo promote-deploy)}" -c user.email="${GIT_AUTHOR_EMAIL:-$(g config user.email || echo promote-deploy@localhost)}" "$@"; }

hotspot() {
  case "$1" in
    src/pstore.ts) echo "pgClient() vs postgres(url): deploy routes every pool through pgClient() (UW_PG_TOKEN_CMD bridge); keep pgClient, take main's options" ;;
    src/metewright*|src/capacity.ts|test/metewright*|test/seat-*|test/capacity-provider*) echo "gh-574: deploy keeps Metewright in-tree; main extracted it behind the provider registry" ;;
    src/ha*|src/proxy.ts|src/service.ts|test/ha*|test/proxy*) echo "gh-266: HA leader/proxy layer exists only on deploy" ;;
    *) echo "" ;;
  esac
}

for c in "${picks[@]}"; do
  if ! w cherry-pick -x --allow-empty "$c" >"$tmp/pick.log" 2>&1; then
    echo "[promote-deploy] CONFLICT cherry-picking $(g log -1 --format='%h %s' "$c")" >&2
    w diff --name-only --diff-filter=U | while read -r f; do
      h="$(hotspot "$f")"; echo "[promote-deploy]   conflict: $f${h:+ — $h}" >&2
    done
    sed 's/^/[promote-deploy]   git: /' "$tmp/pick.log" | tail -5 >&2
    echo "[promote-deploy] no ref was moved. Resolve by hand per docs/deploy-promotion.md (checklist step 2), or add the sha to .deploy-skip." >&2
    exit 2
  fi
  log "picked $(w log -1 --format='%h %s')"
done

# ---- guards ----------------------------------------------------------------
# 1. Conflict-marker residue: a staged-but-unresolved pick shipped a broken
#    commit once (gh-611). Refuse any added line that starts with a marker.
if w diff "$deploy_sha" HEAD | grep -nE '^\+(<<<<<<<|>>>>>>>)( |$)|^\+=======$' >"$tmp/markers"; then
  echo "[promote-deploy] GUARD FAIL: conflict-marker residue in promoted commits:" >&2
  sed 's/^/[promote-deploy]   /' "$tmp/markers" | head -10 >&2
  exit 3
fi
# 2. Raw pools: where deploy defines pgClient(), a new bare postgres(...) call
#    in a pool-owning file bypasses the Lakebase token bridge and dies at
#    token expiry (~45 min after start).
count_raw() { git -C "$wt" show "$1:$2" 2>/dev/null | grep -cE '(^|[^A-Za-z_.])postgres\(' || true; }
if git -C "$wt" show "$deploy_sha:src/pstore.ts" 2>/dev/null | grep -q 'export function pgClient'; then
  for f in src/pstore.ts src/ha.ts; do
    before="$(count_raw "$deploy_sha" "$f")"; after="$(count_raw HEAD "$f")"
    if [ "${after:-0}" -gt "${before:-0}" ]; then
      echo "[promote-deploy] GUARD FAIL: $f raw postgres( calls went ${before:-0} -> $after; route new pools through pgClient() (docs/deploy-promotion.md §pgClient)" >&2
      exit 3
    fi
  done
  if ! git -C "$wt" show HEAD:src/pstore.ts | grep -q 'export function pgClient'; then
    echo "[promote-deploy] GUARD FAIL: promotion removed pgClient() from src/pstore.ts" >&2
    exit 3
  fi
fi
log "guards ok (no marker residue, no raw postgres() pools)"

# ---- build + test ----------------------------------------------------------
if [ "$build" = 1 ] || [ "$test" = 1 ]; then
  [ -d "$repo/node_modules" ] || die "$repo/node_modules missing; npm ci in the deploy checkout first"
  ln -s "$repo/node_modules" "$wt/node_modules"
fi
if [ "$build" = 1 ]; then
  log "npm run build"
  (cd "$wt" && npm run build >"$tmp/build.log" 2>&1) || { tail -30 "$tmp/build.log" >&2; die "build failed on promoted tree" 4; }
fi
if [ "$test" = 1 ]; then
  # The deploy branch can carry known-red tests of its own, so gate on
  # *new* failures: run the suite on the untouched deploy tree too and diff
  # the FAIL lines. Anything red only on the promoted tree blocks.
  fails() { grep -E '^ *FAIL ' "$1" | sed -E 's/^ *FAIL +//; s/ +[0-9]+ms$//' | sort -u || true; }
  log "npm test (promoted tree)"
  (cd "$wt" && npm test >"$tmp/test.log" 2>&1) && promoted_rc=0 || promoted_rc=$?
  grep -E '^ *(Test Files|Tests) ' "$tmp/test.log" | sed 's/^ */[promote-deploy]   promoted: /' || true
  if [ "$promoted_rc" != 0 ]; then
    log "promoted tree has failures; running baseline suite on untouched $deploy"
    g worktree add --quiet --detach "$base" "$deploy_sha"
    ln -s "$repo/node_modules" "$base/node_modules"
    if [ "$build" = 1 ]; then (cd "$base" && npm run build >"$tmp/base-build.log" 2>&1) || log "baseline build failed (see --keep)"; fi
    (cd "$base" && npm test >"$tmp/base-test.log" 2>&1) || true
    grep -E '^ *(Test Files|Tests) ' "$tmp/base-test.log" 2>/dev/null | sed 's/^ */[promote-deploy]   baseline: /' || true
    fails "$tmp/test.log" >"$tmp/fail.promoted"; fails "$tmp/base-test.log" >"$tmp/fail.base" 2>/dev/null || : >"$tmp/fail.base"
    comm -23 "$tmp/fail.promoted" "$tmp/fail.base" >"$tmp/fail.new"
    if [ -s "$tmp/fail.new" ] || ! [ -s "$tmp/fail.promoted" ]; then
      echo "[promote-deploy] tests regressed vs baseline $deploy:" >&2
      if [ -s "$tmp/fail.new" ]; then sed 's/^/[promote-deploy]   new FAIL: /' "$tmp/fail.new" >&2
      else tail -30 "$tmp/test.log" >&2; fi
      die "tests failed on promoted tree" 4
    fi
    log "no new test failures ($(wc -l <"$tmp/fail.base") pre-existing on $deploy):"
    sed 's/^/[promote-deploy]   pre-existing FAIL: /' "$tmp/fail.promoted"
  fi
fi

result="$(w rev-parse HEAD)"
log "promoted tree verified: ${deploy_sha:0:9} -> ${result:0:9} (${#picks[@]} pick(s))"

if [ "$mode" = dry-run ]; then
  log "DRY-RUN OK — rerun with --apply to fast-forward $deploy"
  exit 0
fi

# ---- apply -----------------------------------------------------------------
[ "$(g symbolic-ref --quiet --short HEAD || true)" = "$deploy" ] || die "--apply needs $repo checked out on $deploy"
[ -z "$(g status --porcelain --untracked-files=no)" ] || die "--apply needs a clean tracked tree in $repo"
[ "$(g rev-parse HEAD)" = "$deploy_sha" ] || die "$deploy moved during the run; rerun"
g merge --ff-only --quiet "$result"
log "APPLIED: $deploy fast-forwarded to ${result:0:9}"
log "next (operator): npm run build in $repo; restart the leader; node scripts/validate-*.mjs; git push $remote $deploy"
