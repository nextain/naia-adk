---
name: migrate-ctx
description: >
  Migrates existing .agents/context/*.yaml files to the ctx section format (stable ID + tags + metadata).
  Preventing context loss is the top priority — content is copied mechanically with zero AI rewriting.
  Always use on requests like "split context file", "ctx migration", "split lessons-learned", or "structure context".
argument-hint: "[target file or directory]"
---

# migrate-ctx

## Purpose

Split large existing YAML context files into smaller topic-based files and add the ctx section format (stable ID, tags, related, updated_at) so AI can load only the needed sections with precision.

**Core Principle**: Zero context loss — strictly enforced.
- Copy content blocks byte-for-byte from the source (no AI rewriting, summarizing, or paraphrasing)
- AI may generate metadata only (`id`, `title`, `tags`, `related`)
- Delete the original file only after all 5 verification checks pass AND the user explicitly approves

## Prerequisites

- Must run on the `ctx-migration` branch (never work directly on `main`)
- A Git checkpoint commit must already be in place

## Section Format

```yaml
# .agents/context/{topic}.yaml
id: {project}:{topic}              # stable ID, lowercase English + underscores
title: "{Section Title}"
tags: [tag1, tag2, tag3]           # search keywords
related: [{project}:{other_id}]    # related section IDs
updated_at: "YYYY-MM-DD"
# Original YAML content verbatim below (entries, content, etc.)
```

## Workflow

### Step 1 — Analysis (read-only, report to user)

1. Read the entire target file
2. Identify logical section boundaries (by topic, project, issue_type, etc.)
3. Report to the user:
   - Proposed list of split files (filenames, entry counts)
   - Proposed ID for each file
   - Original total line count vs. expected line counts after splitting
4. **[GATE]** Wait for user confirmation

### Step 2 — Dry Run (preview)

1. Print the conversion preview to the console without writing any files
2. Show only the header (`id`, `title`, `tags`, `related`, `updated_at`) for each split file
3. Compare original entry count vs. summed entry count across split files
4. **[GATE]** Wait for user confirmation

### Step 3 — Execute Conversion (deterministic)

**Content handling rules (strictly mandatory):**
```
Original YAML entries/content -> copy verbatim into split files
No AI rewriting: do not even fix typos (keep original exact)
AI generation allowed only for: id, title, tags, related, updated_at (metadata only)
```

Write each split file:
```yaml
# Auto-split from {original_filename} on YYYY-MM-DD
# ctx-section-format: v1
id: {project}:{topic}
title: "..."
tags: [...]
related: [...]
updated_at: "YYYY-MM-DD"
source: "{original_filename} (migrated)"

version: 1
entries:
  # Copy original entries verbatim below
  - ...
```

Keep the original file untouched (do not delete yet).

### Step 4 — Verification (automated, all 5 checks must pass)

```bash
# Check 1: ID uniqueness
grep -rh "^id:" .agents/context/ | sort | uniq -d
# -> must produce no output

# Check 2: Content diff verification (critical)
# Verify entry count across split files matches original entry count
grep -c "  - date:" {split_files} | awk -F: '{sum+=$2} END{print sum}'
grep -c "  - date:" {original_file} | awk -F: '{print $2}'
# -> both numbers must match

# Check 3: Cross-references
# Verify every ID in related[] exists in an actual file
# (extract related lists from each split file and cross-check against all IDs)

# Check 4: Search smoke test
grep -l "{core_keyword}" .agents/context/ | head -3
# -> must be found in the split files

# Check 5: Index rebuild check
# Edit 1 character in one split file and save -> check ctx-index-rebuild.js run
# -> `.agents/context/.ctx-index.json` must be rebuilt deterministically (byte-identical on repeat)
# -> revert the test edit
```

**On verification failure**: Delete the split files, preserve the original file, report the failed check(s), and stop.

**Verification report format:**
```
PASS Check 1: ID uniqueness — {N} files, {M} IDs, no duplicates
PASS Check 2: Content diff — original {N} entries = split total {N} entries
PASS Check 3: Cross-references — all {K} related links valid
PASS Check 4: Smoke test — "{keyword}" found in {filename}
PASS Check 5: Index rebuild — .ctx-index.json rebuilt deterministically
```

### Step 5 — Delete Original After Final User Approval

**[GATE]** Report all 5 check results to the user and wait for approval.

After approval:
1. Delete the original file
2. Update the `on_demand_loading` section in `project-index.yaml`
3. Add `.agents/context/.ctx-index.json` to `.gitignore` (if not already present)
4. Add the ctx `on_demand_loading` guide to `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`

## Key Files

| File | Purpose |
|------|---------|
| `.agents/context/*.yaml` | Source files to split |
| `.agents/context/.ctx-index.json` | Auto-generated index (gitignored) |
| `.agents/context/project-index.yaml` | Target for adding `on_demand_loading` section |
| `.claude/hooks/ctx-index-rebuild.js` | Hook that auto-rebuilds the index on file edits |

## Notes

- Never split `agents-rules.json` (SoT, directly referenced by 24 files)
- Never rewire `cascade-check.js` into hot hooks (retired no-op stub since P5 Commit 3; dynamic context loads via ctx-inject.js / agy-ctx-inject.mjs)
- Perform all work exclusively on the `ctx-migration` branch
- Rollback: `git checkout main` (discard the branch)
