---
name: personal-schedule
description: >
  Read, add, update, or delete a user's personal schedule, set reminders, and connect
  Google Calendar or Outlook to a private iCalendar feed. Use whenever a user asks
  a secretary AI or Naia to manage personal events or calendar subscriptions.
---

# Personal Schedule Skill

## Purpose

Manage the authenticated user's personal schedule and reminders through the schedule surface available in the current product. Preserve concurrent edits with revision checks, enforce delegation limits, and keep calendar subscription tokens private.

## Schedule workflow

1. Confirm the target is the authenticated user's own personal schedule. Never infer another user's identity or access another user's schedule.
2. Read the current schedule and capture its `revision` before changing anything. Use the authenticated schedule API or UI that is available in the deployment; do not invent a CLI command if none is provided.
3. Apply each requested change against the revision just read. For updates and deletes, pass that revision as `ifMatch` (or the surface's equivalent `If-Match` value). Add and update requests should include only the requested fields, including `beforeMinutes` or alarm settings when applicable.
4. Re-read the schedule after a successful write and report the changed item. If the revision conflicts, read again, reconcile the user's request with the latest schedule, and retry using its new revision.
5. Before delegating, check the active delegation guard and stay within its allowed scope and limits. Never bypass, disable, or work around the delegation guard.
6. For reminders, use the schedule's `beforeMinutes` or enabled alarm settings and verify the saved reminder in the follow-up read.

## Private calendar subscription

1. With the authenticated user's trusted session, request `POST /api/portal/schedule/personal/ics-token`. The response provides a private feed path.
2. Give the user the feed URL through the current private, authenticated interaction. The user can subscribe to it in Google Calendar or Outlook using the calendar's add-by-URL/subscription flow.
3. To rotate a compromised or unwanted URL, call `POST /api/portal/schedule/personal/ics-token` again. Rotation immediately invalidates the previous token. To stop access, call `DELETE /api/portal/schedule/personal/ics-token`.
4. Explain that calendar applications periodically refresh subscriptions, so displayed changes may not appear immediately.

## Security rules

- Schedule access is isolated by the verified human account key. Do not accept a username supplied only in chat as identity proof.
- Treat the `.ics` URL as a bearer secret. Never print or paste its plaintext token into public channels, logs, shared documents, or tool output. Do not echo tokens in error messages.
- Only issue, rotate, or revoke tokens for the currently verified user, through trusted session routes.
- Never bypass the delegation guard or optimistic revision check.
- Report only the action result and relevant event details; do not expose filesystem paths or token store contents.
