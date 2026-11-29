---
name: notify
version: "0.1.0"
description: >
  Send notification to a channel. Channel-agnostic spec — concrete adapter
  (Discord/Slack/GoogleChat/etc) provided by host (naia-os/gateway).
  External-channel data leak risk → tier T3 (deny-by-default).
tier: T3
triggers:
  - "notify"
  - "send to"
  - "알림"
input_schema:
  channel:
    type: string
    required: true
    description: "Channel id with adapter prefix (e.g. discord:general, slack:#dev). Only host-registered adapters allowed (Phase 4.2 enum validation)."
  message:
    type: string
    required: true
    maxLength: 4000
    description: "Notification message"
  priority:
    type: string
    required: false
    enum: ["info", "warn", "urgent"]
    description: "Default: info"
  attachments:
    type: "path[]"
    required: false
    description: "File paths to attach (path traversal validated by host)"
tags: ["channel", "messaging", "T3"]
author: "naia-adk"
---

# notify

**Tier T3 (deny-by-default)** — sending data to external channels carries privacy and data-residency risks.

## Security Policy (P1-1 fix from paranoid review)

- ⚠ **Data leak risk**: transmits messages to third-party servers such as Discord, Slack, or Google Chat
- ✓ **`channel` is validated against the host adapter registry** (`naia-os/gateway` provides `supported_channels`, Phase 4.2)
- `attachments` undergo path traversal validation on the host

## Supported Channels (Host Responsibility)

Adapter list provided by `naia-os/gateway`:
- `discord:*` — Discord channel
- `slack:*` — Slack channel
- `google-chat:*` — Google Chat space

In Phase 4.2, the host dynamically wires the `supported_channels` enum into the spec (Reference P0-2 fix).

Spec only — execution dispatches from `naia-agent` supervisor → `naia-os/gateway` adapter.
