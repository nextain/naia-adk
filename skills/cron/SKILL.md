---
name: cron
version: "0.1.0"
description: >
  Schedule recurring or one-shot skill invocations using cron expressions.
  Persistence at $ADK_ROOT/data/cron-jobs.json (host responsibility).
  **Invocation only** — execute another naia skill, NOT shell commands (security: P0-1 fix).
tier: T3
triggers:
  - "schedule"
  - "remind"
  - "cron"
  - "정기"
  - "예약"
input_schema:
  action:
    type: string
    required: true
    enum: ["add", "list", "remove", "run-now"]
    description: "Cron operation"
  name:
    type: string
    required: false
    pattern: "^[a-z0-9_-]+$"
    description: "Job name (lowercase alphanumeric + hyphen/underscore)"
  schedule:
    type: string
    required: false
    pattern: "^[0-9*/,\\- ]+$"
    description: "Cron expression (5 or 6 fields, e.g. '0 9 * * 1' = Mon 9am)"
  invoke:
    type: object
    required: false
    description: "Skill invocation envelope (NOT shell command). Prevents RCE."
    properties:
      skill:
        type: string
        pattern: "^[a-z0-9_-]+$"
        description: "Target skill name (must exist in catalog)"
      args:
        type: object
        description: "Args passed to target skill"
tags: ["scheduler", "automation", "T3"]
author: "naia-adk"
---

# cron

**Tier T3 (deny-by-default)** — time-based automated execution requires stricter pre-approval.

## Security Policy (P0-1 fix)

- ❌ **No direct shell command execution** — the `command: string` field has been removed
- ✓ **Skill invocation only** — invokes another naia skill via `invoke: { skill: "name", args: {...} }`
- ✓ Target skill tier policy cascades (e.g., invoking a T2 skill via `cron` triggers an additional T2 approval)

Spec only — executed by `naia-agent` supervisor. Phase 4.0 spec; Phase 4.2 wires execution and cascading tier checks.
