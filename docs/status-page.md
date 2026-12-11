# Status page (status.underwright.dev)

Tracking issue: [#188](https://github.com/underwright/underwright/issues/188).

Underwright has no hosted control plane or SaaS tier yet. This page records
the decision and the ready-to-use config so the status page can go live the
same day a hosted tier does.

## Decision: Upptime on GitHub Actions

| Option | Cost | Where it lives | Notes |
|---|---|---|---|
| **Upptime** (chosen) | Free (Actions + Pages on a public repo) | A repo in this org | Config is a YAML file; history and incidents are git commits and issues |
| statuspage.io free tier | Free, capped | Atlassian SaaS | Another account and vendor to manage |

Upptime is cheaper, needs no extra vendor account, and keeps incident
history in this org's repos.

## What is monitored

The config is [`docs/status-page/.upptimerc.yml`](status-page/.upptimerc.yml).

- **Control plane** — `GET <hosted URL>/health`, expected `200` with
  `{"ok":true,...}`. `/health` is unauthenticated on purpose
  ([SECURITY.md](../SECURITY.md)), so the probe needs no secret.
- **Docs** — `https://underwright.dev`.

Do **not** probe `/mcp`, `/events`, or the dashboard, and never put
`UNDERWRIGHT_TOKEN` or an `Authorization` header in the config. Upptime
config and response history are public.

## Go-live runbook

Run these steps when a hosted control plane exists.

1. Create `underwright/status` from the
   [upptime/upptime](https://github.com/upptime/upptime) template (public).
2. Copy `docs/status-page/.upptimerc.yml` to the root of that repo.
3. Add the repo secret `GH_PAT` (a fine-grained PAT with contents, issues,
   and workflows write on `underwright/status`) as Upptime documents.
4. Add the repo secret `UNDERWRIGHT_STATUS_URL` with the hosted base URL
   (for example `https://cp.underwright.dev`). Upptime substitutes `$VAR`
   placeholders from secrets.
5. DNS: create `CNAME status.underwright.dev -> underwright.github.io`.
   Enable Pages on the `gh-pages` branch with the custom domain and HTTPS.
6. Run the **Setup CI** workflow once, then let the scheduled workflows run.

## Validation

```sh
# Config lint only (hermetic, no network):
node scripts/validate/188.mjs

# Plus live probes against the hosted control plane and the status site:
UW_STATUS_TARGET=https://cp.underwright.dev \
UW_STATUS_SITE=https://status.underwright.dev \
  node scripts/validate/188.mjs
```

The validator prints `PASS`/`FAIL` per case and exits non-zero on any
failure.

- **Positive:** the config monitors `/health` with an expected `200` and
  sets the `status.underwright.dev` cname. Live: `/health` returns `200`
  with `ok:true` and the status site answers `200`.
- **Negative:** the config contains no `Authorization` header, bearer token,
  or `uw_` credential, and does not probe `/mcp`. Live: unauthenticated
  `POST /mcp` is refused with `401`, which proves the monitor sees only the
  open surface.
