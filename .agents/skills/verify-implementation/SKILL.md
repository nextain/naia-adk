---
name: verify-implementation
description: Sequentially runs all registered verify-* skills to generate a unified verification report. Must be used after feature implementation, before PRs, during code review, and at every issue-driven-development Review/Post-test Review stage. Invoked via /verify-implementation.
disable-model-invocation: true
argument-hint: "[optional: specific verify skill name]"
---

# Implementation Verification

## Purpose

Sequentially executes all `verify-*` skills registered in the project to perform unified verification:

- Runs the checks defined in each skill's Workflow
- Consults each skill's Exceptions to prevent false positives
- Suggests remediation for discovered issues
- Auto-fixes clear in-scope defects and re-verifies; asks the user only for design, business, or scope decisions

## When to Run

- **At every Review and Post-test Review stage** — automatically invoked by the `issue-driven-development.yaml` workflow (always runs unconditionally)
- After implementing a new feature
- Before creating a Pull Request
- During code review
- When auditing codebase rule compliance

## Target Verification Skills

This is the list of verification skills executed sequentially by this skill. `/manage-skills` automatically updates this list when creating or deleting skills.

| # | Skill | Description |
|---|-------|-------------|
| 1 | `verify-contract-conformance` | Deterministically detects contract-to-code drift (signature-drift / contract-only / code-only) |
| 2 | `verify-request-contract` | Deterministically verifies original request source-to-evidence, authority, 2x Clean, and Claude Code/Codex parity |
| 3 | `verify-benchmark-contract` | Verifies benchmark schemas, provider receipts, HMAC/DPAPI journals, and analysis evidence |
| 4 | `verify-product-preservation` | Verifies product surfaces, capabilities, source provenance, and delivery gates declared by the project adapter |

<!-- Register newly added skills using the format above -->

## Workflow

### Step 1: Introduction

Inspect the skills listed in the **Target Verification Skills** section above.

First, distinguish and cross-check two sets:

- **Catalog set**: actual `.agents/skills/verify-*/SKILL.md` = `.agents/context/skills-index.yaml`
  = `.users/skills-list.md` = `.claude/skills/verify-*` pointers
- **Execution set**: the catalog minus the orchestrator `verify-implementation` itself
  = this list = **Registered Verification Skills** in `/manage-skills`

Any omission, extra entry, or duplicate in either set is registry drift and is an immediate FAIL on feature work. Table display order is used only as execution order; differences in catalog sort order alone are not judged as drift.

If an optional argument is provided, filter to that skill only.

**When 0 skills are registered:**

```markdown
## Implementation Verification

No verification skills are registered. Run `/manage-skills` to generate verification skills tailored to this project.
```

For lightweight documentation work, you may stop after displaying the notice. For feature work, planning/integration reviews, or release preparation, this is a verification gap—FAIL and restore registration via `/manage-skills`.

**When 1 or more skills are registered:**

Display the Target Verification Skills table:

```markdown
## Implementation Verification

Running the following verification skills sequentially:

| # | Skill | Description |
|---|-------|-------------|
| 1 | verify-<name1> | <description1> |
| 2 | verify-<name2> | <description2> |

Starting verification...
```

### Step 2: Sequential Execution

For each skill listed in the **Target Verification Skills** table, perform the following:

#### 2a. Read the Skill's SKILL.md

Read `.agents/skills/verify-<name>/SKILL.md` and parse these sections:

- **Workflow** — check steps and detection commands to run
- **Exceptions** — patterns exempt from being flagged as violations
- **Related Files** — target files to inspect

#### 2b. Execute Checks

Run each check defined in the Workflow section in order:

1. Detect patterns using the tools specified in the check (Grep, Glob, Read, Bash)
2. Evaluate detected results against the skill's PASS/FAIL criteria
3. Exempt patterns matching the Exceptions section
4. Discord session orchestration paths are covered by `verify-product-preservation`; run `pnpm test:discord-sessions` when that skill selects them.
5. On FAIL, record the issue:
   - File path and line number
   - Problem description
   - Recommended fix (including code example)

