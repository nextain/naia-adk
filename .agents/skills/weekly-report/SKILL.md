---
name: weekly-report
description: Collects weekly work results from git commits and work logs to draft a weekly report. Use when asked for weekly work results, status summaries, or what was accomplished this week.
argument-hint: "[YYYYMMDD-YYYYMMDD | this-week | last-week]"
---

# Weekly Work Report

## Purpose

Collects work completed during the current week (or a specified date range) from git commits and work logs, and compiles it into a weekly report format.

## Workflow

### Step 1: Determine Date Range

If `$ARGUMENTS` is omitted, default to the current week Monday-Sunday (KST).

```bash
# Monday of the current week
date -d "last monday" +%Y-%m-%d 2>/dev/null || date -v-monday +%Y-%m-%d
```

### Step 2: Collect Commits

Collect commits for the target period across each local project:

```bash
# WORKSPACE = your ADK workspace root (set it once, e.g. export WORKSPACE in your shell)
for dir in $(ls "$WORKSPACE/projects"); do
  echo "=== $dir ==="
  git -C "$WORKSPACE/projects/$dir" log --oneline --since="SINCE" --until="UNTIL" 2>/dev/null
done
```

Also check the root workspace:

```bash
git -C "$WORKSPACE" log --oneline --since="SINCE" --until="UNTIL"
```

### Step 3: Check Work Logs

Find files from the target period under `docs-work-logs/<user>/03.done/`:

```bash
find "$WORKSPACE/docs-work-logs" -name "*.md" \
  -newermt "SINCE" 2>/dev/null | sort
```

Read each file's date, project, type, and completed summary for reference.

### Step 4: Categorize and Draft

Format the collected commits and work logs as follows:

```markdown
# Results

- [Category] Task Name (MD)
    - Repository : repo-name
    - **MM/DD~MM/DD Summary of completed work**
```

Estimate MD (Man-Days) based on commit count and complexity.

## Categories

| Category | Projects |
|----------|----------|
| [Product Dev] | naia-os, app.naia-corp.example, edu.naia-corp.example, admin.naia-corp.example |
| [Open Source] | project-any-llm, www.naia-corp.example |
| [Infra] | CI/CD, titanoboa, ISO build, server configuration |
| [Research] | R&D, reference project analysis |
| [Business/Docs] | docs-business, docs-internal |
| [Personal] | example.com |
| [Other] | Anything not listed above |

## Key Files

| File | Purpose |
|------|---------|
| `docs-work-logs/<user>/03.done/` | Completed work logs |
| `docs-work-logs/<user>/02.doing/` | In-progress work (for reference) |

## Notes

- Include work logs in the results even if there are no associated commits.
- Group multiple commits for the same feature into a single entry.
- Work log filename convention: `YYYYMMDD-NN-topic.md`
