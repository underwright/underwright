---
name: groom-escalation
version: 1
vars: [title, subjects, groom_task_id, reason, subject_ids]
description: Human-mailbox escalation for an undecidable groom item, with lettered options.
---
{{title}}: {{subjects}} could not be groomed automatically (groom task {{groom_task_id}}).
Groomer says:
  {{reason}}
Reply with a letter:
  A) Ready as proposed — set the DoR fields on {{subject_ids}} and complete {{groom_task_id}}
  B) Close — duplicate or no longer wanted
  C) Split — accept the split proposal in the groom task's artifacts
  D) Leave blocked — revisit later
Until answered the subject stays unclaimable (blocked by {{groom_task_id}}).