#### 2c. Record Per-Skill Results

After each skill completes, display progress:

```markdown
### verify-<name> Verification Complete

- Checks run: N
- Passed: X
- Issues: Y
- Exempted: Z

[Moving to next skill...]
```

### Step 3: Unified Report

After all skills finish, combine the results into a single report:

```markdown
## Implementation Verification Report

### Summary

| Verification Skill | Status | Issues | Details |
|--------------------|--------|--------|---------|
| verify-<name1> | PASS / X issues | N | Details... |
| verify-<name2> | PASS / X issues | N | Details... |

**Total issues found: X**
**Review: CLEAN | NOT_CLEAN**
**Delivery: RELEASE_ELIGIBLE | REVIEW_ONLY**
```

**When all checks pass:**

```markdown
All verifications passed!

The registered verification scope passed:

- verify-<name1>: <summary of passed checks>
- verify-<name2>: <summary of passed checks>

`RELEASE_ELIGIBLE` applies only when both `verify-product-preservation` and the latest integration review are CLEAN. Otherwise, status remains `REVIEW_ONLY` even if other checks pass.
```

**When issues are found:**

List each issue with file path, problem description, and recommended fix:

```markdown
### Issues Found

| # | Skill | File | Issue | Recommended Fix |
|---|-------|------|-------|-----------------|
| 1 | verify-<name1> | `path/to/file.ts:42` | Problem description | Fix code example |
| 2 | verify-<name2> | `path/to/file.tsx:15` | Problem description | Fix code example |
```

### Step 4: Fix Authority Classification

In-scope implementation, test, and documentation consistency defects are auto-fixed without repeated approval. Use `AskUserQuestion` only when a fix requires a new design, business, product, or scope decision, or falls under an irreversible or external-impact exception.

### Step 5: Apply Fixes

Fix all in-scope defects sequentially.

Apply each fix in order while reporting progress:

```markdown
## Applying Fixes...

- [1/X] verify-<name1>: fixed `path/to/file.ts`
- [2/X] verify-<name2>: fixed `path/to/file.tsx`

Completed X fixes.
```

For items requiring a design, business, product, or scope decision, present the evidence and options and wait for the user's decision.

### Step 6: Post-Fix Re-Verification

When fixes were applied, re-run only the skills that had issues and compare Before/After:

```markdown
## Post-Fix Re-Verification

Re-running skills that had issues...

| Verification Skill | Before | After |
|--------------------|--------|-------|
| verify-<name1> | X issues | PASS |
| verify-<name2> | Y issues | PASS |

All verifications passed!
```

After fixing, check whether source, baseline, preservation contract, or work revision bindings moved. If they moved, do not reuse prior Clean receipts—restart the Clean streak for planning/integration review.

**When issues still remain:**

```markdown
### Remaining Issues

| # | Skill | File | Issue |
|---|-------|------|-------|
| 1 | verify-<name> | `path/to/file.ts:42` | Cannot auto-fix — manual review required |

Resolve manually and re-run `/verify-implementation`.
```

---

## Exceptions

The following are **not issues**:

1. **Lightweight non-feature work with 0 registered skills** — may display the notice and exit; feature or release work is FAIL
2. **Skill-specific exceptions** — patterns defined in each verify skill's Exceptions section are not reported as issues
3. **`verify-implementation` itself** — never included in the Target Verification Skills list
4. **`manage-skills`** — does not start with `verify-`, so it is excluded from execution targets

## Related Files

| File | Purpose |
|------|---------|
| `.agents/skills/manage-skills/SKILL.md` | Skill maintenance (manages the Target Verification Skills list in this file) |
| `.agents/skills/verify-product-preservation/SKILL.md` | Verifies existing product surfaces and delivery state |
| `CLAUDE.md` | Project instructions |
