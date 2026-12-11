# GitHub org presentation (gh-185)

Source of truth for how the `underwright` GitHub org presents itself. Edit here and then sync.

- `profile/README.md` is mirrored to `underwright/.github` → `profile/README.md`, which is the
  **public** org profile shown at https://github.com/underwright. (`.github-private` renders
  only for org members.)
- `../assets/social-preview.svg` is the source for `../assets/social-preview.png` (1280x640).
  Upload the PNG in underwright/underwright → Settings → Social preview.
- Repo metadata (description, topics, homepage) is listed below and applied with `gh repo edit`.
  Every public repo shares the core topics `ai-agents`, `coding-agents` and `mcp`.

| Repo | Homepage | Repo-specific topics |
|---|---|---|
| underwright | https://underwright.github.io/underwright/ (switch to docs.underwright.dev when #186 ships) | agent-orchestration, claude-code, control-plane, mcp-server, multi-agent-systems, sdlc, typescript |
| metewright | https://github.com/underwright/metewright#readme (no docs site yet) | agent-orchestration, capacity-planning, quota-management, llm |
| .github | https://github.com/underwright | github-profile |

## Owner-only steps

Org members with the default role cannot create org repos, and pins and the social preview have
no API. An org owner runs these:

1. **Profile README:** `scripts/publish-org-profile.sh` creates the public `underwright/.github`
   repo if it is missing and publishes `profile/README.md`. Rerun it after editing the source.
2. **Pinned repos:** on https://github.com/underwright choose "Customize pins" and pin, in this
   order: `underwright`, `metewright`. Add new public repos after these as they ship.
3. **Social preview:** upload `docs/assets/social-preview.png` under underwright/underwright →
   Settings → General → Social preview.

## Validation

`scripts/validate-gh-185.sh` checks every acceptance criterion it can reach through the API.
It prints PASS or FAIL per case and exits non-zero on any failure. Pinned repos are read through
GraphQL `organization.pinnedItems`.
