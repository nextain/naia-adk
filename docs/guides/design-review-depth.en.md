[한국어](design-review-depth.md) | [English](design-review-depth.en.md)

# Design-Stage Adversarial Review Depth & Anti-Bloat Guide

## Purpose and Scope

- Keep `planning`-stage adversarial reviews focused on architecture, contracts, security, and invariants instead of spiraling into endless rounds of implementation nitpicks and accumulated band-aid exceptions.
- Mirrors the `development`-stage [Evidence-First Code Review Guide](evidence-first-review.en.md) and defines the clean handoff boundary from frozen design into implementation, cross-model code review, and real regression testing.
- Canonical rule entry: `.agents/context/agents-rules.json` (`conventions.design_review_depth`)
- Related guides: [architecture-fit-before-fix.md](architecture-fit-before-fix.md), [evidence-first-review.en.md](evidence-first-review.en.md)
- CSS micro-tweaks may be deferred as `[IMPL-NOTE]`, while UI/SC planning specs require a markup-level mockup before `FREEZE` per the [SC screen mockup gate](sc-screen-mockup-gate.md).

## 1. In-Scope / Blocking Design Review Criteria

Only findings in the following categories may block design approval and require revision before freeze:

1. **Architecture & Module Responsibility Boundaries (`architecture_fit`)**: Component/package/layer separation, parent-structure acceptance rationale, and prevention of single-module band-aids.
2. **Protocol, API, IPC, and CLI Contracts**: Endpoints, request/response schemas, auth headers, status codes, error contracts, and schema versioning.
3. **Security, Auth, Isolation, and Trust Boundaries**: Origin/CORS enforcement, path-traversal defense, privilege-escalation prevention, tenant/process isolation, and key/secret management boundaries.
4. **State Machine, Concurrency, Locking, Idempotency, and Fault-Recovery Invariants**: State transitions, race conditions, lock scope, retry/idempotency keys, and partial-failure recovery paths.
5. **Storage Schema, Migration Compatibility, and Data Integrity**: Persistent schema changes, backward/forward compatibility, rollback safety, and integrity constraints.
6. **Existing Product Surface Preservation & Scope Authority (`preservation_setup`)**: Preservation dispositions for existing behavior/surfaces and explicit authority for any destructive change.

## 2. Out-of-Scope / Defer to Tier-2 Implementation + Code Review + Tests

Do **not** raise the following items as blocking design defects. Record them as non-blocking **`[IMPL-NOTE]`** items and hand them off to Tier-2 implementation, cross-model code review (`evidence-first-review`), and real tests:

1. **File-and-line patch lists or source-line replacement instructions**: Design reviews must not demand line-number-level code patches inside design documents.
2. **UI conditional branch details, copy/styling tweaks, local variable or internal helper naming**: Local implementation choices that do not alter external contracts.
3. **Micro-refactoring or speculative scenarios that do not cross contract, security, or state boundaries**: Hypothetical future expansions or local optimizations without boundary impact.
4. **Repeated line-by-line re-audits of unchanged, already-verified sections**: Do not re-audit unmodified design sections that already passed prior rounds.

### `[IMPL-NOTE]` Format

- Log out-of-scope observations as a concise 1–2 line `[IMPL-NOTE]` note instead of a blocking `CRITICAL`/`HIGH` finding.
- `[IMPL-NOTE]` entries never block design `FREEZE`; they travel into the implementation handoff checklist.

## 3. Anti-Bloat / Simplification First Principle

Repeatedly appending special-case rules and defensive branches in response to review feedback increases complexity and fragility.

1. **Simplification First**: Before adding an exception, conditional patch, or extra guard, evaluate whether **simplification, boundary separation, deletion, or reuse of existing structure** (`existing_first`, `architecture_fit_before_fix`) solves the problem cleanly.
2. **One-Line Justification for New Exceptions**: Whenever a new exception or defensive branch is genuinely required, state in **one line** why reducing existing complexity is not feasible.
3. **Stop Patch Stacking**: If exceptions accumulate in the same area across rounds, refactor the boundary or responsibility split rather than stacking another special case.

## 4. Round Cap & Convergence Handoff

Design review must converge and hand off to executable verification promptly.

| Control | Standard |
|---|---|
| Default Rounds | **2–3 rounds** |
| Hard Round Cap | **5 rounds maximum** |
| Extension Exception | Extend past round 5 **only** when a newly demonstrated `CRITICAL` architecture, security, contract, or schema defect is proven |
| Design Freeze Condition | Immediately **`FREEZE`** upon reaching **`0 CRITICAL`** and **0 architecture/contract-level `HIGH`** findings |
| Handoff Pipeline | Design `FREEZE` → Tier-2 Implementation → Cross-Model Code Review ([evidence-first-review.en.md](evidence-first-review.en.md)) → Real Regression Tests |

- Once the freeze condition is met, attach any remaining non-blocking `[IMPL-NOTE]` entries to the implementation handoff and exit the planning review loop.
- If real code or tests later disprove a design assumption, update the design using that execution evidence.

## 5. Design Review Checklist

- [ ] Does every blocking finding fall within architecture, contracts, security, state invariants, schema/migration, or preservation authority?
- [ ] Were line-level patch lists, UI/naming details, micro-refactors, and unchanged-section re-audits deferred as non-blocking `[IMPL-NOTE]` entries?
- [ ] Before adding any exception or defensive branch, were simplification, boundary separation, and reuse (`existing_first`, `architecture_fit_before_fix`) evaluated, with a 1-line rationale if an exception remained necessary?
- [ ] Within 2–3 default rounds (5-round cap), did the design immediately `FREEZE` at `0 CRITICAL` and 0 architecture/contract `HIGH` and hand off to implementation, code review, and tests?
