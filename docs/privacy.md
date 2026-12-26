# Privacy Policy

**Last updated: 2026-12-12**

This policy explains what information is collected when you visit the
Underwright website (underwright.dev and underwright.github.io/underwright)
and what the Underwright software does with data when you run it.

> This is a template-level document for an early-stage open-source project.
> It will be revised before the project offers any hosted service, account
> signup, or analytics. Changes are announced by updating the date above.

## Summary

- The site has **no accounts, no forms, no cookies, and no analytics**.
- The software is **self-hosted** and **does not phone home**. Data it
  stores stays in the database you configure.
- Hosting and CDN providers may log standard request data (IP address,
  user agent, time) under their own policies.

## 1. The website

### What we collect

Nothing directly. The site is a static documentation site. We do not set
cookies, run analytics or advertising trackers, or ask you for personal
information.

### What third parties may collect

- **GitHub Pages** hosts the site and may log request metadata such as your
  IP address. See the
  [GitHub Privacy Statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement).
- **jsDelivr** serves the docsify renderer and theme. See the
  [jsDelivr privacy policy](https://www.jsdelivr.com/terms/privacy-policy-jsdelivr-net).

### Data stored in your browser

The site's search plugin caches a search index in your browser's
`localStorage`. It contains only documentation text, never leaves your
browser, and can be cleared with your browser's site-data controls.

## 2. The software

Underwright runs on infrastructure you control. When you run it:

- Tasks, artifacts, evidence, audit events, agent identifiers, and helper
  source are stored in the SQLite or Postgres database **you** configure.
- Telemetry (spans, events, metrics) is written only to a local JSONL file,
  stdout, or nowhere, depending on your configuration. It is not sent to
  the Underwright project.
- Integrations you enable — GitHub sync and webhooks, model-provider
  harnesses, remote nodes — exchange data with those services using
  credentials you supply. Those services' own privacy policies apply.

The Underwright project receives none of this data. As the operator, you are
the controller of any personal data (for example, GitHub usernames or commit
authors) your deployment processes.

## 3. GitHub interactions

If you open an issue, pull request, discussion, or security advisory in the
Underwright repository, the information you submit is processed by GitHub
and is visible according to that repository's settings. We use it only to
respond to and track your contribution or report.

## 4. Children

The site and software are not directed at children under 16, and we do not
knowingly collect their information.

## 5. Your rights

Because the site collects no personal data directly, there is generally
nothing for us to access, correct, or delete. For data held by GitHub or
jsDelivr, contact those providers. For data in an Underwright deployment,
contact the operator of that deployment.

## 6. Changes

When this policy changes, the "Last updated" date at the top changes too,
and the full revision history is public in the repository's git log for
`docs/privacy.md`.

## 7. Contact

Questions about this policy: open an issue at
<https://github.com/underwright/underwright/issues>.

See also the [Terms of Service](terms.md).
