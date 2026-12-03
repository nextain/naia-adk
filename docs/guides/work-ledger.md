# Work ledger

Keep one private `work-ledger.yaml` per server, copied from
[the example](../../config/work-ledger.example.yaml). Enter an instruction as
soon as it arrives. Assign a stable ID and role, one-line task, status, request
time, deadline, original instruction link, result link and last update time.
Use `진행 중`, `대기`, `막힘` or `끝`. On completion set `끝`, add the actual
result link and update the timestamp. Use ISO-8601 timestamps with an offset;
use null for an undecided deadline or a result that does not exist yet.

Already authorized, reversible work proceeds after checking the existing
instruction. Do not ask for the same permission again. When asking a person,
include “If I hear nothing within N minutes, I will proceed as follows” and the
planned action. Silence does not replace approval required for external sends,
production changes or spending. A `대기` card must include its next wake time in
`due_at` and describe what will be checked then.

The [work-ledger watcher](../common/work-ledger.md) separately detects a bot
asking a configured person in a channel, thread or configured direct channel. After the
configured wait (15 minutes by default), it wakes the mapped role once per
question while that person has not answered. The bot’s unrelated posts and replies
to other bots do not close the question. Human replies in the same channel, a
question thread or a reply reference close it; editing a question preserves
its original ordering. Split messages retain their shared addressee. The wake asks
the role to reread prior instructions, continue reversible authorized work, or
move a true approval request to the instance's work-request channel using its
`[분류]` form. This observation uses private IDs and does not send a reply.

The YAML is the single machine-readable source. Markdown is a human view:

| id | role | task | status | requested_at | due_at | evidence | result | updated_at |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| task-001 | role-a | Review a draft | 진행 중 | 2030-01-01T09:00:00Z | null | https://example.invalid/request/1 | null | 2030-01-01T09:00:00Z |

To migrate an existing `now.md`, inventory every current assignment, assign IDs,
copy the original instruction links and timestamps, and preserve unknown dates as
an explicit migration issue instead of inventing history. Fill required dates
before enabling observation. Compare every row with the original and retain a
backup before replacing any instance file (including symlink targets). Generate
or edit the Markdown view from YAML; direct table edits must be reconciled into
YAML before the next observation. Avoid maintaining two independent task lists.

Set top-level `workLedger` and `regularSchedule` absolute paths in the private
[session health config](../../config/session-health.example.json). Ledger roles
must match `roles[].id`. Only `진행 중` rows are assigned work. Each row's
`updated_at` is its progress evidence: unrelated commits, replies or another
row's edits cannot refresh it. A row older than `staleHours` is stalled.
Update it when actual progress occurs and attach the result when finished.
Legacy `workFiles` remain supported alongside the ledger.

Use ordinary block YAML mappings and sequences with two-space indentation,
scalar values and quoted strings. Advanced YAML features (anchors, tags, flow
collections except empty `[]`/`{}`, and multiline scalars) are unsupported by these standalone tools.
Whole-line comments are supported; quote scalar text containing `: ` or ` #`.
JSON documents are also accepted with standard JSON parsing semantics.
Keep names, links, paths and task contents in private instance files. Follow
[regular execution recording](regular-schedule-ledger.md) and
[server acceptance](server-wake-onboarding.md) for the second ledger and rollout.

To have an overdue item start its own worker from an instruction file, see the
drive section of the [work-ledger watcher](../common/work-ledger.md). It extends
the JSON ledger the watcher already reads; there is no separate drive ledger.

When a role launches a worker process directly via `systemd-run --user`, use
`scripts/work-ledger/worker-run.mjs` so each run is recorded in the same JSON
ledger (`kind: "worker"`, `status: "running" -> "done" | "failed"`). See the
[worker-run ledger contract](../common/worker-run-ledger-contract.md).

## Work ledger in a pane wake

Enable `delivery.workHeader` in the role wake registry to put
`[내 장부 먼저]` at the top of the delivery copy for each configured role.
The header uses the role's JSON task ledger. It shows a source match first,
then the most recently updated `open` item, then up to three overdue `open`
or `waiting_human` items in order of earliest deadline, with a count of the rest.
Discord mention wakes use `Message ID` and agent-request wakes use
`Original Message ID`. Wakes without a source start with the recent work.
For recency, the first valid timestamp in `updated_at`, `checked_at`,
`created_at`, and `due` wins. Ties use item ID. The header shows duplicate
channel and message pairs once. Rows without a source use their own item ID.
Per-item alerts and drive execution continue to use the underlying rows.

Wait-only consumers, in-session liveness wakes, drive notifications
(`drive.notify.command`), and the Gateway router use separate delivery paths.
See the [role wake registry](role-wake-registry.md) for ledger paths and copy handling.

## Human confirmation gate (`waiting_human`)

The work board, `/api/portal/ledger` (`summary`, `filteredSummary`, `items[].status`, and
`status=waiting_human` filter), and `/api/portal/decisions` (`readWorkWaitItems`) apply a
shared eligibility gate (`isHumanConfirmEligible` / `isHumanConfirmEligiblePortalItem`)
before counting, queuing, or displaying a `waiting_human` item as awaiting human confirmation:

- **Subagent / internal worker tasks are excluded**: items carrying subagent or worker
  metadata (`workerName` / `worker.name`, `isSubagent`, `parentId`/`parent`,
  `kind: "worker"|"subagent"|"subtask"`) or internal subtask title/ID prefixes
  (`일꾼:`, `회차 N` / `N회차` title prefix, `worker-`/`subagent-` IDs) are treated as
  general in-progress (`open` / `processing`) rather than human-confirmation items.
  Top-level items requiring human confirmation should leave `worker` unset (`null`);
  round numbers inside a normal top-level title (e.g. `11월 2회차 정산 승인 요청`) are allowed.
- **Clickable evidence link required**: `waiting_human` items with zero clickable document
  or HTTP(S) result links (`resultLinks`, `links`, `doc`, `result`, `approvalUrl`) are
  demoted to `open` so linkless internal reminders do not clutter human review queues or
  `/decisions`. Explicit `escalated_human` items remain visible with their reason shown.
- **Count parity and card evidence**: `summary.waiting_human`, `items[].status`, `/decisions`
  `counts.workWaits`, and the `WorkBoard` KPI card stay aligned with the eligible confirmation
  list, and each human-confirmation card displays its review reason (`humanAction` / `note`)
  and clickable evidence links directly under the title.
