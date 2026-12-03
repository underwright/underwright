# GitHub status mirror (gh-407)

Decision: **implement the board→GitHub mirror** rather than delete the watch integration. The old watch section was dead only because it called CLI subcommands that did not exist; the visibility automation itself is useful. The mirror logic is now in version control instead of an untracked `~/.local/bin` script section.

## Commands

```bash
underwright github status --repo owner/name
underwright github digest --repo owner/name --due
```

Both commands print exactly one JSON object on stdout and use the authenticated `gh` CLI for GitHub writes.

### `github status`

Tails the durable task outbox and posts one comment to the linked GitHub issue for newly observed task lifecycle events (`claimed`, `in_review`, `completed`, `blocked`, `unblocked`). The cursor is stored in the board database as subscriber `github-status:<repo>`, so a failed comment is retried on the next watch tick instead of being skipped.

The first run initializes at the current outbox head. This deliberately avoids backfilling years of historical comments when the mirror is enabled.

### `github digest --due`

Posts the board digest at most once per `github_status.digest_hours` to the configured digest issue. Cadence receipts use the store's schedule-firing table, so concurrent watch ticks do not all post. Failures are recorded and may retry on a later tick.

If `digest_issue` is not configured, the command finds or creates an open issue titled **Underwright board digest** containing the `underwright-board-digest` marker.

## Policy

```json
{
  "github_status": {
    "enabled": true,
    "status_comments": true,
    "digest_hours": 24,
    "digest_issue": 123
  }
}
```

Defaults: enabled, status comments enabled, digest every 24 hours, auto-created digest issue.

## Repo-owned watch section

` scripts/uw-watch-github-mirror.mjs ` is the version-controlled form of the watch timer's GitHub mirror section:

```bash
node scripts/uw-watch-github-mirror.mjs --repo owner/name
```

It runs both commands, verifies that each emits parseable JSON, prints one JSON result, and exits non-zero if either command fails or emits non-JSON stdout. Cron/systemd should invoke this script (or an installed package equivalent) rather than carrying the logic in an untracked home-directory script.

## Validation

After `npm run build`:

```bash
node scripts/validate-gh-407.mjs
```

The script uses a temporary board and fake `gh` executable. Positive coverage proves status+digest comments are emitted as parseable JSON through the repo-owned watch script. Negative coverage proves the old unknown-subcommand silent-success path now exits non-zero and induced `gh` failures are surfaced.
