# Deploy promotion (main → `deploy/*`)

The leader does not run `main`. It runs a `deploy/*` branch (today
`deploy/2026-12-05`, checked out at `~/code/underwright-deploy` and
`npm link`ed as the global `underwright`). That branch diverges from `main`
on purpose, so a promotion is a set of cherry-picks rather than a merge.
This page explains the divergence and gives the checklist. The mechanical
steps are scripted in `scripts/promote-deploy.sh` (gh-618).

## Why the branches diverge

Measured 2026-12-13: `git rev-list --left-right --count origin/main...origin/deploy/2026-12-05`
→ `12 67`. Most of the 67 deploy-only commits are merge commits from main and
the gh-266 HA work. Five areas only exist on one side:

| Area | On deploy | On main | What a promotion has to do |
|---|---|---|---|
| **Postgres client** (`src/pstore.ts`) | `pgClient(url, opts)` wraps every pool and attaches the Lakebase OAuth password provider (`UW_PG_TOKEN_CMD`) unless the URL already has a password | `PgStore.connect` calls `postgres(url, {...})` and spreads `pgPasswordProvider()` inline | See [pgClient vs postgres(url)](#pgclient-vs-postgresurl) |
| **HA layer** (gh-266: `src/ha*.ts`, `src/proxy.ts`, `src/service.ts`, `test/ha*`, `test/proxy*`) | leader election, leader-aware proxy, standby units | absent | Keep the deploy side. Main commits that touch `service.ts`/`node-run.ts` are usually re-ported by hand as `gh-N (deploy port) …` |
| **Metewright** (gh-574: `src/metewright*.ts`, `src/capacity.ts`, metewright and seat tests) | in-tree adapter | moved behind the capacity-provider registry (pro/OSS split, ADR 0015) | **Deliberately not promoted.** Leave d6bfbc0 (#575) on main only. Put it in `.deploy-skip` or pass `--skip d6bfbc0` |
| **Scoped credential guards / advertised routing** (gh-365, gh-380) | merged from their feature branches | partly landed | Keep the deploy side if they conflict |
| **Scratch scripts** (`uw-*.mjs` in the repo root) | ~25 one-off diagnostics | absent | Inert, and the script ignores them. Delete them on deploy whenever you like; never promote them |

Converging the two branches (option (a) on gh-618) means landing gh-266 HA
and settling the gh-574 split on main first. That is tracked separately. Until
it lands, follow this runbook.

## pgClient vs postgres(url)

This is the conflict you will hit most often, because every main change to
pool options (gh-611 pool size, gh-620 token mint) touches the same lines.

- **Deploy:** `export function pgClient(url, opts)` in `src/pstore.ts`. Every
  pool goes through it: the store pool (`PgStore.connect`), plus the HA
  election pool and the `ha init` admin pool in `src/ha.ts`. When the URL has no password, it attaches `password: pgPasswordProvider()`.
  `pgPasswordProvider()` runs `UW_PG_TOKEN_CMD` and caches the Lakebase token,
  which lasts about 45 minutes. When the URL does carry a password (an HA
  member role `uw_cp_<instance>`), it attaches nothing. postgres.js prefers
  the `password` option over URL userinfo, so attaching the bridge there would
  silently replace the member role with the admin token.
- **Main:** a single `postgres(url, { max, onnotice, ...(pw ? { password: pw } : {}) })`
  in `PgStore.connect`. There is no factory, because main has no other pools.

**How to resolve a conflict:** keep `pgClient(` as the call, and take main's
*options* (`max`, `onnotice`, new keys). Drop main's inline
`const pw = pgPasswordProvider()` and `...(pw ? { password: pw } : {})`,
because `pgClient` already does that. Changes to `pgPasswordProvider()`
itself (such as gh-620's async mint) apply to both sides unchanged.

`scripts/promote-deploy.sh` enforces this. If a promotion adds a raw
`postgres(` call to `src/pstore.ts` or `src/ha.ts`, or removes `pgClient`, the script exits 3
and moves no ref. A raw pool on the leader fails roughly 45 minutes after
start, when the token expires.

## Promotion checklist

Run these on the leader host, in the deploy checkout.

1. **Fetch and dry-run.** This step only reads the repo.
   ```bash
   cd ~/code/underwright-deploy
   scripts/promote-deploy.sh            # or: bash /path/to/main-checkout/scripts/promote-deploy.sh --repo .
   ```
   The script decides which main commits deploy lacks. A commit counts as
   already on deploy if any of these hold:
   - it is patch-identical to a deploy commit;
   - a deploy commit has its `(cherry picked from commit <sha>)` trailer;
   - a deploy commit subject has the same `(#PR)`;
   - a deploy commit subject is `gh-N (deploy port)`;
   - it is listed in `.deploy-skip` or passed with `--skip`.

   It then cherry-picks the remaining commits with `-x` into a throwaway
   detached worktree. It refuses conflict-marker residue and raw pools, and
   runs `npm run build` and `npm test` there.
2. **Read the result.**
   - `DRY-RUN OK`: go to step 3.
   - `nothing to promote`: you are done.
   - Exit 2 (`CONFLICT`): the script names the conflicted files and tags known
     hotspots (pgClient, gh-574, gh-266). No ref has moved. Resolve it in one of
     these ways:
     - The commit should not go to deploy: add its sha to `.deploy-skip` on the
       deploy branch (one sha per line, `#` comments), commit, and rerun.
     - It should go: port it by hand on deploy, following
       [pgClient vs postgres(url)](#pgclient-vs-postgresurl) for `pstore.ts`.
       Commit the port as `gh-N (deploy port): …` or keep the `(#PR)` suffix,
       so later runs see it as ported. Before you commit, run
       `git diff --cached | grep -nE '^\+(<<<<<<<|>>>>>>>)'`. It must print
       nothing; this is the gh-611 broken-commit trap. Then rerun the dry-run.
   - Exit 3 (`GUARD FAIL`): fix the promoted change so new pools go through
     `pgClient`, or strip the residue, then rerun.
   - Exit 4: build or tests fail on the promoted tree. Fix this on main first.
3. **Apply.** The checkout must be clean and on the deploy branch.
   ```bash
   scripts/promote-deploy.sh --apply
   ```
   This fast-forwards the local deploy branch to the verified commit. It does
   not build, restart, or push.
4. **Build:** `npm run build` in `~/code/underwright-deploy`. The global
   `underwright` is `npm link`ed to this checkout.
5. **Restart the leader:** `sudo systemctl restart underwright.service`, or the
   user unit for your host. Then check the service with `underwright board`.
6. **Validate:** run `node scripts/validate-*.mjs` (or `scripts/validate/<n>.mjs`)
   for each promoted issue. Each prints PASS/FAIL and exits non-zero on failure.
7. **Push:** `git push origin deploy/<date>`, so the remote branch matches what
   is running.

Options: `--commits "sha…"` promotes exactly those commits, `--no-fetch`
skips the fetch, `--skip-build`/`--skip-test` make a quick conflict check, and
`--keep` keeps the worktree for inspection. Run `--help` for the full list.

## Validating the script itself

```bash
node scripts/validate/618.mjs                                  # fixture repos, no network
node scripts/validate/618.mjs --live ~/code/underwright-deploy # + read-only dry-run on the real checkout
```

The fixture cases cover:
- a clean pick (dry-run and apply, with the `-x` trailer);
- `(#PR)` port detection and `.deploy-skip`;
- a conflict on `pstore.ts` (exit 2, no ref moved, no residue);
- the raw-`postgres(` guard and the marker-residue guard (exit 3);
- `--apply` refusing a dirty checkout.
