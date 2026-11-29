---
name: upstream-pr-review
version: "1.0"
description: >
  Pre-flight floor for OSS upstream PR submission. Catches AI-slop signals,
  scope creep, and dead-code rejections BEFORE the PR reaches the maintainer.
  Designed to be extended per-fork with project-specific lenses.
triggers:
  - "/upstream-pr-review"
  - "upstream pr review"
  - "PR-ready check"
input_schema:
  target:
    type: string
    required: false
    default: "upstream/main"
    description: "Compare base (default upstream/main)"
  head:
    type: string
    required: false
    default: "HEAD"
    description: "Branch / SHA to audit"
  mode:
    type: enum
    values: [audit, bootstrap-extension]
    required: false
    default: audit
output:
  records:
    - name: "audit_result"
      format: "ID-based PASS/FAIL/UNKNOWN matrix"
  side_effects:
    - description: "Reads, never writes to PR-facing surfaces"
      adapter: "git, gh"
---

# Skill — `upstream-pr-review`

## Purpose

Internal pre-flight check *before* submitting a PR. **Floor, not ceiling**.

A PASS from this skill does not mean a PR is merge-ready. It catches the following rejection reasons *in advance*:

- AI-slop signals (commit history iteration noise, AI co-author leaks, rubric IDs leaking onto PR-facing surfaces)
- Scope creep (unrelated files, fork-internal noise, oversized PRs)
- Dead code / commit hygiene
- Non-compliance with the project's PR template

What this skill *does not answer*:
- *Whether to submit at all* — collaborator priority/coordination, fork-stage readiness. Requires human judgment.
- *Architectural fit* — whether the maintainer wants this model/feature or prefers another design. The skill cannot know.
- *Non-GitHub feedback* — Slack/Discord/email. The skill cannot see these channels.
- *Novel rejection reasons* — requires adversarial peer review. This skill is a *floor*.

## Architecture

**Layer 1 (this skill)**: Generic OSS PR review mechanics + 15 generic IDs.

**Layer 2 (per-fork extension)**: Configured as a separate skill inside each fork. This skill also guides *bootstrapping* Layer 2.

```
<fork>/.claude/skills/upstream-pr-review-<project>/
├── SKILL.md                    # extends Layer 1, project lens
├── project-understanding.md    # PR template, CONTRIBUTING, model guide, sibling patterns
├── ai-slop-rejections.md       # maintainer rejection quotes from closed PRs (AI-related)
├── project-rubric.yaml         # project-specific IDs derived from the two files above
└── overrides.yaml              # disable / sticky-pass / severity overrides
```

## Invocation

### audit mode (default)

```
/upstream-pr-review audit
/upstream-pr-review audit --target upstream/main --head HEAD
```

Steps:
1. Load Layer 1's `core-rubric.yaml`.
2. Load the current fork's Layer 2 skill (`<fork>/.claude/skills/upstream-pr-review-*/project-rubric.yaml`) if present.
3. Apply `<fork>/.../overrides.yaml` if present.
4. Collect `evidence` for each ID -> compare against `pass` / `fail_signals` -> mark `PASS` / `FAIL` / `UNKNOWN`.
5. Output: **FAIL-only by default**. Pass `--full` for the complete matrix.
6. Severity -> action: `blocker` FAIL = recommend blocking submission. `major` FAIL = warning. `minor` FAIL / UNKNOWN = info.

### bootstrap-extension mode

```
/upstream-pr-review bootstrap-extension --upstream vllm-project/vllm-omni
```

Generates a Layer 2 skill skeleton in a new fork:
1. Collect Tier 1 materials (PR template, CONTRIBUTING, contributing/ docs).
2. Start Tier 3 raw archive (closed PR comments — verbatim, *NO rule extraction*).
3. Create `project-understanding.md` + `ai-slop-rejections.md` (empty skeleton or draft).
4. **Dry-run preview**. The user manually authors `project-rubric.yaml` (the core of the Layer 2 skill).

## Output policy (invisibility)

- None of this skill's outputs (rubric IDs, `fail_signals` phrasing, or internal vocabulary like `"AISLOP-3"`) may **ever appear on any PR-facing surface**.
- `AISLOP-3` self-tests by automatically checking whether IDs leaked into the PR description, commit messages, or review replies.
- Skill output = terminal/log only.

## Workflows

- `workflows/audit.md` — step-by-step audit
- `workflows/extension-bootstrap.md` — Layer 2 skill creation

## See also

- `core-rubric.yaml` — 15 generic IDs
- `output-policy.md` — invisibility constraint detail
