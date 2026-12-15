[한국어](evidence-first-review.md) | [English](evidence-first-review.en.md)

# Evidence-First Code Review Guide

## Purpose and Scope

- Reduce false-positive, stylistic, and speculative review noise while catching real runtime and integration defects.
- Reviewers (both humans and AI agents) inspect changes adversarially, but report **only defects proven by actual code execution**.
- Canonical rule entry: `.agents/context/agents-rules.json` (`conventions.evidence_first_review`)
- Planning-stage counterpart: [Design-Stage Adversarial Review Depth & Anti-Bloat Guide](design-review-depth.en.md)

### Browser Evidence for UI/Screen Tasks

Execution evidence for UI/screen tasks must include a FINDING-UI-LEVEL-REVIEW visual/browser review. Inspect real rendered evidence at desktop (>=1280px) and mobile (390px) using the [SC screen specification markup mockup gate](sc-screen-mockup-gate.en.md).

## 1. Execution-Proven Adversarial Review (`interrogate` Pattern)

The reviewer's job is to try to break the change through real execution rather than passive reading.

### Core Rules

1. **Execution proof required**: Every reported High/Medium defect must include reproducible evidence — a failing test, a minimal repro script, or actual command output (exit code, error message, or response payload).
2. **No unexecuted speculation**: Do not report hypothetical guesses ("this might break later", "could fail under future load") that were never executed.
3. **No style or preference nitpicks**: Exclude personal naming preferences, formatting opinions, and speculative abstractions that do not break behavior.
4. **Probe before reporting**: If a boundary looks suspicious, run a command or test to verify it. If it does not actually fail, omit it.

### Required Finding Fields

| Field | Required Content |
|---|---|
| Severity & Scope | High/Medium + `[structural]` or `[local]` |
| Location | `file:line` and relevant symbol |
| Execution Evidence | Exact command run and observed failure output (failing test, repro script, HTTP/CLI output) |
| Fix Direction | Concise 1-line remediation |

## 2. Blast-Radius Execution Proof (`blast-radius` Pattern)

Prevent regressions where the diff itself looks valid, but an assumption outside the diff breaks at an adjacent boundary.

### Prohibited Shortcut

- **No naive `grep` caller listing**: Do not merely list `grep` matches for callers and warn that "they might be affected."

### Required Procedure

1. **Pick 1–2 outside-the-diff boundary assumptions**: Identify the highest-risk assumptions adjacent to the diff:
   - Build flag and environment defaults (e.g., missing container build args, changed feature-flag defaults)
   - Shared schema, session, or serialization contracts (e.g., diverging DB columns, JSON payloads, or token shapes)
   - Route, reverse-proxy, or authorization boundaries (e.g., public vs. authenticated route collisions, base-path shifts)
2. **Prove safety or breakage by running code**: Do not argue in prose. Execute a test, build, CLI command, or request across that boundary.
3. **Record the outcome**: Note verified-safe checks briefly with the command run; report proven breakage as a finding under the `interrogate` rules.

## 3. Review Checklist

- [ ] Does every reported defect include an executed command and observed failure output?
- [ ] Have unexecuted speculation, style nitpicks, and hypothetical future guesses been removed?
- [ ] Were 1–2 outside-the-diff boundary assumptions proven via actual execution instead of `grep` lists?
