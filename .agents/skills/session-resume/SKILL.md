---
name: session-resume
description: Opens Claude Code / Codex / opencode session logs to extract and summarize conversation flow. Use when resuming work interrupted in another tool (or cut off by a weekly usage limit), or when checking what a past session did. Trigger on requests like "claude --resume <id>", "resume codex session", "open opencode session", "continue previous session", "what did the last session do", or "show session history".
argument-hint: "[session-id | path] [--tool claude|codex|opencode] [--cwd path] [--list]"
---

# Session Resume

## Purpose

Inspect and continue sessions started in other AI coding tools (Claude Code / Codex / opencode) within the current session. Especially useful for recovering **sessions interrupted by a weekly usage limit** or quickly checking what work was done in another tool.

## Supported Tools / Session Stores

| Tool | Storage | Identifier |
|------|---------|------------|
| **Claude Code** | `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` | uuid (e.g., `25f5abcc-...`) |
| **Codex** | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | `rollout-...` filename or uuid |
| **opencode** | `opencode export` (SQLite `~/.local/share/opencode/opencode.db`) | `ses_...` |

Encoded-cwd rule: `D:\alpha-adk` -> `D--alpha-adk` (both `:` and `\` become `-`).

## Core Script

`parse-session.js` normalizes all three formats into a unified digest.

```bash
# List recent sessions (merged across all three tools, newest first)
node .agents/skills/session-resume/parse-session.js --list

# Open a specific session (auto-detects tool)
node .agents/skills/session-resume/parse-session.js <id|path>

# Specify tool / restrict cwd
node .agents/skills/session-resume/parse-session.js <id> --tool claude --cwd "D:\alpha-adk"

# Only the last N turns (for summarizing large sessions)
node .agents/skills/session-resume/parse-session.js <id> --last 60
```

**Output**: stdout is ASCII-safe (path, counts, tool, and interrupt type only). The body content is written to a UTF-8 digest file; read its location from the `digest=<path>` line.

## Workflow

### Step 1: Identify the Session

- If the user provided an id, uuid, `ses_`, `rollout`, or path, proceed directly to Step 2.
- If the user only said "previous session" without an id, run `--list` to show recent sessions and select the most recent or best-matching one (either ask the user to pick from the list, or pick the latest when unambiguous from context).

### Step 2: Parse

Run `parse-session.js` and extract the digest file path from the `digest=<path>` line in stdout.

### Step 3: Read the Digest

Read the digest file with the Read tool. Key sections:
- **interrupt** — `QUOTA` (usage limit cutoff) / `EXITED` (normal exit) / `COMPACTED` / `MID-ACTION` / `NORMAL`
- **Conversation flow** — summarized USER / AI / TOOL turn sequence
- **Last user intent** — the last 3 user requests
- **Suggested next step** — resumption suggestion based on the interruption point

### Step 4: Summarize to the User and Confirm Resumption

In 2-4 sentences, summarize: what work was in progress, where/why it stopped (quota/error/normal), and what the next step is.
Then confirm: "Would you like to resume this session from here?"

**Caution**: Session logs are read-only reference material. The actual source of truth (SoT) is each project's code and context. Even if the digest says "code was changed," verify the working tree directly and carry forward only verified facts (no blind trust in AI self-declarations).

### Step 5: Continue the Work

Once the user approves, combine the digest's "Last user intent" with the current working tree state and execute the next action. (Since this is a session from another tool, follow the current tool's context rules.)

## Interrupt Type Reference

| interrupt | Meaning | Resumption Policy |
|-----------|---------|-------------------|
| `QUOTA` | Cut off by weekly/usage limit | Resume from the last user request |
| `MID-ACTION` | Interrupted mid-tool-call | First check whether the in-progress change completed |
| `MAYBE-ERROR` | Last AI response was an error/failure | Diagnose the cause, then retry |
| `COMPACTED` | Context compaction occurred | Re-establish baseline from the summary |
| `EXITED` | User exited cleanly with `/exit` | Confirm whether this is a new request or continuation |
| `NORMAL` | Normal turn completion | Standard continuation |

## Key Files

| File | Purpose |
|------|---------|
| `parse-session.js` | Unified parser for all three formats (Node.js, zero external dependencies) |

## Notes

- Requires Node.js (Node 18+). Reading opencode sessions requires the `opencode` CLI in PATH (the script auto-detects the global npm location).
- opencode stores sessions in SQLite rather than JSONL, so the script runs `opencode export` to obtain JSON and normalizes it into the same digest format.
- Codex `developer` role messages (permissions/skills instructions) are filtered out automatically as noise.
- Claude `<command-name>`, `<task-notification>`, and `<local-command-*>` entries are user-role in raw logs but filtered as noise (only genuine user input is kept as USER turns).
