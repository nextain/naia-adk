[한국어](engineering-playbooks.md) | [English](engineering-playbooks.en.md)

# Engineering Structure Principle and Specialized Playbooks

## Purpose and Scope

- Define the structural-encoding principle for preventing repeated mistakes without bloating prompts, alongside three lightweight specialized playbooks.
- Canonical rule entry: `.agents/context/agents-rules.json` (`conventions.encode_lessons_in_structure`)

## 1. Structural Principle (`encode-lessons-in-structure`)

> **If you write the same reminder twice, stop adding prompt text and promote it to lint, metadata, or a gate script.**

- **Avoid prompt bloat**: Appending repeated warnings to rule files or prompts consumes context budget without reliably preventing recurrence.
- **Fix in structure first**: Whenever a failure mode can be prevented by static checks, lint rules, schema/metadata validation, CI/hook gate scripts, or regression tests, encode it in structure.
- **Promotion criteria**:
  1. The same review finding or operational mistake occurs twice or more.
  2. Compliance can be checked deterministically by a script or test.
  3. Once the structural gate lands, collapse the verbose prompt reminder into a one-line rule and a doc link.

## 2. Three Specialized Playbooks

### 1) `hillclimb` — Single-Metric Iterative Tuning

Use for measurable optimization work such as latency, quality scores, error rates, or throughput.

1. **Lock one quantitative metric**: Define a single target metric and a reproducible measurement command (e.g., p95 latency in ms, error rate %, throughput req/s).
2. **Measure the baseline**: Record the starting number before editing.
3. **Hypothesis -> Measure -> Accept/Revert loop**:
   - Apply one clear hypothesis per iteration.
   - Re-run the exact same measurement command.
   - **Accept**: If the metric improves and existing regression tests pass, commit the small step.
   - **Revert**: If there is no gain or a regression, revert immediately, note why, and test the next hypothesis.

### 2) `runtime-forensics` — Instrumentation-First Live Diagnosis

Use when diagnosing unclear runtime failures, intermittent bugs, or live UI/network anomalies.

1. **No guessing**: Do not patch based on untested theories.
2. **Observe real signals**: Gather structured logs, profiles, network traces, process states, or DOM mutation/console output from the running system.
3. **Pin a minimal repro**: Turn the observed failure into a deterministic command or failing test before writing the fix.
4. **Clean up instrumentation**: Remove temporary probes or align them with the repository's structured debug-logging policy.

### 3) `pause-safely` — Safe Pause and Checkpoint Contract

Use when pausing long-running work (context rollover, handoff, or external wait) so the next session resumes with zero guesswork.

| Required Field | What to Record |
|---|---|
| Current State | Branch, latest commit SHA, working tree status (clean vs. uncommitted changes) |
| Completed Work | Verified items with exact test commands and outcomes |
| Remaining & Next Step | The exact first command or `file:line` to resume from |
| Blockers / Decisions | External waits, locked-in choices, and invariants not to revert |
| Temporary Artifacts | Log or scratch paths and whether cleanup is required |
