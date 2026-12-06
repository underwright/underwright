---
name: groom-task
version: 1
vars: [subject_id, subject_title, reason, estimate, ac_ids, suggested, runbook]
description: Description of the groom task the gh-84 producer creates for one subject. `suggested` is empty or a leading-newline line; `runbook` is the numbered duty list.
---
Groom `{{subject_id}}` — {{subject_title}}

Reason: **{{reason}}**. This task blocks `{{subject_id}}`; it stays unclaimable until this groom task is done.
Current DoR fields: estimate={{estimate}}, ac_ids={{ac_ids}}.{{suggested}}

## Runbook
{{runbook}}

## Escalation (undecidable items)
If you cannot decide, do not rubber-stamp. Post a `blocked` artifact on this task whose content lists lettered options (A) groom ready as proposed, (B) close / duplicate, (C) split as proposed, (D) leave blocked — the producer forwards it to the human mailbox — then release_task. The subject stays unclaimable meanwhile.
