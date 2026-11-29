---
name: verify-conflict-markers
description: "Detects git conflict markers (<<<<<<<, =======, >>>>>>>) in staged and tracked files. Must be run before committing, building, or opening a PR."
disable-model-invocation: true
---

# Conflict Marker Verification

## Purpose

Detects leftover git conflict markers in code to prevent build errors and parsing failures in advance.

## Workflow

### Step 1: Scan Staged Files

```bash
git diff --cached --name-only
```

For each staged file:

```bash
git show :"<file>" | grep -n "^<<<<<<<\|^=======\|^>>>>>>>"
```

### Step 2: Scan Entire Working Tree

```bash
git diff --name-only HEAD
```

Check modified files (including unstaged changes) for conflict markers as well.

### Step 3: Report Results

- **PASS**: No conflict markers found
- **FAIL**: Output a `file:line` list of all markers found

## Exceptions

- Files listed in `.gitignore` are excluded
- Skip binary files on grep errors
- Exclude code blocks in markdown files that **illustrate** conflict markers (inside fenced ```` ``` ```` blocks)

## PASS/FAIL Criteria

| Condition | Result |
|-----------|--------|
| 0 markers found | PASS |
| 1 or more markers found | FAIL |
